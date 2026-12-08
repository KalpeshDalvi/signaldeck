import { readCloudRunContainerLogs, readCloudRunRequests } from "./cloud-run-monitor";
import { alertSources, readProjectArchive, type AlertSource } from "./project-alerts";
import { getReadApiIdentityToken } from "./read-api-auth";
import type { TelemetryRecord } from "./telemetry";
import { listProjectAvailability } from "./project-history";

export type ProjectView = "overview" | "incidents" | "correlation" | "traces" | "logs";
type Lab = Extract<AlertSource, { kind: "archive" }>;
type CloudRun = Extract<AlertSource, { kind: "cloud-run" }>;
type Spans =
  | { status: "available"; records: TelemetryRecord[]; selectedRecords?: TelemetryRecord[] }
  | { status: "unavailable" | "not_configured" };

export type ProjectObservation =
  | {
      kind: "archive";
      source: Lab;
      spans: Spans | null;
      archive: Awaited<ReturnType<typeof readProjectArchive>> | null;
    }
  | {
      kind: "cloud-run";
      source: CloudRun;
      requests: Awaited<ReturnType<typeof readCloudRunRequests>>;
      containerLogs: Awaited<ReturnType<typeof readCloudRunContainerLogs>> | null;
      appSpans: Spans | null;
      endpointChecks: Awaited<ReturnType<typeof listProjectAvailability>> | null;
    };

export const projectTraceRanges = [
  [15, "15 min"], [60, "1 hour"], [360, "6 hours"], [1440, "24 hours"], [10080, "7 days"],
] as const;

const traceId = /^[0-9a-f]{32}$/i;
const spanId = /^[0-9a-f]{16}$/i;
const label = /^[a-zA-Z0-9_.:-]{1,128}$/;
const methods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD", "CONNECT", "TRACE"]);

function decodeSpan(input: unknown, workspace: string): TelemetryRecord | null {
  if (!input || typeof input !== "object") return null;
  const row = input as Record<string, unknown>;
  if (typeof row.trace_id !== "string" || !traceId.test(row.trace_id) ||
      typeof row.span_id !== "string" || !spanId.test(row.span_id) ||
      typeof row.service_name !== "string" || !label.test(row.service_name) ||
      typeof row.environment !== "string" || !label.test(row.environment) ||
      typeof row.observed_at !== "string" || !Number.isFinite(Date.parse(row.observed_at))) return null;

  const status = typeof row.status_code === "number" && Number.isInteger(row.status_code) &&
    row.status_code >= 100 && row.status_code <= 599 ? row.status_code : undefined;
  const method = typeof row.method === "string" && methods.has(row.method) ? row.method : undefined;
  const kind = typeof row.kind === "number" && Number.isInteger(row.kind) ? row.kind : undefined;
  const operation = kind === 2 ? "Server request" : kind === 3 ? "Dependency call" : "Application span";
  return {
    id: typeof row.id === "string" && /^[a-f0-9-]{36}$/i.test(row.id) ? row.id : undefined,
    workspace_id: workspace, signal_type: "trace", service_name: row.service_name, environment: row.environment,
    severity: row.failed === true ? "ERROR" : undefined,
    message: method ? (status ? `${method} · HTTP ${status}` : method) : (status ? `HTTP ${status}` : operation),
    trace_id: row.trace_id.toLowerCase(), span_id: row.span_id.toLowerCase(),
    parent_span_id: typeof row.parent_span_id === "string" && spanId.test(row.parent_span_id)
      ? row.parent_span_id.toLowerCase() : undefined,
    duration_ms: typeof row.duration_ms === "number" && Number.isFinite(row.duration_ms) && row.duration_ms >= 0
      ? row.duration_ms : undefined,
    status_code: status, observed_at: row.observed_at,
    attributes: { ...(method ? { "http.request.method": method } : {}), ...(kind ? { "otel.span.kind": kind } : {}) },
  };
}

type ObservationRange = { from: string; to: string };

