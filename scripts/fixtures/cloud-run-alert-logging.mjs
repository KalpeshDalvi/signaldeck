import assert from "node:assert/strict";

// Loaded only by the disposable production-dashboard test process.
const projects = new Map([
  ["spacical-interiors", { id: "fixture-project", status: 503 }],
  ["spacical-admin", { id: "fixture-project", status: 504 }],
  ["status-portal", { id: "status-project", status: 500 }],
]);
const original = globalThis.fetch;
const appTraceId = process.env.TEST_CLOUD_RUN_TRACE_ID;
const appSpanId = process.env.TEST_CLOUD_RUN_SPAN_ID;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === "object" && "url" in input ? input.url : input);
  if (url.origin !== "https://logging.googleapis.com") return original(input, options);

  assert.equal(url.pathname, "/v2/entries:list");
  const request = new Request(input, options);
  assert.equal(request.headers.get("authorization"), "Bearer cloud-run-fixture-token");
  const query = await request.json();

  const service = query.filter.match(/resource\.labels\.service_name="([^"]+)"/)?.[1];
  const project = projects.get(service);
  assert.ok(project);
  const container = query.filter.includes("varlog%2Fsystem");
  const view = container ? service + "-container" : service;
  assert.deepEqual(query.resourceNames, [`projects/${project.id}/locations/global/buckets/requests/views/${view}`]);
  const entry = (status, service, insertId, age = 1000) => ({
    insertId, timestamp: new Date(Date.now() - age).toISOString(),
    logName: `projects/${project.id}/logs/run.googleapis.com%2Frequests`,
    resource: { type: "cloud_run_revision", labels: {
      project_id: project.id, location: "us-central1", service_name: service, revision_name: service + "-fixture",
    } },
    trace: `projects/${project.id}/traces/${service === "spacical-interiors" && insertId !== "success"
      ? appTraceId : "abcdef0123456789abcdef0123456789"}`,
    traceSampled: insertId === "failure",
    httpRequest: { status, latency: "0.125s", requestMethod: "GET" },
  });
  if (container) {
    assert.doesNotMatch(url.searchParams.get("fields"), /Payload/);
    const stderr = {
      ...entry(500, service, "stderr-event"), severity: "ERROR", spanId: appSpanId,
      logName: `projects/${project.id}/logs/run.googleapis.com%2Fstderr`,
      textPayload: "private fixture container body",
    };
    return Response.json({ entries: [stderr, {
      ...stderr, insertId: "foreign-stderr",
      resource: { ...stderr.resource, labels: { ...stderr.resource.labels, service_name: "foreign", revision_name: "foreign-fixture" } },
    }] });
  }
  const more = service === "spacical-interiors" ? { nextPageToken: "earlier-request-logs" } : {};
  return Response.json({ ...more, entries: [
    entry(project.status, service, "failure"),
    entry(200, service, "success", 3 * 60_000),
    entry(502, "foreign-service", "foreign"),
  ] });
};
