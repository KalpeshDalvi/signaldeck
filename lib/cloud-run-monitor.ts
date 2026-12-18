import { GoogleAuth } from "google-auth-library";
import type { TelemetryRecord } from "./telemetry";

const PAGE_SIZE = 100;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const readAuth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/logging.read"] });
const resourceName = /^[a-z][a-z0-9-]{0,62}$/;
const workspaceName = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const fieldMask = "nextPageToken,entries(insertId,logName,timestamp,trace,traceSampled,resource(type,labels),httpRequest(status,latency,requestMethod))";

export type CloudRunTarget = {
  id: string;
  app: string;
  project: string;
  region: string;
  service: string;
  logView?: string;
  containerLogView?: string;
  archiveWorkspace?: string;
};
export type CloudRunRequest = {
  id: string; timestamp: string; revision: string; status: number; durationMs: number | null;
  method?: string; traceId?: string; sampledTraceId?: string;
};
const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);
type CloudRunLogPage = {
  entries?: {
    insertId?: string;
    logName?: string;
    timestamp?: string;
    trace?: string;
    traceSampled?: boolean;
    spanId?: string;
    severity?: string;
    resource?: { type?: string; labels?: Record<string, unknown> };
    httpRequest?: { status?: number; latency?: string; requestMethod?: string };
  }[];
  nextPageToken?: string;
};

function parseTarget(value: unknown): CloudRunTarget | null {
  if (!value || typeof value !== "object") return null;
  const { id, app, project, region, service, logView, containerLogView, archiveWorkspace } = value as Record<string, unknown>;
  if (typeof id !== "string" || !workspaceName.test(id) ||
      typeof app !== "string" || !app.trim() || app.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(app) ||
      typeof project !== "string" || !resourceName.test(project) ||
      typeof region !== "string" || !resourceName.test(region) ||
      typeof service !== "string" || !resourceName.test(service)) return null;
  function validView(view: unknown): view is string | undefined {
    return view === undefined || (typeof view === "string" &&
      view.startsWith(`projects/${project}/`) &&
      /^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/buckets\/[A-Za-z0-9_-]+\/views\/[A-Za-z0-9_-]+$/.test(view));
  }
  if (!validView(logView) || !validView(containerLogView) || (containerLogView && containerLogView === logView)) return null;
  if (archiveWorkspace !== undefined && (typeof archiveWorkspace !== "string" ||
      archiveWorkspace === "default" || !workspaceName.test(archiveWorkspace))) return null;
  return { id, app: app.trim(), project, region, service, logView, ...(containerLogView ? { containerLogView } : {}), ...(archiveWorkspace ? { archiveWorkspace } : {}) };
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

function logScope(target: CloudRunTarget, now: Date, windowMs: number) {
  return [
    'resource.type="cloud_run_revision"',
    `resource.labels.project_id="${target.project}"`,
    `resource.labels.location="${target.region}"`,
    `resource.labels.service_name="${target.service}"`,
    `timestamp >= "${new Date(now.getTime() - windowMs).toISOString()}"`,
    `timestamp <= "${now.toISOString()}"`,
  ];
}

function logWindow(minutes: number) {
  return [15, 60, 360, 1440, 10080].includes(minutes) ? minutes * 60_000 : WINDOW_MS;
}

function cloudRunTraceId(value: string | undefined, project: string) {
  const prefix = `projects/${project}/traces/`;
  const id = typeof value === "string" && value.startsWith(prefix) ? value.slice(prefix.length) : "";
  return /^(?!0{32}$)[0-9a-f]{32}$/i.test(id) ? id.toLowerCase() : undefined;
}

export function cloudRunRequestRows(page: CloudRunLogPage, target: CloudRunTarget, now: Date, windowMs = WINDOW_MS): CloudRunRequest[] {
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
        time < now.getTime() - windowMs || time > now.getTime() ||
        !insertId || !/^[A-Za-z0-9_.:-]{1,100}$/.test(insertId) ||
        typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599) continue;
    const seconds = typeof httpRequest?.latency === "string" && /^\d+(\.\d{1,9})?s$/.test(httpRequest.latency)
      ? Number(httpRequest.latency.slice(0, -1)) : NaN;
    const id = `${revision}:${timestamp}:${insertId}`;
    const traceId = cloudRunTraceId(entry.trace, target.project);
    const method = httpRequest?.requestMethod;
    requests.set(id, {
      id, timestamp, revision, status, durationMs: Number.isFinite(seconds * 1000) ? seconds * 1000 : null,
      ...(typeof method === "string" && methods.has(method) ? { method } : {}),
      ...(traceId ? { traceId, ...(entry.traceSampled === true ? { sampledTraceId: traceId } : {}) } : {}),
    });
  }
  return [...requests.values()].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

async function readLogPage(view: string, filter: string[], fields: string): Promise<
  { status: "available"; page: CloudRunLogPage } | { status: "unavailable" | "permission_denied" }
> {
  try {
    const token = await readAuth.getAccessToken();
    if (!token) return { status: "unavailable" };
    const endpoint = new URL("https://logging.googleapis.com/v2/entries:list");
    endpoint.searchParams.set("fields", fields);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ resourceNames: [view], filter: filter.join(" AND "), orderBy: "timestamp desc", pageSize: PAGE_SIZE }),
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (response.status === 403) return { status: "permission_denied" };
    if (!response.ok) return { status: "unavailable" };
    const page = await response.json() as CloudRunLogPage;
    if (!page || typeof page !== "object" || Array.isArray(page) ||
        (page.entries !== undefined && !Array.isArray(page.entries))) return { status: "unavailable" };
    return { status: "available", page };
  } catch {
    return { status: "unavailable" };
  }
}

