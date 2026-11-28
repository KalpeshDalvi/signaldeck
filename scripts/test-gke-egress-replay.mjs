import assert from "node:assert/strict";
import test from "node:test";
import { investigateRootCause } from "../lib/root-cause-investigation.ts";
import { rawGkeEgressFixture } from "./fixtures/gke-egress.mjs";
import { buildEgressEvidence } from "./gke-egress-evidence.mjs";

const toIso = nanos => new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString();
const unpack = attrs => Object.fromEntries(attrs.map(({ key, value }) => [key, Object.values(value)[0]]));
const knownOrigin = {
  "signaldeck.network.egress_probe": "instrumented_probe",
  "signaldeck.network.firewall_decision": "gcp_firewall_log",
  "signaldeck.gke.snat_snapshot": "gke_policy_read",
};

function analyze(fixture, payload, trusted) {
  const scope = { workspace_id: "default", environment: "lab", service_name: "checkout" };
  const records = fixture.traces.resourceSpans[0].scopeSpans[0].spans.map(span => {
    const attributes = { ...unpack(span.attributes), "otel.span.kind": span.kind };
    return { ...scope, attributes, id: span.spanId, signal_type: "trace", message: span.name,
      trace_id: span.traceId, span_id: span.spanId, parent_span_id: span.parentSpanId,
      status_code: Number(attributes["http.response.status_code"] ?? 0),
      severity: span.status?.code === 2 ? "ERROR" : "INFO", observed_at: toIso(span.startTimeUnixNano) };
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
  return investigateRootCause(records, ["checkout", "payments"], "lab");
}

const cases = [
  ["one destination in the pre-failure policy", "policy_corroborated", () => {}],
  ["rendered ranges contain multiple allowed networks", "policy_corroborated", f => {
    f.entries[1].jsonPayload.rule_details.source_range.push("10.20.0.0/24");
  }],
  ["unrelated destination before the legitimate matching CIDR", "policy_corroborated", f => {
    f.snapshot.policies[0].spec.destinations.unshift({ cidr: "203.0.113.0/24" });
  }],
  ["duplicate firewall delivery", "policy_corroborated", f => f.entries.push(structuredClone(f.entries[0]))],
  ["policy missing", "firewall_mismatch", f => { f.snapshot = undefined; }],
  ["stale policy", "firewall_mismatch", f => { f.snapshot.capturedAt = new Date(Date.parse(f.attempts.failed.at) - 301000).toISOString(); }],
  ["policy only observed after the failure", "firewall_mismatch", f => { f.snapshot.capturedAt = f.attempts.control.at; }],
  ["policy from a different cluster", "firewall_mismatch", f => { f.snapshot.cluster = "out-of-scope"; }],
  ["unrelated NoSNAT destination", "firewall_mismatch", f => { f.snapshot.policies[0].spec.destinations[0].cidr = "203.0.113.0/24"; }],
  ["DNS failure without destination firewall events", "unverified", f => {
    f.entries = [];
    f.applicationError = "payments lookup returned NXDOMAIN";
  }],
  ["no destination deny record after a pre-firewall drop", "unverified", f => { f.entries.shift(); }],
  ["routing timeout with no denied flow", "unverified", f => { f.entries[0].jsonPayload.connection.dest_ip = "198.51.100.24"; }],
  ["unrelated destination firewall", "unverified", f => { f.entries[0].jsonPayload.instance.instance_name = "other-instance"; }],
  ["source port mismatch", "unverified", f => { f.entries[0].jsonPayload.connection.src_port++; }],
  ["contradictory allow and deny records", "unverified", f => {
    const other = structuredClone(f.entries[0]);
    other.jsonPayload.disposition = "ALLOWED";
    other.jsonPayload.rule_details.action = "ALLOW";
    f.entries.push(other);
  }],
  ["approved source range also includes Pod address", "unverified", f => {
    f.entries[1].jsonPayload.rule_details.source_range.push("10.52.0.0/16");
  }],
  ["trace matches while actual dependency span differs", "unverified", f => {
    f.attempts.failed.spanId = "1100110011001100";
  }],
  ["scope comes from ordinary OTLP rather than the trusted route", "unverified", f => { f.trusted = false; }],
];

test("Autopilot blind replays score the policy mechanism separately from partial evidence", t => {
  let correct = 0;
  let supported = 0;
  let verified = 0;
  let mismatches = 0;
  for (const [label, expected, arrange] of cases) {
    const fixture = rawGkeEgressFixture();
    arrange(fixture);
    const { payload } = buildEgressEvidence(fixture.attempts, fixture.entries, fixture.snapshot);
    const result = analyze(fixture, payload, fixture.trusted !== false);
    const actual = result?.conclusion ?? "unverified";
    assert.equal(actual, expected, label);
    if (fixture.applicationError) assert.equal(result?.cause, "Dependency DNS resolution failure");
    if (expected === "policy_corroborated") supported++;
    if (actual === "policy_corroborated") {
      verified++;
      if (actual === expected) correct++;
      assert.equal(result.initiatingChange, "Unverified", label);
    }
    if (actual === "firewall_mismatch") mismatches++;
  }
  t.diagnostic(JSON.stringify({
    scenarios: cases.length, policyPrecision: `${correct}/${verified}`, coverage: `${verified}/${cases.length}`,
    supportedPolicyRecall: `${correct}/${supported}`, firewallMismatchOnly: mismatches,
    unverified: cases.length - verified - mismatches,
  }));
});

test("rejects incompatible workloads and unbounded provider results", () => {
  const fixture = rawGkeEgressFixture();
  assert.throws(() => buildEgressEvidence(fixture.attempts, Array(201).fill(fixture.entries[0]), fixture.snapshot), /bounds/);
  fixture.attempts.control.podUid = "changed-pod";
  assert.throws(() => buildEgressEvidence(fixture.attempts, fixture.entries, fixture.snapshot), /comparable/);
});
