import type { CloudRunRequest } from "./cloud-run-monitor";
import type { TelemetryRecord } from "./telemetry";

export type FlowNode = { id: string; label: string; kind: "Requests" | "Service" | "Revision" | "Dependency"; environment?: string };
export type FlowEdge = {
  source: string; destination: string; kind: "Request logs" | "Application traces";
  observations: number; errors: number; sample?: { traceId: string; at: string };
};
export type ApplicationFlow = { nodes: FlowNode[]; edges: FlowEdge[]; limited: boolean };

const traceId = /^(?!0{32}$)[a-f\d]{32}$/i;
const spanId = /^(?!0{16}$)[a-f\d]{16}$/i;
const label = /^[a-z\d_.:-]{1,128}$/i;
const spanKey = (span: TelemetryRecord, id: string) => JSON.stringify([span.environment, span.trace_id, id]);
const serviceKey = (name: string, environment: string) => JSON.stringify(["service", name, environment]);

export function buildApplicationFlow(spans: TelemetryRecord[], scope: {
  workspace: string; cloudRun?: { service: string; requests: CloudRunRequest[] };
}): ApplicationFlow {
  const nodes = new Map<string, FlowNode>();
  const edges = new Map<string, FlowEdge>();
  function observe(source: string, destination: string, kind: FlowEdge["kind"], failed: boolean,
    sample?: NonNullable<FlowEdge["sample"]>) {
    const key = JSON.stringify([source, destination, kind]);
    const edge = edges.get(key) ?? { source, destination, kind, observations: 0, errors: 0 };
    if (sample && (!edge.sample || (failed && !edge.errors) ||
        (failed === Boolean(edge.errors) && sample.at > edge.sample.at))) edge.sample = sample;
    edge.observations++;
    if (failed) edge.errors++;
    edges.set(key, edge);
  }

  const indexed = new Map<string, TelemetryRecord | null>();
  for (const span of spans) {
    if (span.signal_type !== "trace" || span.workspace_id !== scope.workspace ||
        !label.test(span.service_name) || !label.test(span.environment) || span.service_name === "unknown" ||
        !traceId.test(span.trace_id ?? "") || !spanId.test(span.span_id ?? "") ||
        !Number.isFinite(Date.parse(span.observed_at))) continue;
    const key = spanKey(span, span.span_id!);
    const existing = indexed.get(key);
    if (existing === undefined) indexed.set(key, span);
    else if (existing && (span.service_name !== existing.service_name || span.parent_span_id !== existing.parent_span_id)) indexed.set(key, null);
  }

  const linkedClients = new Set<string>();
  const app = scope.cloudRun?.service;
  const appTraces = new Set([...indexed.values()].flatMap(span => span && span.service_name === app
    ? [JSON.stringify([span.environment, span.trace_id])] : []));
  const belongsToApplication = (span: TelemetryRecord) => !app || appTraces.has(JSON.stringify([span.environment, span.trace_id]));
  const service = (name: string, environment: string) => {
    // The scoped Cloud Run feed identifies the configured app even when the span lacks a revision.
    const id = serviceKey(name, app === name ? "" : environment);
    nodes.set(id, { id, label: name, kind: "Service", ...(app === name ? {} : { environment }) });
    return id;
  };
  for (const span of indexed.values()) {
    if (!span || !belongsToApplication(span)) continue;
    const downstream = service(span.service_name, span.environment);
    const parent = span.parent_span_id && indexed.get(spanKey(span, span.parent_span_id));
    if (!parent || parent.service_name === span.service_name) continue;
    const upstream = service(parent.service_name, parent.environment);
    observe(upstream, downstream, "Application traces", (span.status_code ?? 0) >= 500 || span.severity === "ERROR",
      { traceId: span.trace_id!, at: new Date(span.observed_at).toISOString() });
    linkedClients.add(spanKey(parent, parent.span_id!));
  }
  for (const [key, span] of indexed) {
    if (!span || !belongsToApplication(span) || String(span.attributes["otel.span.kind"]) !== "3" || linkedClients.has(key)) continue;
    const upstream = service(span.service_name, span.environment);
    const destination = JSON.stringify(["unidentified", upstream]);
    nodes.set(destination, { id: destination, label: "Unidentified dependency", kind: "Dependency" });
    observe(upstream, destination, "Application traces", (span.status_code ?? 0) >= 500 || span.severity === "ERROR",
      { traceId: span.trace_id!, at: new Date(span.observed_at).toISOString() });
  }

  if (scope.cloudRun) {
    const upstream = "cloud-run-requests";
    const workload = service(scope.cloudRun.service, "");
    for (const request of scope.cloudRun.requests) {
      const revision = JSON.stringify(["revision", request.revision]);
      nodes.set(upstream, { id: upstream, label: "Cloud Run requests", kind: "Requests" });
      nodes.set(revision, { id: revision, label: request.revision, kind: "Revision" });
      observe(upstream, workload, "Request logs", request.status >= 500);
      observe(workload, revision, "Request logs", request.status >= 500);
    }
  }

  const ranked = [...edges.values()].sort((a, b) => b.errors - a.errors || b.observations - a.observations);
  const visibleEdges = ranked.slice(0, 10);
  const connected = new Set(visibleEdges.flatMap(edge => [edge.source, edge.destination]));
  const visibleNodes = [...nodes.values()].filter(node => connected.has(node.id));
  for (const node of nodes.values()) {
    if (visibleNodes.length >= 10) break;
    if (node.kind === "Service" && !connected.has(node.id)) visibleNodes.push(node);
  }
  return { nodes: visibleNodes, edges: visibleEdges, limited: visibleNodes.length < nodes.size || visibleEdges.length < edges.size };
}
