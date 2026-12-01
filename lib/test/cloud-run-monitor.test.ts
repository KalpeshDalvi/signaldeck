import assert from "node:assert/strict";
import test from "node:test";
import { cloudRunMonitorHref, cloudRunMonitorTargets, cloudRunRequestRows, groupCloudRunTargets, selectCloudRunTarget } from "../cloud-run-monitor";

const environment = {
  SIGNALDECK_WORKSPACE_ID: "spacical",
  SIGNALDECK_CLOUD_RUN_MONITOR_WORKSPACE: "spacical",
  SIGNALDECK_CLOUD_RUN_MONITOR_PROJECT: "example-project",
  SIGNALDECK_CLOUD_RUN_MONITOR_REGION: "us-central1",
  SIGNALDECK_CLOUD_RUN_MONITOR_SERVICE: "spacical-interiors",
};

test("the Cloud Run monitor requires an explicitly isolated workspace and fixed service", () => {
  assert.equal(cloudRunMonitorTargets(environment)[0]?.id, "spacical-interiors");
  assert.deepEqual(cloudRunMonitorTargets({ ...environment, SIGNALDECK_WORKSPACE_ID: "default" }), []);
  assert.deepEqual(cloudRunMonitorTargets({ ...environment, SIGNALDECK_CLOUD_RUN_MONITOR_SERVICE: 'a" OR severity>=ERROR' }), []);
  assert.deepEqual(cloudRunMonitorTargets({ ...environment, SIGNALDECK_CLOUD_RUN_MONITOR_LOG_VIEW:
    "projects/unrelated-project/locations/global/buckets/logs/views/spacical" }), []);
});

test("the picker resolves an opaque ID to a configured target and rejects unknown or repeated selections", () => {
  const portal = { id: "portal", app: "Interiors", project: "example-production", region: "us-central1", service: "web" };
  const preview = { ...portal, id: "preview", project: "example-preview" };
  const billing = { ...portal, id: "billing", app: "Billing", service: "invoices",
    logView: "projects/example-production/locations/global/buckets/requests/views/billing" };
  const config = { ...environment, SIGNALDECK_CLOUD_RUN_MONITOR_TARGETS: JSON.stringify([portal, preview, billing]) };
  const targets = cloudRunMonitorTargets(config);
  assert.equal(selectCloudRunTarget(targets, undefined)?.id, "portal");
  assert.equal(selectCloudRunTarget(targets, "preview")?.project, "example-preview");
  assert.equal(selectCloudRunTarget(targets, "billing")?.logView, billing.logView);
  assert.equal(selectCloudRunTarget(targets, ["portal", "preview"]), undefined);
  assert.equal(selectCloudRunTarget(targets, "foreign-project"), undefined);
  assert.equal(cloudRunMonitorHref("preview"), "/services/cloud-run-monitor?target=preview");
  assert.deepEqual([...groupCloudRunTargets(targets)].map(([app, services]) => [app, services.map(service => service.id)]),
    [["Interiors", ["portal", "preview"]], ["Billing", ["billing"]]]);
  assert.deepEqual(cloudRunMonitorTargets({ ...config, SIGNALDECK_WORKSPACE_ID: "outside" }), []);
  assert.deepEqual(cloudRunMonitorTargets({ ...config, SIGNALDECK_CLOUD_RUN_MONITOR_TARGETS: JSON.stringify([portal, portal]) }), []);
  assert.deepEqual(cloudRunMonitorTargets({ ...config, SIGNALDECK_CLOUD_RUN_MONITOR_TARGETS: "invalid" }), []);
});

test("only in-window request status, duration and revision from the selected Cloud Run service reach the page", () => {
  const now = new Date("2026-11-28T22:00:00Z");
  const [target] = cloudRunMonitorTargets(environment);
  const record = {
    insertId: "fixture-001",
    logName: "projects/example-project/logs/run.googleapis.com%2Frequests",
    timestamp: "2026-11-28T21:59:00Z",
    resource: { type: "cloud_run_revision", labels: {
      project_id: "example-project", location: "us-central1",
      service_name: "spacical-interiors", revision_name: "spacical-interiors-00002-cs5",
    } },
    traceSampled: true,
    trace: "projects/example-project/traces/0123456789abcdef0123456789abcdef",
    httpRequest: { status: 502, latency: "0.105s", requestMethod: "GET", requestUrl: "https://example.invalid/?private=value", remoteIp: "192.0.2.10" },
  };
  const foreign = { ...record, resource: { ...record.resource, labels: { ...record.resource.labels, service_name: "other" } } };
  const wrongLog = { ...record, logName: "projects/example-project/logs/run.googleapis.com%2Fstdout" };
  const future = { ...record, timestamp: "2026-11-28T22:01:00Z" };
  const expired = { ...record, timestamp: "2026-11-27T21:59:00Z" };
  const invalid = { ...record, httpRequest: { status: 600 } };
  const result = cloudRunRequestRows({ entries: [record, foreign, wrongLog, future, expired, invalid, record] }, target, now);
  assert.deepEqual(result, [{
    id: "spacical-interiors-00002-cs5:2026-11-28T21:59:00Z:fixture-001",
    timestamp: "2026-11-28T21:59:00Z", revision: "spacical-interiors-00002-cs5", status: 502, durationMs: 105,
    method: "GET", sampledTraceId: "0123456789abcdef0123456789abcdef",
  }]);
  for (const trace of ["projects/other-project/traces/0123456789abcdef0123456789abcdef",
    "projects/example-project/traces/00000000000000000000000000000000"]) {
    const [row] = cloudRunRequestRows({ entries: [{ ...record, trace }] }, target, now);
    assert.equal(row.sampledTraceId, undefined);
  }
  const [unsampled] = cloudRunRequestRows({ entries: [{ ...record, traceSampled: false }] }, target, now);
  assert.equal(unsampled.sampledTraceId, undefined);
});
