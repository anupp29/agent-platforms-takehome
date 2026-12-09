import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSafeSubprocessEnv,
  resolveOrMintTraceRoot,
} from './trace_propagation.ts';

test('resolveOrMintTraceRoot inherits valid W3C traceparent or mints fresh 32-hex otel_trace_id', () => {
  const valid = resolveOrMintTraceRoot({
    Traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  });
  assert.equal(valid.inherited, true);
  assert.equal(valid.otel_trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');

  const minted = resolveOrMintTraceRoot({});
  assert.equal(minted.inherited, false);
  assert.match(minted.otel_trace_id, /^[0-9a-f]{32}$/);
  assert.match(minted.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

  const allZero = resolveOrMintTraceRoot({
    traceparent: '00-00000000000000000000000000000000-0000000000000000-01',
  });
  assert.equal(allZero.inherited, false);
});

test('buildSafeSubprocessEnv strips OTel Python auto-instrumentation & secrets while keeping TRACEPARENT', () => {
  const clean = buildSafeSubprocessEnv(
    {
      PATH: '/usr/bin',
      OTEL_PYTHON_DISABLED_INSTRUMENTATIONS: 'urllib3',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=secret',
      OTEL_TRACES_EXPORTER: 'otlp',
      PYTHONPATH: '/agent/site-packages',
    },
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  );
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.TRACEPARENT, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  assert.equal(clean.OTEL_PYTHON_DISABLED_INSTRUMENTATIONS, undefined);
  assert.equal(clean.OTEL_EXPORTER_OTLP_HEADERS, undefined);
  assert.equal(clean.PYTHONPATH, undefined);
});
