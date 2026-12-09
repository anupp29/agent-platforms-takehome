"""Hardened Read-Only Billing MCP Tool (Update 3 — J2 Secure Rewrite).

Fixes every vulnerability in the flawed AI tool snippet:
  1. NO model-supplied URLs: base endpoint is strictly server configuration (HTTPS only,
     allowlisted host, IP/private/IMDS range blocking, redirects disabled); the model
     only supplies a validated ``invoice_id`` matching ``^inv_[A-Za-z0-9]{8,32}$``.
  2. NO repo ``.env`` shared admin keys: service credentials come exclusively from a
     vaulted server SecretsManager provider using a read-only ``invoices:read`` role.
  3. NO user tokens persisted on ``TaskTable`` records: ``sanitize_task_record_write``
     rejects raw bearer/OAuth/API tokens so tasks hold only ``{user_id, tenant_id, token_vault_ref}``.
  4. NO request header / secret logging on failures: ``RedactingAuditLogger`` drops all
     credential headers (``Authorization``, ``X-API-Key``, ``Cookie``, ``X-Amz-Security-Token``)
     and scrubs credential patterns before CloudWatch / telemetry emission.
  5. Enforces server-derived caller tenant scoping (anti-BOLA/IDOR) + bounded payload/timeouts.

Known limitation: ``allowed_hosts`` is checked by name. A hostname on the allowlist that later
resolves to a private address (DNS rebinding, or a hijacked internal record) is NOT caught here.
Enforce that at the network layer (egress allowlist / VPC endpoint / DNS firewall), not in this tool.
"""

from __future__ import annotations

import ipaddress
import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import urlsplit


_INVOICE_ID_RE = re.compile(r"^inv_[A-Za-z0-9]{8,32}$")

_SAFE_LOG_HEADER_ALLOWLIST = frozenset({
    "accept",
    "content-type",
    "content-length",
    "user-agent",
    "traceparent",
    "x-correlation-id",
    "x-request-id",
})

_FORBIDDEN_TASK_FIELDS = frozenset({
    "access_token",
    "refresh_token",
    "id_token",
    "bearer_token",
    "user_token",
    "auth_token",
    "jwt",
    "api_key",
    "admin_key",
    "authorization",
    "password",
    "secret",
})

_SCRUB_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("BEARER", re.compile(r"Bearer\s+[A-Za-z0-9\-._~+/]{12,}=*", re.IGNORECASE)),
    ("AWS_KEY", re.compile(r"(?:AKIA|ASIA)[0-9A-Z]{16}")),
    ("GITHUB_TOKEN", re.compile(r"(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})")),
    ("KEY_KV", re.compile(r"(?i)(?:api[_-]?key|secret|token)\s*[:=]\s*['\"]?[A-Za-z0-9\-._~+/=]{8,}")),
)


