import { timingSafeEqual } from "node:crypto";
import { workspaceId } from "./workspace";
import { getReadApiIdentityToken } from "./read-api-auth";

export type SignalType = "log" | "trace" | "metric" | "k8s_event" | "deployment";

export type TelemetryRecord = {
  id?: string;
  workspace_id: string;
  signal_type: SignalType;
  service_name: string;
  environment: string;
  severity?: string;
  message: string;
  trace_id?: string;
  span_id?: string;
  parent_span_id?: string;
  duration_ms?: number;
  status_code?: number;
  attributes: Record<string, unknown>;
  observed_at: string;
};

declare global {
  // eslint-disable-next-line no-var
  var signaldeckTelemetry: TelemetryRecord[] | undefined;
}

const memoryStore = globalThis.signaldeckTelemetry ?? [];
globalThis.signaldeckTelemetry = memoryStore;

function supabaseConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return url && key ? { url, key } : null;
}

export async function saveTelemetry(records: TelemetryRecord[]) {
  if (records.some(record => workspaceId(record.workspace_id) !== workspaceId())) {
    throw new Error("Telemetry workspace mismatch");
  }
  const normalized = records.map((record) => ({
    workspace_id: workspaceId(), signal_type: record.signal_type, service_name: record.service_name,
    environment: record.environment, severity: record.severity ?? null, message: record.message,
    trace_id: record.trace_id ?? null, span_id: record.span_id ?? null, parent_span_id: record.parent_span_id ?? null,
    duration_ms: record.duration_ms ?? null, status_code: record.status_code ?? null, attributes: record.attributes ?? {}, observed_at: record.observed_at,
  }));
  const config = supabaseConfig();
  if (!config) { memoryStore.unshift(...(normalized as TelemetryRecord[])); memoryStore.splice(5000); return { backend: "memory", accepted: normalized.length }; }
  const response = await fetch(`${config.url}/rest/v1/telemetry_events`, {
    method: "POST",
    headers: { apikey: config.key, Authorization: `Bearer ${config.key}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(normalized), cache: "no-store",
  });
  if (!response.ok) throw new Error(`Supabase insert failed: ${response.status}`);
  return { backend: "supabase", accepted: normalized.length };
}

export async function readTelemetry(limit = 100, signalType?: SignalType, requestedWorkspace?: string, view?: "applications" | "investigation" | "history", traceFilters?: { minutes?: number; service?: string; errorsOnly?: boolean; from?: string; to?: string }) {
  const safeLimit = Math.max(1, Math.min(limit, 500));
  const selectedWorkspace = workspaceId(requestedWorkspace);
  if (selectedWorkspace !== workspaceId()) throw new Error("Telemetry workspace mismatch");
  const readApiUrl = process.env.SIGNALDECK_READ_API_URL;
  if (readApiUrl) {
    const key = process.env.SIGNALDECK_READ_API_KEY;
    if (!key) throw new Error("SIGNALDECK_READ_API_KEY is required when the read API is configured");
    const endpoint = new URL("/v1/telemetry", readApiUrl);
    endpoint.searchParams.set("limit", String(safeLimit));
    if (signalType) endpoint.searchParams.set("type", signalType);
    if (signalType === "trace" && view === "applications") {
      endpoint.searchParams.set("view", view);
      if (traceFilters?.minutes) endpoint.searchParams.set("minutes", String(traceFilters.minutes));
      if (traceFilters?.service) endpoint.searchParams.set("service", traceFilters.service);
      if (traceFilters?.errorsOnly) endpoint.searchParams.set("errors", "1");
      if (traceFilters?.from && traceFilters?.to) { endpoint.searchParams.set("from", traceFilters.from); endpoint.searchParams.set("to", traceFilters.to); }
    }
    if ((signalType === "k8s_event" || signalType === "log") && (view === "investigation" || view === "history")) {
      endpoint.searchParams.set("view", view);
      endpoint.searchParams.set("minutes", String(traceFilters?.minutes ?? 60));
      if (traceFilters?.from && traceFilters?.to) { endpoint.searchParams.set("from", traceFilters.from); endpoint.searchParams.set("to", traceFilters.to); }
    }
    const audience = new URL(readApiUrl).origin;
    const identityToken = await getReadApiIdentityToken(audience);
    if (!identityToken) throw new Error("Unable to obtain Cloud Run identity token");
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${key}`, "X-Serverless-Authorization": identityToken },
      cache: "no-store",
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Telemetry read API returned HTTP ${response.status}`);
    const result = (await response.json()) as { records?: TelemetryRecord[] };
    if (!Array.isArray(result.records) || result.records.some(record => record?.workspace_id !== selectedWorkspace)) {
      throw new Error("Unexpected telemetry read API response");
    }
    return result.records;
  }
  const config = supabaseConfig();
  if (!config) {
    const records = memoryStore.filter((record) => record.workspace_id === selectedWorkspace && (!signalType || record.signal_type === signalType));
    return records.slice(0, safeLimit);
  }
  const signalFilter = signalType ? `&signal_type=eq.${encodeURIComponent(signalType)}` : "";
  const response = await fetch(
    `${config.url}/rest/v1/telemetry_events?select=*&workspace_id=eq.${encodeURIComponent(selectedWorkspace)}&order=observed_at.desc&limit=${safeLimit}${signalFilter}`,
    {
      headers: { apikey: config.key, Authorization: `Bearer ${config.key}` },
      next: { revalidate: 10 },
    },
  );
  if (!response.ok) throw new Error(`Supabase query failed: ${response.status}`);
  return (await response.json()) as TelemetryRecord[];
}

export type TelemetryCoverage = {
  from: string;
  to: string;
  status: "complete" | "partial" | "index_missing";
  index_ready: boolean;
  signals: Array<{
    signal_type: string;
    probe_status: "found" | "not_found" | "timed_out" | "unavailable" | "not_checked";
    match_found: boolean | null;
    oldest_observed_at: string | null;
    newest_observed_at: string | null;
  }>;
};

export async function readTelemetryCoverage(window: { from: string; to: string }): Promise<TelemetryCoverage | null> {
  const base = process.env.SIGNALDECK_READ_API_URL;
  const key = process.env.SIGNALDECK_READ_API_KEY;
  if (!base || !key) return null;
  const endpoint = new URL("/v1/coverage", base);
  endpoint.searchParams.set("from", window.from);
  endpoint.searchParams.set("to", window.to);
  try {
    const audience = new URL(base).origin;
    const token = await getReadApiIdentityToken(audience);
    if (!token) return null;
    const response = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${key}`, "X-Serverless-Authorization": token },
      cache: "no-store",
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      console.error("SignalDeck historical coverage unavailable", response.status);
      return null;
    }
    const result = await response.json() as TelemetryCoverage;
    return Array.isArray(result.signals) ? result : null;
  } catch (error) {
    console.error("SignalDeck historical coverage request failed", error instanceof Error ? error.name : "unknown");
    return null;
  }
}

function verifyBearer(request: Request, expected?: string) {
  if (!expected) return false;
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const key = Buffer.from(`Bearer ${expected}`);
  return actual.length === key.length && timingSafeEqual(actual, key);
}

export function verifyTelemetryReadKey(request: Request) {
  const key = process.env.SIGNALDECK_TELEMETRY_READ_KEY;
  return key !== process.env.SIGNALDECK_INGESTION_KEY && verifyBearer(request, key);
}

export function verifyIngestionKey(request: Request) {
  return verifyBearer(request, process.env.SIGNALDECK_INGESTION_KEY);
}

export function valueOf(attributeList: Array<{ key?: string; value?: Record<string, unknown> }> | undefined, key: string) {
  const item = attributeList?.find((attribute) => attribute.key === key);
  if (!item?.value) return undefined;
  const value = item.value;
  return value.stringValue ?? value.intValue ?? value.doubleValue ?? value.boolValue;
}

export function nanosToIso(value: string | number | undefined) {
  if (!value) return new Date().toISOString();
  const nanos = Number(value);
  return Number.isFinite(nanos) ? new Date(nanos / 1_000_000).toISOString() : new Date().toISOString();
}
