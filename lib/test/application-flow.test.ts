import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApplicationFlow } from "../application-flow";
import type { TelemetryRecord } from "../telemetry";

const time = "2026-12-02T19:41:20.000Z";
function span(values: Partial<TelemetryRecord>): TelemetryRecord {
  return {
    signal_type: "trace", workspace_id: "sample", environment: "lab", service_name: "checkout",
    trace_id: "ab".repeat(16), span_id: "aa".repeat(8), observed_at: time,
    message: "arbitrary span payload", attributes: { "otel.span.kind": 2 }, ...values,
  };
}

test("outbound links require an exact parent in the same workspace, environment and trace", () => {
  const parent = span({ attributes: { "otel.span.kind": 3 } });
  const child = span({ service_name: "inventory", span_id: "bb".repeat(8), status_code: 503, parent_span_id: parent.span_id });
  const foreign = span({ ...child, service_name: "elsewhere", workspace_id: "other" });
  const otherEnvironment = span({ ...child, service_name: "staging", span_id: "cc".repeat(8), environment: "preview" });
  const unrelated = span({ ...child, service_name: "independent", span_id: "dd".repeat(8), trace_id: "cd".repeat(16) });
  const flow = buildApplicationFlow([parent, child, child, foreign, otherEnvironment, unrelated], { workspace: "sample" });
  assert.equal(flow.edges.length, 1);
  assert.deepEqual(flow.edges[0], {
    source: JSON.stringify(["service", "checkout", "lab"]), destination: JSON.stringify(["service", "inventory", "lab"]),
    observations: 1, errors: 1, kind: "Application traces", sample: { traceId: child.trace_id, at: time },
  });
  assert.equal(flow.nodes.some(node => node.label === "elsewhere"), false);
  assert.doesNotMatch(JSON.stringify(flow), /arbitrary span payload/);
});

test("a Cloud Run map uses request evidence and labels unresolved spans without connecting unrelated traces", () => {
  const outbound = span({ attributes: { "otel.span.kind": "3", "server.address": "private hostname" }, status_code: 504 });
  const flow = buildApplicationFlow([outbound, span({ service_name: "unrelated", trace_id: "cd".repeat(16) })], {
    workspace: "sample",
    cloudRun: { service: "checkout", requests: [
      { id: "req-1", revision: "checkout-001", status: 200, timestamp: time, durationMs: null },
      { id: "req-2", revision: "checkout-001", status: 503, timestamp: time, durationMs: 10 },
    ] },
  });
  assert.equal(flow.edges.length, 3);
  assert.equal(flow.nodes.find(node => node.kind === "Dependency")?.label, "Unidentified dependency");
  assert.ok(flow.edges.filter(edge => edge.kind === "Request logs").every(edge => edge.observations === 2 && edge.errors === 1));
  assert.doesNotMatch(JSON.stringify(flow), /private hostname|unrelated/);
});

test("large samples bound the number of links and preserve a lower-volume failing connection", () => {
  const evidence = Array.from({ length: 12 }, (_, index) => {
    const hex = (index + 1).toString(16).padStart(2, "0");
    const trace = hex.repeat(16);
    return span({ trace_id: trace, service_name: "app-" + index, attributes: { "otel.span.kind": 3 },
      ...(index === 11 ? { severity: "ERROR" } : {}) });
  });
  const flow = buildApplicationFlow(evidence, { workspace: "sample" });
  assert.equal(flow.edges.length, 10);
  assert.equal(flow.limited, true);
  assert.ok(flow.nodes.some(node => node.label === "app-11"));
});
