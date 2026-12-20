import { GoogleAuth } from "google-auth-library";
import { cloudRunCaptureTarget } from "./cloud-run-capture.js";

const method = "google.cloud.run.v1.Services.ReplaceService";
const loggingScope = "https://www.googleapis.com/auth/logging.read";
const lookbackMs = 15 * 60_000;

export function endpointAuditTarget(endpoint, env = process.env) {
  if (!env.SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW) return null;
  return {
    ...cloudRunCaptureTarget({
      ...env,
      SIGNALDECK_WORKSPACE_ID: endpoint.workspace,
      SIGNALDECK_CLOUD_RUN_SERVICE: endpoint.service,
      SIGNALDECK_CLOUD_RUN_LOG_VIEW: env.SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW,
    }),
    url: endpoint.url,
  };
}

export async function findPrecedingIapEnable(target, failedAt, { fetcher = fetch, token } = {}) {
  const end = new Date(failedAt);
  const start = new Date(end.getTime() - lookbackMs);
  const logName = `projects/${target.project}/logs/cloudaudit.googleapis.com%2Factivity`;
  const filter = [
    `logName="${logName}"`,
    'resource.type="cloud_run_revision"',
    `resource.labels.project_id="${target.project}"`,
    `resource.labels.location="${target.region}"`,
    `resource.labels.service_name="${target.service}"`,
    'protoPayload.serviceName="run.googleapis.com"',
    `protoPayload.methodName="${method}"`,
    `protoPayload.resourceName="namespaces/${target.project}/services/${target.service}"`,
    '(NOT protoPayload.status.code:* OR protoPayload.status.code=0)',
    'protoPayload.request.service.metadata.annotations."run.googleapis.com/iap-enabled"="true"',
    `timestamp>="${start.toISOString()}"`,
    `timestamp<"${end.toISOString()}"`,
  ].join(" AND ");

  const accessToken = token ?? await new GoogleAuth({ scopes: [loggingScope] }).getAccessToken();
  if (!accessToken) throw new Error("Cloud Logging identity unavailable");
  const endpoint = new URL("https://logging.googleapis.com/v2/entries:list");
  // Logging applies the request and status predicates before projection. Keep the raw audit payload out of the job.
  endpoint.searchParams.set("fields", "nextPageToken,entries(insertId,logName,timestamp,resource(type,labels))");
  const signal = AbortSignal.timeout(5000);
  let pageToken;
  let candidate;
  for (let page = 0; page < 3; page++) {
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resourceNames: [target.view], filter, pageSize: 25, orderBy: "timestamp desc", pageToken }),
      signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error("Cloud Logging rejected the scoped audit query");
    const data = await response.json();
    if (!data || (data.entries !== undefined && !Array.isArray(data.entries)) ||
        (data.nextPageToken !== undefined && typeof data.nextPageToken !== "string")) {
      throw new Error("Invalid Cloud Logging audit response");
    }
    for (const entry of data.entries ?? []) {
      const { resource, insertId, timestamp } = entry ?? {};
      const labels = resource?.labels;
      const at = Date.parse(timestamp ?? "");
      if (entry?.logName !== logName || resource?.type !== "cloud_run_revision" ||
          labels?.project_id !== target.project || labels?.location !== target.region || labels?.service_name !== target.service ||
          typeof insertId !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(insertId) ||
          typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(timestamp) ||
          !Number.isFinite(at) || at < start.getTime() || at >= end.getTime()) return null;
      if (candidate && (candidate.insertId !== insertId || candidate.observedAt !== timestamp)) return null;
      candidate = { insertId, observedAt: timestamp };
    }
    if (!data.nextPageToken) return candidate ?? null;
    pageToken = data.nextPageToken;
  }
  return null;
}

export async function captureEndpointAudit(client, target, options) {
  const scope = [target.workspace, target.url.href, target.service, target.project, target.region];
  const { rows: [pending] } = await client.query(
    "SELECT * FROM public.pending_endpoint_iap_audit($1,$2,$3,$4,$5)", scope,
  );
  if (!pending) return false;
  const candidate = await findPrecedingIapEnable(target, pending.failed_at, options);
  if (!candidate) return false;
  const { rows: [result] } = await client.query(
    "SELECT public.archive_endpoint_iap_audit($1,$2,$3,$4,$5,$6,$7,$8) AS captured",
    [...scope, pending.investigation_id, candidate.insertId, candidate.observedAt],
  );
  return result.captured;
}
