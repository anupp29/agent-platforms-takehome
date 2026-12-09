"""Security tests proving J2's hardened MCP tool blocks every attack vector."""

from __future__ import annotations

import json
import unittest

from billing_tool_secure import (
    CallerContext,
    ForbiddenTaskRecordSecretError,
    HttpResponseStub,
    RedactingAuditLogger,
    SecretPolicyError,
    SecretsManagerProvider,
    SecureBillingMcpTool,
    SsrfBlockedError,
    TenantAuthorizationError,
    UpstreamToolError,
    ValidatedBillingConfig,
    ValidationError,
    sanitize_task_record_write,
)


class TestJ2SecureBillingTool(unittest.TestCase):
    def setUp(self) -> None:
        self.secret_arn = "arn:aws:secretsmanager:us-east-1:111122223333:secret:billing-ro"
        self.service_token = "svc_ro_secret_token_998877665544"
        self.logger = RedactingAuditLogger()
        self.config = ValidatedBillingConfig(
            base_url="https://billing.internal.company",
            allowed_hosts=frozenset({"billing.internal.company"}),
            timeout_s=5.0,
            max_response_bytes=1024,
            allow_redirects=False,
        )
        self.secrets = SecretsManagerProvider(
            {self.secret_arn: {"scope": "invoices:read", "token": self.service_token}}
        )
        self.caller_a = CallerContext(
            user_id="usr_alice",
            tenant_id="tenant_alpha",
            scopes=frozenset({"invoices:read"}),
        )

    def test_1_ssrf_path_traversal_and_model_url_override_blocked(self) -> None:
        # 1a. Config itself rejects IMDS / HTTP / internal IPs / redirects.
        with self.assertRaises(SsrfBlockedError):
            ValidatedBillingConfig(
                base_url="http://169.254.169.254/latest/meta-data",
                allowed_hosts=frozenset({"169.254.169.254"}),
            )

        observed_calls: list[tuple[str, str]] = []

        def transport(method: str, url: str, headers: dict[str, str], timeout: float, redirects: bool) -> HttpResponseStub:
            observed_calls.append((method, url))
            return HttpResponseStub(200, b"{}")

        tool = SecureBillingMcpTool(
            config=self.config,
            secrets=self.secrets,
            secret_arn=self.secret_arn,
            transport=transport,
            logger=self.logger,
        )

        # 1b. Model attempts to pass `api_url`, path traversal, or query smuggling.
        with self.assertRaises(SsrfBlockedError):
            tool.get_invoice(
                invoice_id="inv_12345678",
                caller=self.caller_a,
                correlation_id="corr_1",
                api_url="http://169.254.169.254/latest/meta-data/iam",
            )
        for malicious_id in (
            "../admin/secrets",
            "inv_12345678?all=true",
            "inv_12345678@evil.attacker.com",
            "http://evil.attacker.com/inv_12345678",
        ):
            with self.assertRaises(ValidationError):
                tool.get_invoice(invoice_id=malicious_id, caller=self.caller_a, correlation_id="corr_2")

        self.assertEqual(observed_calls, [], "Zero network requests allowed for blocked SSRF inputs")

    def test_2_forbids_repo_dotenv_admin_keys_and_write_scopes(self) -> None:
        with self.assertRaises(SecretPolicyError):
            SecretsManagerProvider({}, loaded_from_repo_dotenv=True)

        admin_secrets = SecretsManagerProvider(
            {"arn:admin": {"scope": "billing:admin_all", "token": "admin_wildcard_key"}}
        )
        tool = SecureBillingMcpTool(
            config=self.config,
            secrets=admin_secrets,
            secret_arn="arn:admin",
            transport=lambda *_: HttpResponseStub(200, b"{}"),
        )
        with self.assertRaises(SecretPolicyError) as ctx:
            tool.get_invoice(invoice_id="inv_12345678", caller=self.caller_a, correlation_id="corr_admin")
        self.assertEqual(ctx.exception.code, "EXCESSIVE_CREDENTIAL_SCOPE")

    def test_3_task_record_refuses_user_tokens_at_rest(self) -> None:
        for bad_record in (
            {"task_id": "t1", "user_id": "u1", "access_token": "ghp_1234567890abcdef123456"},
            {"task_id": "t2", "user_id": "u1", "metadata": "Bearer super_secret_jwt_payload"},
            {"task_id": "t3", "user_id": "u1", "note": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig"},
        ):
            with self.assertRaises(ForbiddenTaskRecordSecretError):
                sanitize_task_record_write(bad_record)

        clean = sanitize_task_record_write(
            {
                "task_id": "t_ok",
                "user_id": "usr_alice",
                "tenant_id": "tenant_alpha",
                "repo": "org/repo-x",
                "status": "SUBMITTED",
                "token_vault_ref": "vault:linear-ws-org",
            }
        )
        self.assertEqual(clean["token_vault_ref"], "vault:linear-ws-org")

    def test_4_failure_logs_never_leak_headers_or_tokens(self) -> None:
        def failing_transport(method: str, url: str, headers: dict[str, str], timeout: float, redirects: bool) -> HttpResponseStub:
            return HttpResponseStub(
                status_code=500,
                body=f"Upstream failed with header Authorization: Bearer {self.service_token}".encode(),
            )

        tool = SecureBillingMcpTool(
            config=self.config,
            secrets=self.secrets,
            secret_arn=self.secret_arn,
            transport=failing_transport,
            logger=self.logger,
        )
        with self.assertRaises(UpstreamToolError):
            tool.get_invoice(invoice_id="inv_12345678", caller=self.caller_a, correlation_id="corr_fail")

        dumped = json.dumps(self.logger.records)
        self.assertNotIn(self.service_token, dumped, "Credential leaked into error logs!")
        self.assertIn("[REDACTED]", dumped)
        self.assertEqual(self.logger.records[-1]["redacted_headers"]["Authorization"], "[REDACTED]")
        self.assertEqual(self.logger.records[-1]["redacted_headers"]["X-Service-Credential"], "[REDACTED]")

    def test_5_cross_tenant_bola_idor_blocked_and_fields_projected(self) -> None:
        def invoice_transport(method: str, url: str, headers: dict[str, str], timeout: float, redirects: bool) -> HttpResponseStub:
            # Verify tool forces read-only GET and no redirects.
            self.assertEqual(method, "GET")
            self.assertFalse(redirects)
            if url.endswith("/inv_tenantB999"):
                payload = {
                    "invoice_id": "inv_tenantB999",
                    "tenant_id": "tenant_beta",
                    "amount_cents": 99900,
                    "currency": "USD",
                    "status": "paid",
                    "issued_at": "2026-12-08T00:00:00Z",
                }
            else:
                payload = {
                    "invoice_id": "inv_tenantA111",
                    "tenant_id": "tenant_alpha",
                    "amount_cents": 14900,
                    "currency": "USD",
                    "status": "paid",
                    "issued_at": "2026-12-08T00:00:00Z",
                    "internal_card_fingerprint": "fp_secret_do_not_return",
                }
            return HttpResponseStub(200, json.dumps(payload).encode("utf-8"))

        tool = SecureBillingMcpTool(
            config=self.config,
            secrets=self.secrets,
            secret_arn=self.secret_arn,
            transport=invoice_transport,
            logger=self.logger,
        )

        with self.assertRaises(TenantAuthorizationError) as ctx:
            tool.get_invoice(invoice_id="inv_tenantB999", caller=self.caller_a, correlation_id="corr_idor")
        self.assertEqual(ctx.exception.code, "TENANT_FORBIDDEN")

        ok = tool.get_invoice(invoice_id="inv_tenantA111", caller=self.caller_a, correlation_id="corr_ok")
        self.assertEqual(ok["amount_cents"], 14900)
        self.assertNotIn("internal_card_fingerprint", ok)

    def test_6_oversized_payload_and_redirect_responses_fail_closed(self) -> None:
        tool_redirect = SecureBillingMcpTool(
            config=self.config,
            secrets=self.secrets,
            secret_arn=self.secret_arn,
            transport=lambda *_: HttpResponseStub(302, b"", {"Location": "http://169.254.169.254/"}),
            logger=self.logger,
        )
        with self.assertRaises(SsrfBlockedError):
            tool_redirect.get_invoice(invoice_id="inv_12345678", caller=self.caller_a, correlation_id="corr_302")

        tool_huge = SecureBillingMcpTool(
            config=self.config,
            secrets=self.secrets,
            secret_arn=self.secret_arn,
            transport=lambda *_: HttpResponseStub(200, b"x" * 2048),
            logger=self.logger,
        )
        with self.assertRaises(UpstreamToolError) as ctx:
            tool_huge.get_invoice(invoice_id="inv_12345678", caller=self.caller_a, correlation_id="corr_big")
        self.assertEqual(ctx.exception.code, "RESPONSE_TOO_LARGE")

    def test_7_config_rejects_userinfo_query_offlist_host_and_plain_http(self) -> None:
        bad = {
            "userinfo": "https://trusted.internal@evil.example/",
            "query": "https://billing.internal.company/?x=1",
            "fragment": "https://billing.internal.company/#x",
            "plain_http": "http://billing.internal.company",
            "off_allowlist": "https://evil.example",
        }
        for name, url in bad.items():
            with self.assertRaises(SsrfBlockedError, msg=name):
                ValidatedBillingConfig(base_url=url, allowed_hosts=frozenset({"billing.internal.company"}))
        with self.assertRaises(SsrfBlockedError):
            ValidatedBillingConfig(
                base_url="https://billing.internal.company",
                allowed_hosts=frozenset({"billing.internal.company"}),
                allow_redirects=True,
            )


if __name__ == "__main__":
    unittest.main()