async function readProjectSpans(source: Lab, minutes: number, appWorkspace?: string, range?: ObservationRange, trace?: string): Promise<Spans> {
  const key = appWorkspace ? process.env.SIGNALDECK_APP_SPANS_KEY : process.env.SIGNALDECK_PROJECT_SPANS_KEY;
  const workspace = appWorkspace ?? source.workspace;
  if (!key) return { status: "not_configured" };
  try {
    const idToken = await getReadApiIdentityToken(source.audience);
    if (!idToken) return { status: "unavailable" };
    const url = new URL(appWorkspace ? "/v1/app-project-spans" : "/v1/project-spans", source.api);
    url.searchParams.set("minutes", String(minutes));
    if (appWorkspace) url.searchParams.set("workspace", appWorkspace);
    if (range) {
      url.searchParams.set("from", range.from);
      url.searchParams.set("to", range.to);
    }
    if (trace) url.searchParams.set("trace", trace);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, "X-Serverless-Authorization": idToken },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { status: "unavailable" };
    const feed = await response.json();
    if (feed?.workspace_id !== workspace || !Array.isArray(feed.spans)) return { status: "unavailable" };

    const records = new Map<string, TelemetryRecord>();
    for (const item of feed.spans.slice(0, 500)) {
      const record = decodeSpan(item, workspace);
      if (!record) return { status: "unavailable" };
      const id = `${record.trace_id}:${record.span_id}`;
      if (!records.has(id)) records.set(id, record);
    }
    return { status: "available", records: [...records.values()] };
  } catch {
    return { status: "unavailable" };
  }
}

async function readSpanObservation(source: Lab, minutes: number, appWorkspace?: string, range?: ObservationRange, trace?: string): Promise<Spans> {
  const sample = await readProjectSpans(source, minutes, appWorkspace, range, range ? trace : undefined);
  if (range || !trace || sample.status !== "available" || sample.records.some(record => record.trace_id === trace)) return sample;

  const selection = await readProjectSpans(source, minutes, appWorkspace, undefined, trace);
  return selection.status === "available"
    ? { ...sample, selectedRecords: selection.records.filter(record => record.trace_id === trace) }
    : sample;
}

export async function readProjectObservations(sources: AlertSource[], view: ProjectView, minutes: number, range?: ObservationRange, trace?: string) {
  const observations: ProjectObservation[] = [];
  const reader = view !== "incidents"
    ? alertSources().find((source): source is Lab => source.kind === "archive") : undefined;
  const appWorkspace = process.env.SIGNALDECK_APP_SPANS_WORKSPACE;
  const overviewWorkspaces = new Map<string, ReturnType<typeof listProjectAvailability>>();
  function endpointChecks(workspace: string | undefined) {
    if (view !== "overview" || !workspace || process.env.SIGNALDECK_PROJECT_ENDPOINTS_ENABLED !== "true") return null;
    let lookup = overviewWorkspaces.get(workspace);
    if (!lookup) {
      lookup = listProjectAvailability(workspace);
      overviewWorkspaces.set(workspace, lookup);
    }
    return lookup;
  }
  for (let offset = 0; offset < sources.length; offset += 5) {
    const batch = sources.slice(offset, offset + 5).map(async (source): Promise<ProjectObservation> => {
      if (source.kind === "cloud-run") {
        const [requests, containerLogs, appSpans, checks] = await Promise.all([
          readCloudRunRequests(source.target, { errorsOnly: view === "incidents",
            minutes: view === "logs" || view === "traces" || view === "correlation" ? minutes : 1440, range }),
          view === "logs" ? readCloudRunContainerLogs(source.target, minutes, range) : null,
          reader && appWorkspace && source.target.archiveWorkspace === appWorkspace && (view !== "logs" || source.target.containerLogView)
            ? readSpanObservation(reader, minutes, appWorkspace, range, trace) : null,
          endpointChecks(source.target.archiveWorkspace),
        ]);
        return { kind: source.kind, source, requests, containerLogs, appSpans, endpointChecks: checks };
      }
      const [spans, archive] = await Promise.all([
        view === "incidents" || view === "logs" ? null : readSpanObservation(source, minutes, undefined, range, trace),
        view === "traces" || view === "correlation" || view === "logs" ? null : readProjectArchive(source),
      ]);
      return { kind: source.kind, source, spans, archive };
    });
    observations.push(...await Promise.all(batch));
  }
  return observations;
}
