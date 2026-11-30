import assert from "node:assert/strict";

// Loaded only by the disposable production-dashboard test process.
const original = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === "object" && "url" in input ? input.url : input);
  if (url.origin !== "https://logging.googleapis.com") return original(input, options);

  assert.equal(url.pathname, "/v2/entries:list");
  const request = new Request(input, options);
  assert.equal(request.headers.get("authorization"), "Bearer cloud-run-fixture-token");
  const query = await request.json();
  assert.deepEqual(query.resourceNames, ["projects/fixture-project/locations/global/buckets/requests/views/production"]);
  assert.match(query.filter, /httpRequest\.status >= 500 AND httpRequest\.status <= 599/);
  assert.match(query.filter, /resource\.labels\.service_name="spacical-interiors"/);
  const entry = (status, service, insertId) => ({
    insertId, timestamp: new Date(Date.now() - 1000).toISOString(),
    logName: "projects/fixture-project/logs/run.googleapis.com%2Frequests",
    resource: { type: "cloud_run_revision", labels: {
      project_id: "fixture-project", location: "us-central1", service_name: service, revision_name: service + "-fixture",
    } },
    httpRequest: { status, latency: "0.125s" },
  });
  return Response.json({ entries: [
    entry(503, "spacical-interiors", "failure"),
    entry(200, "spacical-interiors", "success"),
    entry(502, "foreign-service", "foreign"),
  ] });
};
