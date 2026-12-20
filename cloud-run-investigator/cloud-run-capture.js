import { GoogleAuth } from "google-auth-library";

const name = /^[a-z][a-z0-9-]{0,62}$/;
const workspaceName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const loggingScope = "https://www.googleapis.com/auth/logging.read";
const diagnosticPatterns = [
  ["startup_failure", /^The request failed because the instance could not start successfully\.?$/i],
  ["no_available_instance", /^The request was aborted because there was no available instance\.?$/i],
  ["invalid_or_interrupted_response", /^The request failed because either the HTTP response was malformed or connection to the instance had an error\.?$/i],
];

export function cloudRunCaptureTarget(env = process.env) {
  const workspace = env.SIGNALDECK_WORKSPACE_ID;
  const project = env.SIGNALDECK_GCP_PROJECT_ID;
  const region = env.SIGNALDECK_CLOUD_RUN_REGION;
  const service = env.SIGNALDECK_CLOUD_RUN_SERVICE;
  const view = env.SIGNALDECK_CLOUD_RUN_LOG_VIEW;
  if (!workspaceName.test(workspace ?? "") || workspace === "default" || !name.test(project ?? "") ||
      !name.test(region ?? "") || !name.test(service ?? "") ||
      !view?.startsWith(`projects/${project}/`) ||
      !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/buckets\/[A-Za-z0-9_-]+\/views\/[A-Za-z0-9_-]+$/.test(view)) {
    throw new Error("A dedicated workspace, monitored Cloud Run service, and scoped log view are required");
  }
  return { workspace, project, region, service, view };
}

export function captureWindow(env = process.env, now = Date.now()) {
  const from = env.SIGNALDECK_CAPTURE_FROM;
  const to = env.SIGNALDECK_CAPTURE_TO;
  if (!from && !to) return { from: now - 15 * 60_000, to: now };
  const start = Date.parse(from ?? "");
  const end = Date.parse(to ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end > now ||
      end - start > 2 * 60 * 60_000 || start < now - 7 * 24 * 60 * 60_000) {
    throw new Error("The capture window must be a completed interval of at most two hours within the last seven days");
  }
  return { from: start, to: end };
}

function logName(target) {
  return `projects/${target.project}/logs/run.googleapis.com%2Frequests`;
}

export function normalizeCloudRunFailure(entry, target, window) {
  const labels = entry?.resource?.labels;
  const { timestamp, insertId, httpRequest, textPayload } = entry ?? {};
  const at = Date.parse(timestamp ?? "");
  const revision = labels?.revision_name;
  const status = httpRequest?.status;
  if (entry?.resource?.type !== "cloud_run_revision" || entry.logName !== logName(target) ||
      labels?.project_id !== target.project || labels?.location !== target.region || labels?.service_name !== target.service ||
      !name.test(revision ?? "") || !revision.startsWith(target.service + "-") ||
      !/^[A-Za-z0-9_.:-]{1,100}$/.test(insertId ?? "") ||
      !Number.isFinite(at) || at < window.from || at > window.to ||
      typeof timestamp !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(timestamp) ||
      !Number.isInteger(status) || (status !== 429 && (status < 500 || status > 599))) return null;

  // Keep the platform's classification, never its free text, HTTP URL, headers or client identity.
  const diagnostic = typeof textPayload === "string" && textPayload.length < 240
    ? diagnosticPatterns.find(([, pattern]) => pattern.test(textPayload.trim()))?.[0] ?? "unattributed"
    : "unattributed";
  if (status === 429 && diagnostic !== "no_available_instance") return null;
  return { revision, insertId, observedAt: timestamp, status, diagnostic };
}

export async function readCloudRunFailures(target, window, { fetcher = fetch, token } = {}) {
  const accessToken = token ?? await new GoogleAuth({ scopes: [loggingScope] }).getAccessToken();
  if (!accessToken) throw new Error("Cloud Logging identity unavailable");
  const endpoint = new URL("https://logging.googleapis.com/v2/entries:list");
  endpoint.searchParams.set("fields", "nextPageToken,entries(insertId,logName,timestamp,textPayload,resource(type,labels),httpRequest(status))");
  const filter = [
    'resource.type="cloud_run_revision"',
    `resource.labels.project_id="${target.project}"`,
    `resource.labels.location="${target.region}"`,
    `resource.labels.service_name="${target.service}"`,
    `logName="${logName(target)}"`,
    '((httpRequest.status>=500 AND httpRequest.status<=599) OR httpRequest.status=429)',
    `timestamp>="${new Date(window.from).toISOString()}"`,
    `timestamp<="${new Date(window.to).toISOString()}"`,
  ].join(" AND ");
  const failures = new Map();
  const tokens = new Set();
  let pageToken;
  for (let page = 0; page < 4; page++) {
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resourceNames: [target.view], filter, pageSize: 100, orderBy: "timestamp asc", pageToken }),
      signal: AbortSignal.timeout(8000), redirect: "error",
    });
    if (!response.ok) throw new Error(`Cloud Logging returned HTTP ${response.status}`);
    const data = await response.json();
    if (!data || (data.entries !== undefined && !Array.isArray(data.entries)) ||
        (data.nextPageToken !== undefined && typeof data.nextPageToken !== "string")) {
      throw new Error("Invalid Cloud Logging response");
    }
    for (const entry of data.entries ?? []) {
      const failure = normalizeCloudRunFailure(entry, target, window);
      if (failure) failures.set(`${failure.observedAt}:${failure.insertId}:${failure.revision}`, failure);
    }
    pageToken = data.nextPageToken;
    if (!pageToken) return [...failures.values()];
    if (tokens.has(pageToken)) throw new Error("Cloud Logging repeated a page token");
    tokens.add(pageToken);
  }
  throw new Error("Cloud Run capture exceeded the page budget. Retry with a shorter time window");
}

export async function persistCloudRunFailures(client, target, failures) {
  if (!failures.length) return 0;
  let captured = 0;
  await client.query("BEGIN");
  try {
    // Keep one transaction across pages. Each call still executes the scoped
    // SECURITY DEFINER function, in input order, with the original timestamp.
    for (let i = 0; i < failures.length; i += 100) {
      const batch = failures.slice(i, i + 100).map(({revision, insertId, observedAt, status, diagnostic}) =>
        [revision, insertId, observedAt, status, diagnostic]);
      const { rows } = await client.query(
        `SELECT public.capture_cloud_run_failure($1,$2,$3,$4,
            item->>0, item->>1, (item->>2)::timestamptz, (item->>3)::integer, item->>4) AS captured
         FROM jsonb_array_elements($5::jsonb) WITH ORDINALITY AS batch(item, position)
         ORDER BY position`,
        [target.workspace, target.project, target.region, target.service, JSON.stringify(batch)]
      );
      captured += rows.filter(row => row.captured).length;
    }
    await client.query("COMMIT");
    return captured;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}
