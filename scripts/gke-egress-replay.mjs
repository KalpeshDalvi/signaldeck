import { investigateRootCause } from "../lib/root-cause-investigation.ts";

const toIso = nanos => new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString();
const unpack = attrs => Object.fromEntries(attrs.map(({ key, value }) => [key, Object.values(value)[0]]));
const knownOrigin = {
  "signaldeck.network.egress_probe": "instrumented_probe",
  "signaldeck.network.firewall_decision": "gcp_firewall_log",
  "signaldeck.gke.snat_snapshot": "gke_policy_read",
};

export function analyzeEgressReplay(fixture, payload, trusted = true) {
  const failed = fixture.attempts.failed;
  const scope = { workspace_id: "replay", environment: failed.environment, service_name: failed.service };
  const records = fixture.traces.resourceSpans.flatMap(resource => {
    const resourceAttrs = unpack(resource.resource.attributes);
    return resource.scopeSpans.flatMap(group => group.spans.map(span => {
      const attributes = { ...unpack(span.attributes), "otel.span.kind": span.kind };
      return { ...scope, service_name: resourceAttrs["service.name"], environment: resourceAttrs["deployment.environment"],
        attributes, id: span.spanId, signal_type: "trace", message: span.name,
        trace_id: span.traceId, span_id: span.spanId, parent_span_id: span.parentSpanId,
        status_code: Number(attributes["http.response.status_code"] ?? attributes["http.status_code"] ?? 0),
        severity: [2, "2", "STATUS_CODE_ERROR"].includes(span.status?.code) ? "ERROR" : "INFO",
        observed_at: toIso(span.startTimeUnixNano) };
    }));
  });
  for (const log of payload?.resourceLogs[0].scopeLogs[0].logRecords ?? []) {
    const attributes = unpack(log.attributes);
    if (trusted) attributes["signaldeck.network.verified_origin"] = knownOrigin[attributes["event.name"]];
    records.push({ ...scope, attributes, id: attributes["signaldeck.network.source_ref"],
      signal_type: "log", message: log.body.stringValue, trace_id: log.traceId, span_id: log.spanId,
      observed_at: toIso(log.timeUnixNano) });
  }
  if (fixture.applicationError) {
    records.push({ ...scope, id: "competing-application-log", signal_type: "log",
      message: fixture.applicationError, attributes: {}, severity: "ERROR",
      trace_id: fixture.attempts.failed.traceId, observed_at: fixture.attempts.failed.at });
  }
  const dependency = records.find(row => row.trace_id === failed.traceId && row.span_id === failed.spanId)
    ?.attributes;
  const peer = dependency?.["server.address"] ?? dependency?.["peer.service"];
  return investigateRootCause(records, [failed.service, peer].filter(name => typeof name === "string" && name), failed.environment);
}

