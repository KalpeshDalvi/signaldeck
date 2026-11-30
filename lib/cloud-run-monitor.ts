import { GoogleAuth } from "google-auth-library";

const PAGE_SIZE = 100;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const readAuth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/logging.read"] });
const resourceName = /^[a-z][a-z0-9-]{0,62}$/;
const workspaceName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const fieldMask = "nextPageToken,entries(insertId,logName,timestamp,resource(type,labels),httpRequest(status,latency))";

export type CloudRunTarget = {
  id: string;
  app: string;
  project: string;
  region: string;
  service: string;
  logView?: string;
  archiveWorkspace?: string;
};
type CloudRunRequest = { id: string; timestamp: string; revision: string; status: number; durationMs: number | null };
type CloudRunLogPage = {
  entries?: {
    insertId?: string;
    logName?: string;
    timestamp?: string;
    resource?: { type?: string; labels?: Record<string, unknown> };
    httpRequest?: { status?: number; latency?: string };
  }[];
  nextPageToken?: string;
};

function parseTarget(value: unknown): CloudRunTarget | null {
  if (!value || typeof value !== "object") return null;
  const { id, app, project, region, service, logView, archiveWorkspace } = value as Record<string, unknown>;
  if (typeof id !== "string" || !workspaceName.test(id) ||
      typeof app !== "string" || !app.trim() || app.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(app) ||
      typeof project !== "string" || !resourceName.test(project) ||
      typeof region !== "string" || !resourceName.test(region) ||
      typeof service !== "string" || !resourceName.test(service)) return null;
  if (logView !== undefined && (typeof logView !== "string" ||
      !logView.startsWith(`projects/${project}/`) ||
      !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/buckets\/[A-Za-z0-9_-]+\/views\/[A-Za-z0-9_-]+$/.test(logView))) return null;
  if (archiveWorkspace !== undefined && (typeof archiveWorkspace !== "string" ||
      archiveWorkspace === "default" || !workspaceName.test(archiveWorkspace))) return null;
  return { id, app: app.trim(), project, region, service, logView, ...(archiveWorkspace ? { archiveWorkspace } : {}) };
}

export function cloudRunMonitorTargets(env: Record<string, string | undefined> = process.env): CloudRunTarget[] {
  const workspace = env.SIGNALDECK_CLOUD_RUN_MONITOR_WORKSPACE;
  if (!workspace || workspace === "default" || !workspaceName.test(workspace) || workspace !== env.SIGNALDECK_WORKSPACE_ID) return [];

  const configured = env.SIGNALDECK_CLOUD_RUN_MONITOR_TARGETS;
  if (configured !== undefined) {
    let values: unknown;
    try {
      values = JSON.parse(configured);
    } catch {
      return [];
    }
    if (!Array.isArray(values) || values.length > 30) return [];
    const targets = new Map<string, CloudRunTarget>();
    const archiveProjects = new Map<string, string>();
    for (const value of values) {
      const target = parseTarget(value);
      if (!target || targets.has(target.id)) return [];
      if (target.archiveWorkspace) {
        const archiveProject = archiveProjects.get(target.archiveWorkspace);
        if (archiveProject && archiveProject !== target.project) return [];
        archiveProjects.set(target.archiveWorkspace, target.project);
      }
      targets.set(target.id, target);
    }
    return [...targets.values()];
  }

  const service = env.SIGNALDECK_CLOUD_RUN_MONITOR_SERVICE;
  const legacy = parseTarget({
    id: service, app: service,
    project: env.SIGNALDECK_CLOUD_RUN_MONITOR_PROJECT,
    region: env.SIGNALDECK_CLOUD_RUN_MONITOR_REGION,
    service, logView: env.SIGNALDECK_CLOUD_RUN_MONITOR_LOG_VIEW || undefined,
  });
  return legacy ? [legacy] : [];
}

export function selectCloudRunTarget(targets: CloudRunTarget[], id: string | string[] | undefined) {
  if (id === undefined) return targets[0];
  return typeof id === "string" ? targets.find(target => target.id === id) : undefined;
}

