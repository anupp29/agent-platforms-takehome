/**
 * ABCA W3C Trace Propagation & Safe Sandbox Subprocess Env Helper (P2).
 *
 * Bridges ingress (``CLI -> API Gateway -> Orchestrator -> Sandbox``) so
 * ``TaskRecord.otel_trace_id`` originates at ingress rather than late inside
 * ``agent/src/observability.py``, while preserving ``runner.py#L204-L212``'s
 * protection against target-repo child processes loading agent OTel packages.
 */

const TRACEPARENT_RE = /^00-(?!0{32})([0-9a-f]{32})-(?!0{16})([0-9a-f]{16})-[0-9a-f]{2}$/;

export interface ResolvedTraceRoot {
  readonly otel_trace_id: string;
  readonly traceparent: string;
  readonly inherited: boolean;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Extract valid W3C traceparent at API Gateway / CLI ingress or mint a new root trace. */
export function resolveOrMintTraceRoot(
  headers: Readonly<Record<string, string | undefined>>,
): ResolvedTraceRoot {
  const raw = (headers.traceparent ?? headers.Traceparent ?? '').trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(raw);
  if (match) {
    return {
      otel_trace_id: match[1],
      traceparent: raw,
      inherited: true,
    };
  }
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  return {
    otel_trace_id: traceId,
    traceparent: `00-${traceId}-${spanId}-01`,
    inherited: false,
  };
}

const STRIPPED_AUTO_INSTRUMENTATION_KEYS: ReadonlySet<string> = new Set([
  'OTEL_PYTHON_DISABLED_INSTRUMENTATIONS',
  'OTEL_TRACES_EXPORTER',
  'OTEL_METRICS_EXPORTER',
  'OTEL_LOGS_EXPORTER',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'PYTHONPATH',
]);

/**
 * Clean env for Claude Code / target-repo subprocesses: strips OTel SDK
 * auto-instrumentation env vars & collector secrets (matching runner.py#L209)
 * while carrying non-secret W3C ``TRACEPARENT`` for explicit span correlation.
 */
export function buildSafeSubprocessEnv(
  parentEnv: Readonly<Record<string, string | undefined>>,
  traceparent: string,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, val] of Object.entries(parentEnv)) {
    if (val === undefined) continue;
    if (STRIPPED_AUTO_INSTRUMENTATION_KEYS.has(key) || key.startsWith('OTEL_PYTHON_')) {
      continue;
    }
    clean[key] = val;
  }
  clean.TRACEPARENT = traceparent;
  return clean;
}
