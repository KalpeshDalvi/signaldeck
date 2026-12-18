import assert from "node:assert/strict";
import test from "node:test";
import { configuredTraceSource, readProjectTraceBatch } from "../project-traces.js";

const now = Date.parse("2026-12-01T14:24:00Z");
const nanos = String(BigInt(now) * 1_000_000n);
const fixture = {
  traceId: "0123456789ABCDEF0123456789ABCDEF", spanId: "0123456789abcdef",
  parentSpanId: "abcd0123456789ef", startTimeUnixNano: nanos,
  endTimeUnixNano: String(BigInt(nanos) + 125_000_000n),
  kind: 2, name: "request with private path", status: { code: 2, message: "exception secret" },
  attributes: [
    { key: "http.request.method", value: { stringValue: "GET" } },
    { key: "http.response.status_code", value: { intValue: "503" } },
    { key: "url.full", value: { stringValue: "https://private.example/?token=sensitive" } },
  ],
};
const envelope = (...spans) => ({ resourceSpans: [{ scopeSpans: [{ spans }] }] });

test("the project receiver accepts only a dedicated source configuration", () => {
  const env = {
    SIGNALDECK_INGEST_MODE: "project-traces",
    SIGNALDECK_TRACE_SERVICE: "spacical-interiors",
    SIGNALDECK_TRACE_ENVIRONMENT: "production",
  };
  assert.deepEqual(configuredTraceSource(env, "spacical-production"),
    { workspace: "spacical-production", service: "spacical-interiors", environment: "production" });
  assert.equal(configuredTraceSource({}, "default"), null);
  for (const mode of [undefined, "", "project-trace"]) {
    assert.throws(() => configuredTraceSource({ ...env, SIGNALDECK_INGEST_MODE: mode }, "app"), /trace mode/);
  }
  assert.throws(() => configuredTraceSource(env, "default"));
  assert.throws(() => configuredTraceSource({ ...env, SIGNALDECK_ARCHIVE_ENABLED: "true" }, "spacical-production"));
});

test("project traces retain identifiers, lineage and timings without source names or arbitrary attributes", () => {
  const normalized = readProjectTraceBatch(envelope(fixture, fixture), now);
  assert.deepEqual(normalized, [{
    trace_id: fixture.traceId.toLowerCase(), span_id: fixture.spanId, parent_span_id: fixture.parentSpanId,
    method: "GET", kind: 2, status_code: 503, failed: true, duration_ms: 125,
    observed_at: "2026-12-01T14:24:00.000Z",
  }]);
  assert.doesNotMatch(JSON.stringify(normalized), /private|secret|sensitive/);
});

test("mixed-signal, malformed and oversized trace payloads fail", () => {
  assert.throws(() => readProjectTraceBatch({ ...envelope(fixture), resourceLogs: [] }, now), { status: 400 });
  assert.throws(() => readProjectTraceBatch(envelope({ ...fixture, parentSpanId: fixture.spanId }), now), { status: 400 });
  assert.throws(() => readProjectTraceBatch(envelope({ ...fixture, endTimeUnixNano: "0" }), now), { status: 400 });
  assert.throws(() => readProjectTraceBatch(envelope(...Array(501).fill(fixture)), now), { status: 413 });
});
