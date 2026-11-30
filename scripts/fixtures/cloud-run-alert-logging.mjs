import assert from "node:assert/strict";

// Loaded only by the disposable production-dashboard test process.
const projects = new Map([
  ["spacical-interiors", { id: "fixture-project", status: 503 }],
  ["spacical-admin", { id: "fixture-project", status: 504 }],
  ["status-portal", { id: "status-project", status: 500 }],
]);
const original = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === "object" && "url" in input ? input.url : input);
  if (url.origin !== "https://logging.googleapis.com") return original(input, options);

  assert.equal(url.pathname, "/v2/entries:list");
  const request = new Request(input, options);
  assert.equal(request.headers.get("authorization"), "Bearer cloud-run-fixture-token");
  const query = await request.json();
  assert.match(query.filter, /httpRequest\.status >= 500 AND httpRequest\.status <= 599/);
  const service = query.filter.match(/resource\.labels\.service_name="([^"]+)"/)?.[1];
  const project = projects.get(service);
  assert.ok(project);
  assert.deepEqual(query.resourceNames, [`projects/${project.id}/locations/global/buckets/requests/views/${service}`]);
  const entry = (status, service, insertId) => ({
    insertId, timestamp: new Date(Date.now() - 1000).toISOString(),
    logName: `projects/${project.id}/logs/run.googleapis.com%2Frequests`,
    resource: { type: "cloud_run_revision", labels: {
      project_id: project.id, location: "us-central1", service_name: service, revision_name: service + "-fixture",
    } },
    httpRequest: { status, latency: "0.125s" },
  });
  return Response.json({ entries: [
    entry(project.status, service, "failure"),
    entry(200, service, "success"),
    entry(502, "foreign-service", "foreign"),
  ] });
};
