import assert from "node:assert/strict";
import test from "node:test";
import { GET, POST } from "../../app/api/telemetry/route";
import { POST as postTraces } from "../../app/api/otel/v1/traces/route";
import { readTelemetry } from "../telemetry";
import { workspaceId } from "../workspace";

test("dashboard telemetry isolates reader, producer, workspace and invalid payloads", async t => {
  const original = process.env;
  process.env = { ...original, SIGNALDECK_INGESTION_KEY: "write-fixture" };
  t.after(() => { process.env = original; });
  for (const name of ["SUPABASE_URL", "SIGNALDECK_READ_API_URL", "SIGNALDECK_TELEMETRY_READ_KEY"]) delete process.env[name];
  const request = (key: string, body?: string) => new Request("http://localhost/api/telemetry", {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer " + key }, body,
  });
  assert.equal((await GET(request("write-fixture"))).status, 401);
  process.env.SIGNALDECK_TELEMETRY_READ_KEY = "write-fixture";
  assert.equal((await GET(request("write-fixture"))).status, 401);
  process.env.SIGNALDECK_TELEMETRY_READ_KEY = "read-fixture";
  assert.equal((await POST(request("read-fixture", "{}"))).status, 401);
  const other = workspaceId() + "-other";
  const mixed = JSON.stringify({ events: [{message:"should-roll-back"}, {workspace_id:other}] });
  assert.equal((await POST(request("write-fixture", mixed))).status, 400);
  await assert.rejects(readTelemetry(5, undefined, other), /workspace mismatch/);
  const invalid = await postTraces(request("write-fixture", "private-marker{"));
  assert.equal(invalid.status, 400);
  assert.doesNotMatch(await invalid.text(), /private-marker/);
  assert.equal((await POST(request("write-fixture", JSON.stringify({ message:"safe" })))).status, 202);
  const result = await GET(request("read-fixture"));
  assert.equal(result.status, 200);
  const { records } = await result.json();
  assert.deepEqual(records.map((row: {message: string}) => row.message), ["safe"]);
});
