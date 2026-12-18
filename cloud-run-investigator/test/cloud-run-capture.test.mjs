import assert from "node:assert/strict";
import test from "node:test";
import { captureWindow, cloudRunCaptureTarget, normalizeCloudRunFailure, persistCloudRunFailures, readCloudRunFailures } from "../cloud-run-capture.js";

const env = {
  SIGNALDECK_WORKSPACE_ID: "spacical-production",
  SIGNALDECK_GCP_PROJECT_ID: "fixture-project",
  SIGNALDECK_CLOUD_RUN_REGION: "us-central1",
  SIGNALDECK_CLOUD_RUN_SERVICE: "spacical",
  SIGNALDECK_CLOUD_RUN_LOG_VIEW: "projects/fixture-project/locations/global/buckets/_Default/views/spacical",
};
const target = cloudRunCaptureTarget(env);
const timestamp = "2026-11-30T12:01:20.123456Z";
const window = { from: Date.parse("2026-11-30T12:00:00Z"), to: Date.parse("2026-11-30T12:05:00Z") };
const entry = {
  insertId: "fixture-log", timestamp, logName: "projects/fixture-project/logs/run.googleapis.com%2Frequests",
  resource: { type: "cloud_run_revision", labels: {
    project_id: "fixture-project", location: "us-central1", service_name: "spacical", revision_name: "spacical-00003",
  } },
  httpRequest: { status: 500, requestUrl: "https://fixture.invalid/private" },
  textPayload: "The request failed because the instance could not start successfully.",
};

test("the job requires a matching log view and a bounded capture window", () => {
  assert.throws(() => cloudRunCaptureTarget({ ...env, SIGNALDECK_WORKSPACE_ID: "default" }));
  assert.throws(() => cloudRunCaptureTarget({ ...env, SIGNALDECK_CLOUD_RUN_LOG_VIEW: env.SIGNALDECK_CLOUD_RUN_LOG_VIEW.replace("fixture-project", "other-project") }));
  assert.throws(() => captureWindow({ SIGNALDECK_CAPTURE_FROM: timestamp }, window.to));
  assert.throws(() => captureWindow({
    SIGNALDECK_CAPTURE_FROM: "2026-11-30T01:00:00Z", SIGNALDECK_CAPTURE_TO: timestamp,
  }, window.to));
  assert.deepEqual(captureWindow({}, 1_000_000), { from: 100_000, to: 1_000_000 });
});

test("only matched request evidence can verify a provider mechanism", () => {
  assert.deepEqual(normalizeCloudRunFailure(entry, target, window), {
    revision: "spacical-00003", insertId: "fixture-log", observedAt: timestamp, status: 500, diagnostic: "startup_failure",
  });
  assert.equal(normalizeCloudRunFailure({ ...entry, textPayload: "unknown sensitive payload" }, target, window).diagnostic, "unattributed");
  assert.equal(normalizeCloudRunFailure({ ...entry, logName: entry.logName.replace("requests", "stderr") }, target, window), null);
  assert.equal(normalizeCloudRunFailure({ ...entry, httpRequest: { status: 200 } }, target, window), null);
  assert.equal(normalizeCloudRunFailure({ ...entry, httpRequest: { status: 429 } }, target, window), null);
  assert.equal(normalizeCloudRunFailure({
    ...entry, httpRequest: { status: 429 }, textPayload: "The request was aborted because there was no available instance.",
  }, target, window).diagnostic, "no_available_instance");
});

test("capture walks scoped pages, deduplicates evidence, and fails on a repeated token", async () => {
  let pages = 0;
  const rows = await readCloudRunFailures(target, window, { token: "fixture", fetcher: async (url, request) => {
    const query = JSON.parse(request.body);
    assert.deepEqual(query.resourceNames, [target.view]);
    assert.ok(url.searchParams.get("fields").includes("httpRequest(status)"));
    assert.match(query.filter, /resource.labels.service_name="spacical"/);
    assert.equal(query.pageToken, pages === 0 ? undefined : "page-2");
    pages++;
    return Response.json({ entries: [entry], ...(pages === 1 ? { nextPageToken: "page-2" } : {}) });
  } });
  assert.equal(pages, 2);
  assert.equal(rows.length, 1);
  await assert.rejects(readCloudRunFailures(target, window, {
    token: "fixture", fetcher: async () => Response.json({ nextPageToken: "same" }),
  }), /repeated a page token/);
});

test("capture batches 100 records at a time, preserves order and rolls back a later failure", async () => {
  const calls = [];
  const client = { async query(sql, args) {
    if (!args) { calls.push(sql); return; }
    assert.deepEqual(args.slice(0, 4), [target.workspace, target.project, target.region, target.service]);
    const rows = JSON.parse(args[4]);
    calls.push(rows.length);
    assert.equal(args[4].includes("private-marker"), false);
    if (rows.length < 100) throw new Error("last batch unavailable");
    return { rows: rows.map((row, index) => {
      assert.equal(row[1], String(index));
      assert.equal(row[2], timestamp);
      return { captured: index % 2 === 0 };
    }) };
  } };
  const failures = Array.from({ length: 101 }, (_, i) => ({
    ...normalizeCloudRunFailure(entry, target, window), insertId: String(i), extra: "private-marker"
  }));
  assert.equal(await persistCloudRunFailures(client, target, []), 0);
  assert.deepEqual(calls, []);
  assert.equal(await persistCloudRunFailures(client, target, failures.slice(0, 100)), 50);
  assert.deepEqual(calls.splice(0), ["BEGIN", 100, "COMMIT"]);
  await assert.rejects(persistCloudRunFailures(client, target, failures), /last batch unavailable/);
  assert.deepEqual(calls, ["BEGIN", 100, 1, "ROLLBACK"]);
});
