import assert from "node:assert/strict";
import { test } from "node:test";
import { captureEndpointAudit, endpointAuditTarget, findPrecedingIapEnable } from "../endpoint-audit.js";

const endpoint = {
  workspace: "spacical-production",
  service: "spacical-interiors",
  url: new URL("https://fixture.example/"),
};
const env = {
  SIGNALDECK_GCP_PROJECT_ID: "fixture-project",
  SIGNALDECK_CLOUD_RUN_REGION: "us-central1",
  SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW: "projects/fixture-project/locations/global/buckets/fixture/views/endpoint-audit",
};
const target = endpointAuditTarget(endpoint, env);
const failedAt = "2026-12-02T04:53:44.026Z";
const entry = {
  insertId: "fixture-audit-event",
  timestamp: "2026-12-02T04:52:18.380902Z",
  logName: "projects/fixture-project/logs/cloudaudit.googleapis.com%2Factivity",
  resource: {
    type: "cloud_run_revision",
    labels: { project_id: "fixture-project", location: "us-central1", service_name: "spacical-interiors" },
  },
};

test("audit reads are disabled by default and require a view in the monitored project", () => {
  assert.equal(endpointAuditTarget(endpoint, {}), null);
  assert.throws(() => endpointAuditTarget(endpoint, {
    ...env, SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW: env.SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW.replace("fixture-project", "other-project"),
  }));
});

test("queries successful IAP operations on the exact service and requests no raw audit payload", async () => {
  const pages = [{ nextPageToken: "second" }, { entries: [entry, entry] }];
  const evidence = await findPrecedingIapEnable(target, failedAt, {
    token: "fixture",
    fetcher: async (url, options) => {
      const { filter, resourceNames, pageToken } = JSON.parse(options.body);
      assert.deepEqual(resourceNames, [target.view]);
      assert.equal(url.searchParams.get("fields"), "nextPageToken,entries(insertId,logName,timestamp,resource(type,labels))");
      for (const clause of [
        'resource.labels.location="us-central1"',
        'protoPayload.resourceName="namespaces/fixture-project/services/spacical-interiors"',
        'protoPayload.methodName="google.cloud.run.v1.Services.ReplaceService"',
        '(NOT protoPayload.status.code:* OR protoPayload.status.code=0)',
        'protoPayload.request.service.metadata.annotations."run.googleapis.com/iap-enabled"="true"',
        'timestamp>="2026-12-02T04:38:44.026Z"',
        'timestamp<"2026-12-02T04:53:44.026Z"',
      ]) assert.ok(filter.includes(clause));
      assert.equal(pageToken, pages.length === 2 ? undefined : "second");
      return Response.json(pages.shift());
    },
  });
  assert.deepEqual(evidence, { insertId: entry.insertId, observedAt: entry.timestamp });
});

test("ambiguous, incomplete, late and mismatched entries produce no candidate", async () => {
  for (const data of [
    {},
    { entries: [entry, { ...entry, insertId: "another-update" }] },
    { entries: [entry], nextPageToken: "never-ending" },
    { entries: [{ ...entry, timestamp: failedAt }] },
    { entries: [{ ...entry, logName: "wrong-log" }] },
    ...Object.keys(entry.resource.labels).map(label => ({
      entries: [{ ...entry, resource: { ...entry.resource, labels: { ...entry.resource.labels, [label]: "other" } } }],
    })),
  ]) {
    assert.equal(await findPrecedingIapEnable(target, failedAt, {
      token: "fixture", fetcher: async () => Response.json(data),
    }), null);
  }
});

test("without eligible evidence the job never calls Cloud Logging", async () => {
  assert.equal(await captureEndpointAudit({
    query: async () => ({ rows: [] }),
  }, target, { fetcher: async () => assert.fail("unexpected Cloud Logging request") }), false);
});
