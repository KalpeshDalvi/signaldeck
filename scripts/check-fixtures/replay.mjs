import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import pg from "pg";
import { scheduledCheck } from "../scheduled-check.js";

assert.notEqual(process.getuid(), 0);
const db = new pg.Client({ host: "127.0.0.1", database: "signaldeck", user: "postgres" });
await db.connect();
const rows = async sql => (await db.query(sql)).rows;
const slot = Math.floor(Date.now() / 60000) * 60000 - 300000;
const caller = "check@fixture.iam.gserviceaccount.com";
const times = [];
// Recreate the handler for each call so a warm cache cannot mask a DB replay.
async function call(task, minute, status = 204, workspace = "alpha") {
  const preview = task.endsWith("-preview");
  const clock = () => slot + minute * 60000 + 1000;
  const job = "projects/fixture/locations/us-central1/jobs/" + task;
  const env = {
    NODE_OPTIONS: "--import=/app/check-fixtures/sources.mjs",
    FIXTURE_TIME: String(clock()), FIXTURE_FAILURE: minute === 0 ? "iap" : "",
    SIGNALDECK_SCHEDULER_AUDIENCE: "https://fixture.run.app", SIGNALDECK_SCHEDULER_CALLER: caller,
    SIGNALDECK_SCHEDULER_JOB: job, SIGNALDECK_WORKSPACE_ID: workspace,
    SIGNALDECK_ENDPOINT_URL: "https://fixture.example.com/", SIGNALDECK_ENDPOINT_SERVICE: "api",
    SIGNALDECK_ENDPOINT_EXPECTED_TEXT: "Expected page", SIGNALDECK_GCP_PROJECT_ID: "fixture",
    SIGNALDECK_CLOUD_RUN_SERVICE: "api", SIGNALDECK_CLOUD_RUN_REGION: "us-central1",
    SIGNALDECK_CLOUD_RUN_LOG_VIEW: "projects/fixture/locations/global/buckets/test/views/test",
    ...(preview ? { SIGNALDECK_PREVIEW_UNTIL: new Date(clock() + 60000).toISOString() } : {
      PGHOST: "127.0.0.1", PGDATABASE: "signaldeck", PGPASSWORD: "offline",
      PGUSER: task === "probe" ? "signaldeck_endpoint_probe" : "signaldeck_cloud_run_capture"
    })
  };
  const verifier = { verifyIdToken: async () => ({ getPayload: () => ({ email: caller, email_verified: true }) }) };
  const server = createServer(scheduledCheck({ task, clock, env, verifier }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const start = performance.now();
    const res = await fetch("http://127.0.0.1:" + server.address().port + "/run", { method: "POST", headers: {
      authorization: "Bearer offline", "x-cloudscheduler-jobname": job,
      "x-cloudscheduler-scheduletime": new Date(clock() - 1000).toISOString()
    } });
    assert.equal(res.status, status, task + " minute " + minute);
    assert.equal(await res.text(), "");
    if (!preview && status === 204) times.push(Math.round(performance.now() - start));
  } finally { server.close(); }
}
try {
  for (const task of ["probe", "capture"]) {
    await call(task + "-preview", 0);
    await call(task, 0, 503, "beta");
  }
  assert.equal((await rows("SELECT id FROM incidents")).length, 0);
  await call("probe", 0);
  await call("probe", 0);
  await call("probe", 1);
  assert.deepEqual(await rows("SELECT status FROM incidents"), [{ status: "detected" }]);
  await call("probe", 2);
  assert.deepEqual(await rows("SELECT status FROM incidents"), [{ status: "resolved" }]);
  assert.deepEqual(await rows("SELECT sum(samples)::int AS n, sum(healthy)::int AS ok FROM endpoint_daily_samples"),
    [{ n: 3, ok: 2 }]);
  await call("capture", 3);
  await call("capture", 3);
  assert.equal((await rows("SELECT id FROM incidents WHERE workspace_id='alpha'")).length, 2);
  assert.equal((await rows("SELECT id FROM incidents WHERE workspace_id='beta'")).length, 0);
  const evidence = await rows("SELECT source_type,source_event_id FROM investigation_evidence WHERE workspace_id='alpha'");
  assert.equal(evidence.length, 4);
  assert.equal(new Set(evidence.map(e => e.source_event_id)).size, 4);
  assert.equal(evidence.filter(e => e.source_type === "application_log").length, 1);
  console.log("PASS preview, workspace denial, IAP detection, recovery, capture and cold replay. Local worker ms", times);
} finally { await db.end(); }
