import assert from "node:assert/strict";
import test from "node:test";
import { cloudRunMonitorTarget, cloudRunRequestRows } from "../cloud-run-monitor";

const environment = {
  SIGNALDECK_WORKSPACE_ID: "spacical",
  SIGNALDECK_CLOUD_RUN_MONITOR_WORKSPACE: "spacical",
  SIGNALDECK_CLOUD_RUN_MONITOR_PROJECT: "example-project",
  SIGNALDECK_CLOUD_RUN_MONITOR_REGION: "us-central1",
  SIGNALDECK_CLOUD_RUN_MONITOR_SERVICE: "spacical-interiors",
};

test("the Cloud Run monitor requires an explicitly isolated workspace and fixed service", () => {
  assert.ok(cloudRunMonitorTarget(environment));
  assert.equal(cloudRunMonitorTarget({ ...environment, SIGNALDECK_WORKSPACE_ID: "default" }), null);
  assert.equal(cloudRunMonitorTarget({ ...environment, SIGNALDECK_CLOUD_RUN_MONITOR_SERVICE: 'a" OR severity>=ERROR' }), null);
  assert.equal(cloudRunMonitorTarget({ ...environment, SIGNALDECK_CLOUD_RUN_MONITOR_LOG_VIEW:
    "projects/unrelated-project/locations/global/buckets/logs/views/spacical" }), null);
});

test("only in-window request status, duration and revision from the selected Cloud Run service reach the page", () => {
  const now = new Date("2026-11-28T22:00:00Z");
  const target = cloudRunMonitorTarget(environment)!;
  const record = {
    insertId: "fixture-001",
    logName: "projects/example-project/logs/run.googleapis.com%2Frequests",
    timestamp: "2026-11-28T21:59:00Z",
    resource: { type: "cloud_run_revision", labels: {
      project_id: "example-project", location: "us-central1",
      service_name: "spacical-interiors", revision_name: "spacical-interiors-00002-cs5",
    } },
    httpRequest: { status: 502, latency: "0.105s", requestUrl: "https://example.invalid/?private=value", remoteIp: "192.0.2.10" },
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
  }]);
});