type LogRange = { from: string; to: string };

export async function readCloudRunRequests(target: CloudRunTarget, { errorsOnly = false, minutes = 1440, range }: {
  errorsOnly?: boolean; minutes?: number; range?: LogRange;
} = {}) {
  const now = range ? new Date(range.to) : new Date();
  const windowMs = range ? now.getTime() - Date.parse(range.from) : logWindow(minutes);
  const filter = [...logScope(target, now, windowMs), `logName="${logName(target)}"`,
    ...(errorsOnly ? ["httpRequest.status >= 500", "httpRequest.status <= 599"] : [])];
  const result = await readLogPage(target.logView ?? `projects/${target.project}`, filter, fieldMask);
  if (result.status !== "available") return result;
  const requests = cloudRunRequestRows(result.page, target, now, windowMs);
  return {
    status: "available" as const,
    requests: errorsOnly ? requests.filter(request => request.status >= 500) : requests,
    window: { start: now.getTime() - windowMs, end: now.getTime() },
    historical: Boolean(range),
    more: Boolean(result.page.nextPageToken),
  };
}

export type CloudRunContainerLog = {
  id: string; timestamp: string; revision: string; severity: string; stream: string;
  sourceId: string; traceId?: string; spanId?: string;
};

const containerStreams = ["stdout", "stderr", "varlog/system"] as const;
const severities = new Set(["DEFAULT", "DEBUG", "INFO", "NOTICE", "WARNING", "ERROR", "CRITICAL", "ALERT", "EMERGENCY"]);

function containerLogNames(target: CloudRunTarget) {
  return new Map(containerStreams.map(stream => [
    `projects/${target.project}/logs/${encodeURIComponent(`run.googleapis.com/${stream}`)}`, stream,
  ]));
}

export function cloudRunContainerLogRows(page: CloudRunLogPage, target: CloudRunTarget, now: Date, windowMs: number) {
  const names = containerLogNames(target);
  const rows = new Map<string, CloudRunContainerLog>();
  for (const entry of (page.entries ?? []).slice(0, PAGE_SIZE)) {
    const labels = entry?.resource?.labels;
    const stream = names.get(entry?.logName ?? "");
    const { timestamp, insertId } = entry ?? {};
    const revision = labels?.revision_name;
    const time = timestamp ? Date.parse(timestamp) : NaN;
    if (!stream || entry?.resource?.type !== "cloud_run_revision" || labels?.project_id !== target.project ||
        labels?.location !== target.region || labels?.service_name !== target.service ||
        typeof revision !== "string" || !resourceName.test(revision) ||
        !timestamp || !Number.isFinite(time) || time < now.getTime() - windowMs || time > now.getTime() ||
        !insertId || !/^[A-Za-z0-9_.:-]{1,100}$/.test(insertId)) continue;
    const severity = entry.severity && severities.has(entry.severity) ? entry.severity : "DEFAULT";
    const id = `${stream}:${revision}:${timestamp}:${insertId}`;
    const traceId = cloudRunTraceId(entry.trace, target.project);
    const spanId = traceId && typeof entry.spanId === "string" && /^(?!0{16}$)[0-9a-f]{16}$/i.test(entry.spanId)
      ? entry.spanId.toLowerCase() : undefined;
    rows.set(id, { id, sourceId: insertId, timestamp, revision, severity, stream, ...(traceId ? { traceId } : {}), ...(spanId ? { spanId } : {}) });
  }
  return [...rows.values()];
}

export async function readCloudRunContainerLogs(target: CloudRunTarget, minutes: number, range?: LogRange) {
  if (!target.containerLogView) return { status: "not_configured" as const };
  const now = range ? new Date(range.to) : new Date();
  const windowMs = range ? now.getTime() - Date.parse(range.from) : logWindow(minutes);
  const filter = [...logScope(target, now, windowMs),
    `(${[...containerLogNames(target).keys()].map(name => `logName="${name}"`).join(" OR ")})`];
  const result = await readLogPage(target.containerLogView, filter,
    "nextPageToken,entries(insertId,logName,timestamp,severity,trace,spanId,resource(type,labels))");
  if (result.status !== "available") return result;
  return { status: "available" as const, logs: cloudRunContainerLogRows(result.page, target, now, windowMs) };
}

export function correlateCloudRunLogs(
  target: CloudRunTarget, logs: CloudRunContainerLog[], requests: CloudRunRequest[], spans: TelemetryRecord[],
) {
  const requestByTrace = new Map<string, CloudRunRequest | null>();
  for (const request of requests) {
    if (!request.traceId) continue;
    const key = `${request.revision}:${request.traceId}`;
    requestByTrace.set(key, requestByTrace.has(key) ? null : request);
  }
  const spanById = new Map<string, TelemetryRecord>();
  for (const span of spans) {
    if (!target.archiveWorkspace || span.workspace_id !== target.archiveWorkspace || span.service_name !== target.service ||
        !span.trace_id || !span.span_id || span.signal_type !== "trace") continue;
    spanById.set(`${span.trace_id}:${span.span_id}`, span);
  }
  return logs.map(log => ({
    log,
    request: requestByTrace.get(`${log.revision}:${log.traceId}`) ?? undefined,
    span: spanById.get(`${log.traceId}:${log.spanId}`),
  }));

}