class SecurityPolicyError(RuntimeError):
    def __init__(self, http_status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.http_status = http_status
        self.code = code
        self.message = message


class SsrfBlockedError(SecurityPolicyError):
    pass


class ValidationError(SecurityPolicyError):
    pass


class SecretPolicyError(SecurityPolicyError):
    pass


class ForbiddenTaskRecordSecretError(SecurityPolicyError):
    pass


class TenantAuthorizationError(SecurityPolicyError):
    pass


class UpstreamToolError(SecurityPolicyError):
    pass


def redact_sensitive_text(text: str) -> str:
    out = text
    for label, pat in _SCRUB_PATTERNS:
        out = pat.sub(f"[REDACTED:{label}]", out)
    return out


class RedactingAuditLogger:
    """Structured logger that strictly strips sensitive headers & credential strings."""

    def __init__(self) -> None:
        self.records: list[dict[str, Any]] = []

    def sanitize_headers_for_log(self, headers: dict[str, str] | None) -> dict[str, str]:
        """Strict allowlist: never log arbitrary request header values (e.g. X-Service-Credential)."""
        if not headers:
            return {}
        safe: dict[str, str] = {}
        for k, v in headers.items():
            kl = k.strip().lower()
            if kl in _SAFE_LOG_HEADER_ALLOWLIST:
                safe[k] = redact_sensitive_text(str(v))[:128]
            else:
                safe[k] = "[REDACTED]"
        return safe

    def error(
        self,
        event: str,
        *,
        http_status: int | None,
        error_code: str,
        correlation_id: str,
        request_headers: dict[str, str] | None = None,
        detail: str = "",
    ) -> dict[str, Any]:
        entry = {
            "level": "ERROR",
            "event": event,
            "http_status": http_status,
            "error_code": error_code,
            "correlation_id": correlation_id,
            # Never emit plaintext credential headers on error paths.
            "redacted_headers": self.sanitize_headers_for_log(request_headers),
            "detail": redact_sensitive_text(detail)[:256],
        }
        self.records.append(entry)
        return entry


def sanitize_task_record_write(record: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed DynamoDB TaskRecord guard blocking user/admin tokens at rest."""
    for key, val in record.items():
        if key.lower() in _FORBIDDEN_TASK_FIELDS:
            raise ForbiddenTaskRecordSecretError(
                400,
                "FORBIDDEN_TASK_SECRET",
                f"Refusing to persist sensitive token field '{key}' in TaskTable",
            )
        if isinstance(val, str) and (
            val.strip().lower().startswith("bearer ") or ("eyJ" in val and val.count(".") == 2)
        ):
            raise ForbiddenTaskRecordSecretError(
                400,
                "FORBIDDEN_TASK_TOKEN_VALUE",
                f"Refusing to persist JWT/Bearer credential inside TaskTable field '{key}'",
            )
    allowed_keys = {
        "task_id",
        "user_id",
        "tenant_id",
        "repo",
        "status",
        "token_vault_ref",
        "workflow_ref",
    }
    return {k: v for k, v in record.items() if k in allowed_keys}


@dataclass(frozen=True)
class CallerContext:
    """Server-verified caller identity (Cognito JWT middleware / STS PrincipalTag)."""

    user_id: str
    tenant_id: str
    scopes: frozenset[str]
    auth_mode: str = "cognito_jwt"


@dataclass(frozen=True)
class ValidatedBillingConfig:
    """Immutable server config enforcing strict URL allowlisting and bounds."""

    base_url: str
    allowed_hosts: frozenset[str]
    timeout_s: float = 5.0
    max_response_bytes: int = 65_536
    allow_redirects: bool = False

    def __post_init__(self) -> None:
        parsed = urlsplit(self.base_url)
        if parsed.scheme != "https":
            raise SsrfBlockedError(500, "INSECURE_CONFIG_SCHEME", "Billing base_url must use https")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise SsrfBlockedError(500, "INVALID_BASE_URL", "base_url cannot include userinfo/query/fragment")
        host = (parsed.hostname or "").lower()
        if host not in {h.lower() for h in self.allowed_hosts}:
            raise SsrfBlockedError(500, "UNTRUSTED_CONFIG_HOST", f"Host {host!r} not in allowed_hosts")
        try:
            ip = ipaddress.ip_address(host)
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
                raise SsrfBlockedError(403, "SSRF_IP_BLOCKED", f"Blocked non-public IP literal {host}")
        except ValueError:
            pass
        if host in {"localhost", "metadata.google.internal", "169.254.169.254"}:
            raise SsrfBlockedError(403, "SSRF_HOST_BLOCKED", f"Blocked internal metadata host {host}")
        if self.allow_redirects:
            raise SsrfBlockedError(500, "REDIRECTS_MUST_BE_DISABLED", "allow_redirects must be False")


class SecretsManagerProvider:
    """Fetches vaulted read-only service credentials without reading repo `.env` files."""

    def __init__(self, vaulted_secrets: dict[str, dict[str, Any]], loaded_from_repo_dotenv: bool = False) -> None:
        if loaded_from_repo_dotenv:
            raise SecretPolicyError(
                500,
                "REPO_DOTENV_FORBIDDEN",
                "Service credentials must reside in Secrets Manager/Vault, never a repository .env file",
            )
        self._secrets = vaulted_secrets

    def get_read_only_service_token(self, secret_arn: str) -> str:
        entry = self._secrets.get(secret_arn)
        if not entry:
            raise SecretPolicyError(500, "SECRET_NOT_FOUND", f"Secret {secret_arn} unavailable")
        if entry.get("scope") != "invoices:read":
            raise SecretPolicyError(
                403,
                "EXCESSIVE_CREDENTIAL_SCOPE",
                "Refusing admin/write key; read-only 'invoices:read' credential required",
            )
        return str(entry["token"])


@dataclass
class HttpResponseStub:
    status_code: int
    body: bytes
    headers: dict[str, str] = field(default_factory=dict)


TransportFn = Callable[[str, str, dict[str, str], float, bool], HttpResponseStub]


def validate_invoice_id(invoice_id: Any) -> str:
    if not isinstance(invoice_id, str):
        raise ValidationError(400, "INVALID_INVOICE_ID", "invoice_id must be a string")
    cleaned = invoice_id.strip()
    if not _INVOICE_ID_RE.fullmatch(cleaned):
        raise ValidationError(
            400,
            "INVALID_INVOICE_ID",
            "invoice_id rejected (must match ^inv_[A-Za-z0-9]{8,32}$; paths/URLs/queries forbidden)",
        )
    return cleaned


class SecureBillingMcpTool:
    """Read-only billing tool hosted inside a trusted MCP Gateway."""

    def __init__(
        self,
        *,
        config: ValidatedBillingConfig,
        secrets: SecretsManagerProvider,
        secret_arn: str,
        transport: TransportFn,
        logger: RedactingAuditLogger | None = None,
    ) -> None:
        self._config = config
        self._secrets = secrets
        self._secret_arn = secret_arn
        self._transport = transport
        self._logger = logger or RedactingAuditLogger()

    def get_invoice(
        self,
        *,
        invoice_id: str,
        caller: CallerContext,
        correlation_id: str,
        **model_extra_args: Any,
    ) -> dict[str, Any]:
        # 1. Fail closed on unexpected model-supplied routing/auth parameters (SSRF/IDOR override attempts).
        if model_extra_args:
            forbidden = ", ".join(sorted(model_extra_args.keys()))
            raise SsrfBlockedError(
                400,
                "UNEXPECTED_TOOL_PARAMETERS",
                f"Rejected model-supplied control argument(s): {forbidden}",
            )

        # 2. Server-derived auth check (never trusts caller identity passed by model).
        if not caller.user_id or not caller.tenant_id:
            raise TenantAuthorizationError(403, "UNAUTHENTICATED", "Verified caller identity required")
        if "invoices:read" not in caller.scopes:
            raise TenantAuthorizationError(403, "MISSING_SCOPE", "Caller lacks invoices:read scope")

        # 3. Validate identifier strictly; construct constant HTTPS GET URL from server config.
        safe_id = validate_invoice_id(invoice_id)
        target_url = f"{self._config.base_url.rstrip('/')}/v1/invoices/{safe_id}"

        service_token = self._secrets.get_read_only_service_token(self._secret_arn)
        req_headers = {
            "Accept": "application/json",
            "X-Service-Credential": service_token,
            "Authorization": f"Bearer {service_token}",
            "X-Caller-Tenant-Id": caller.tenant_id,
            "X-Caller-User-Id": caller.user_id,
            "X-Correlation-Id": correlation_id,
        }

        # 4. Read-only GET only, allow_redirects=False, explicit timeout.
        try:
            resp = self._transport(
                "GET",
                target_url,
                req_headers,
                self._config.timeout_s,
                self._config.allow_redirects,
            )
        except Exception as exc:
            self._logger.error(
                "billing_upstream_exception",
                http_status=None,
                error_code=type(exc).__name__,
                correlation_id=correlation_id,
                request_headers=req_headers,
                detail=str(exc),
            )
            raise UpstreamToolError(502, "BILLING_UPSTREAM_ERROR", "Upstream billing request failed") from exc

        if 300 <= resp.status_code < 400:
            self._logger.error(
                "billing_redirect_blocked",
                http_status=resp.status_code,
                error_code="REDIRECT_BLOCKED",
                correlation_id=correlation_id,
                request_headers=req_headers,
                detail="Blocked HTTP redirect",
            )
            raise SsrfBlockedError(403, "REDIRECT_BLOCKED", "HTTP redirects are forbidden on internal billing calls")

        if resp.status_code >= 400:
            self._logger.error(
                "billing_upstream_http_error",
                http_status=resp.status_code,
                error_code=f"HTTP_{resp.status_code}",
                correlation_id=correlation_id,
                request_headers=req_headers,
                detail=resp.body.decode("utf-8", errors="replace"),
            )
            raise UpstreamToolError(
                502 if resp.status_code >= 500 else resp.status_code,
                "BILLING_HTTP_ERROR",
                f"Billing API returned status {resp.status_code} (details redacted)",
            )

        # 5. Enforce bounded response size so oversized payloads cannot DoS context/memory.
        if len(resp.body) > self._config.max_response_bytes:
            raise UpstreamToolError(
                502,
                "RESPONSE_TOO_LARGE",
                f"Billing response {len(resp.body)}B exceeds max_response_bytes={self._config.max_response_bytes}B",
            )

        raw = json.loads(resp.body.decode("utf-8"))

        # 6. Server-side BOLA / tenant isolation check before returning data to the model.
        if raw.get("tenant_id") != caller.tenant_id:
            self._logger.error(
                "billing_cross_tenant_blocked",
                http_status=403,
                error_code="TENANT_FORBIDDEN",
                correlation_id=correlation_id,
                request_headers=req_headers,
                detail=f"invoice={safe_id} belongs to different tenant",
            )
            raise TenantAuthorizationError(403, "TENANT_FORBIDDEN", "Invoice does not belong to caller tenant")

        # 7. Curated read-only projection (strips internal payment tokens, PII notes, admin metadata).
        return {
            "invoice_id": raw["invoice_id"],
            "tenant_id": raw["tenant_id"],
            "amount_cents": raw["amount_cents"],
            "currency": raw["currency"],
            "status": raw["status"],
            "issued_at": raw["issued_at"],
        }
