import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { scheduledCheck } from "../scheduled-check.js";

const env = {
  SIGNALDECK_SCHEDULER_AUDIENCE: "https://test.example.run.app",
  SIGNALDECK_SCHEDULER_CALLER: "scheduler@fixture.iam.gserviceaccount.com",
  SIGNALDECK_SCHEDULER_JOB: "projects/fixture/locations/us-central1/jobs/check"
};
const slot = "2026-12-28T14:30:00Z";
const headers = {
  authorization: "Bearer fixture",
  "x-cloudscheduler-jobname": env.SIGNALDECK_SCHEDULER_JOB,
  "x-cloudscheduler-scheduletime": slot
};
async function fixture(t, execute, task = "probe", settings = env, clock = () => Date.parse(slot) + 2000) {
  const verifier = {
    async verifyIdToken({ idToken, audience }) {
      assert.equal(audience, env.SIGNALDECK_SCHEDULER_AUDIENCE);
      if (idToken === "invalid") throw new Error("invalid credential");
      return { getPayload: () => ({
        email: idToken === "other" ? "other@example.org" : env.SIGNALDECK_SCHEDULER_CALLER,
        email_verified: idToken !== "unverified"
      }) };
    }
  };
  const server = createServer(scheduledCheck({ task, env: settings, verifier, execute, clock }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return async (options = {}, path = "/run") => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path,
      { method: "POST", headers, ...options });
    assert.equal(await response.text(), "");
    return response.status;
  };
}
test("only fixed tasks with explicit invocation settings and rolling windows start", () => {
  for (const config of [{ task: "job", env }, { task: "probe", env: {} },
    { task: "capture", env: { ...env, SIGNALDECK_CAPTURE_FROM: slot } }]) {
    assert.throws(() => scheduledCheck(config));
  }
});
test("no execution for wrong identity, wrong schedule, stale slots or caller input", async t => {
  let calls = 0;
  const send = await fixture(t, async () => { calls++; return {}; });
  assert.equal(await send({ method: "GET" }), 404);
  assert.equal(await send({}, "/run?target=other"), 404);
  assert.equal(await send({ body: "untrusted" }), 400);
  assert.equal(await send({ headers: {} }), 401);
  for (const [field, value, status] of [
    ["authorization", "Bearer invalid", 401], ["authorization", "Bearer other", 403],
    ["authorization", "Bearer unverified", 403], ["x-cloudscheduler-jobname", "other", 403],
    ["x-cloudscheduler-scheduletime", "2026-12-28T14:29:00Z", 400],
    ["x-cloudscheduler-scheduletime", "2026-12-28T14:31:00Z", 400],
    ["x-cloudscheduler-scheduletime", "invalid", 400]
  ]) assert.equal(await send({ headers: { ...headers, [field]: value } }), status);
  assert.equal(calls, 0);
});
test("probe waits for completion, prevents overlap and drops a successful replay", async t => {
  let calls = 0;
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const send = await fixture(t, async (bin, args) => {
    calls++;
    started.resolve(args);
    await finish.promise;
    return { stdout: JSON.stringify({ observedAt: slot, outcome: "recorded" }) + "\nprivate observation" };
  });
  const pending = send();
  assert.match((await started.promise)[0], /\/probe-endpoint\.js$/);
  assert.equal(await send(), 503);
  finish.resolve();
  assert.equal(await pending, 204);
  assert.equal(await send(), 204);
  assert.equal(calls, 1);
});
test("failed capture can retry without disclosing exception or output", async t => {
  let calls = 0;
  const send = await fixture(t, async (_bin, args) => {
    assert.match(args[0], /\/capture-cloud-run\.js$/);
    if (++calls === 1) throw new Error("fixture exception");
    return {};
  }, "capture");
  assert.equal(await send(), 503);
  assert.equal(await send(), 204);
  assert.equal(calls, 2);
});

test("preview is time limited, cannot have database settings and always passes --preview", async t => {
  let now = Date.parse(slot);
  const clock = () => now;
  const settings = { ...env, SIGNALDECK_PREVIEW_UNTIL: new Date(now + 60000).toISOString() };
  for (const task of ["probe-preview", "capture-preview"]) {
    for (const invalid of [env, { ...settings, PGPASSWORD: "fixture" }, { ...settings, DATABASE_URL: "fixture" },
      { ...settings, SIGNALDECK_PREVIEW_UNTIL: new Date(now + 86400001).toISOString() }]) {
      assert.throws(() => scheduledCheck({ task, env: invalid, clock }));
    }
    let calls = 0;
    const send = await fixture(t, async (_bin, args, options) => {
      calls++;
      assert.deepEqual(args.slice(1), ["--preview"]);
      assert.equal(options.timeout, task === "probe-preview" ? 40000 : 110000);
      return { stdout: JSON.stringify({ observedAt: slot }) };
    }, task, settings, clock);
    assert.equal(await send(), 204);
    now += 60000;
    assert.equal(await send(), 410);
    now -= 60000;
    assert.equal(calls, 1);
  }
  assert.throws(() => scheduledCheck({ task: "capture", env: settings, clock }));
});

test("a successful child process cannot mask a missed probe minute or unrecognized outcome", async t => {
  for (const result of [
    { observedAt: "2026-12-28T14:31:00Z", outcome: "recorded" },
    { observedAt: slot, outcome: "unknown" }, { outcome: "duplicate" }
  ]) {
    const send = await fixture(t, async (_bin, _args, options) => {
      assert.equal(options.env.SIGNALDECK_PROBE_SLOT_MS, String(Date.parse(slot)));
      return { stdout: JSON.stringify(result) };
    });
    assert.equal(await send(), 503);
  }
});

test("Scheduler short ID and offset share a UTC minute with the canonical job", async t => {
  let calls = 0;
  const send = await fixture(t, async () => {
    calls++;
    return { stdout: JSON.stringify({ observedAt: "2026-12-28T14:30:01.800Z", outcome: "recorded" }) };
  });
  const actual = { ...headers, "x-cloudscheduler-jobname": "check",
    "x-cloudscheduler-scheduletime": "2026-12-28T14:30:01.554211+00:00" };
  assert.equal(await send({ headers: { ...actual, "x-cloudscheduler-jobname": "projects/other/locations/us-central1/jobs/check" } }), 403);
  assert.equal(await send({ headers: { ...actual, "x-cloudscheduler-scheduletime": "2026-12-28T14:31:00.001+00:00" } }), 400);
  assert.equal(await send({ headers: actual }), 204);
  assert.equal(await send(), 204);
  assert.equal(calls, 1);
});