export function groupCloudRunTargets(targets: CloudRunTarget[]) {
  const apps = new Map<string, CloudRunTarget[]>();
  for (const target of targets) {
    const services = apps.get(target.app) ?? [];
    services.push(target);
    apps.set(target.app, services);
  }
  return apps;
}

export const cloudRunMonitorHref = (id: string) => `/services/cloud-run-monitor?target=${encodeURIComponent(id)}`;

function logName(target: CloudRunTarget) {
  return `projects/${target.project}/logs/run.googleapis.com%2Frequests`;
}

function requestQuery(target: CloudRunTarget, now: Date, errorsOnly: boolean) {
  const since = new Date(now.getTime() - WINDOW_MS);
  return {
    resourceNames: [target.logView ?? `projects/${target.project}`],
    filter: [
      'resource.type="cloud_run_revision"',
      `resource.labels.project_id="${target.project}"`,
      `resource.labels.location="${target.region}"`,
      `resource.labels.service_name="${target.service}"`,
      `logName="${logName(target)}"`,
      ...(errorsOnly ? ["httpRequest.status >= 500", "httpRequest.status <= 599"] : []),
      `timestamp >= "${since.toISOString()}"`,
      `timestamp <= "${now.toISOString()}"`,
    ].join(" AND "),
    orderBy: "timestamp desc",
    pageSize: PAGE_SIZE,
  };
}

export function cloudRunRequestRows(page: CloudRunLogPage, target: CloudRunTarget, now: Date): CloudRunRequest[] {
  const requests = new Map<string, CloudRunRequest>();
  for (const entry of (page.entries ?? []).slice(0, PAGE_SIZE)) {
    const labels = entry?.resource?.labels;
    const { timestamp, insertId, httpRequest } = entry ?? {};
    const time = timestamp ? Date.parse(timestamp) : NaN;
    const revision = labels?.revision_name;
    const status = httpRequest?.status;
    if (entry?.resource?.type !== "cloud_run_revision" || entry.logName !== logName(target) ||
        labels?.project_id !== target.project || labels?.location !== target.region || labels?.service_name !== target.service ||
        typeof revision !== "string" || !resourceName.test(revision) || !timestamp || !Number.isFinite(time) ||
        time < now.getTime() - WINDOW_MS || time > now.getTime() ||
        !insertId || !/^[A-Za-z0-9_.:-]{1,100}$/.test(insertId) ||
        typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) continue;
    const seconds = typeof httpRequest?.latency === "string" && /^\d+(\.\d{1,9})?s$/.test(httpRequest.latency)
      ? Number(httpRequest.latency.slice(0, -1)) : NaN;
    const id = `${revision}:${timestamp}:${insertId}`;
    requests.set(id, { id, timestamp, revision, status, durationMs: Number.isFinite(seconds * 1000) ? seconds * 1000 : null });
  }
  return [...requests.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

export async function readCloudRunRequests(target: CloudRunTarget, { errorsOnly = false } = {}): Promise<
  { status: "available"; requests: CloudRunRequest[]; more: boolean } |
  { status: "unavailable" | "permission_denied" }
> {
  try {
    const token = await readAuth.getAccessToken();
    if (!token) return { status: "unavailable" };
    const now = new Date();
    const endpoint = new URL("https://logging.googleapis.com/v2/entries:list");
    endpoint.searchParams.set("fields", fieldMask);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(requestQuery(target, now, errorsOnly)),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 403) return { status: "permission_denied" };
    if (!response.ok) return { status: "unavailable" };
    const page = await response.json() as CloudRunLogPage;
    if (!page || typeof page !== "object" || Array.isArray(page) ||
        (page.entries !== undefined && !Array.isArray(page.entries))) return { status: "unavailable" };
    const requests = cloudRunRequestRows(page, target, now);
    return {
      status: "available",
      requests: errorsOnly ? requests.filter(request => request.status >= 500) : requests,
      more: Boolean(page.nextPageToken),
    };
  } catch {
    return { status: "unavailable" };
  }
}
