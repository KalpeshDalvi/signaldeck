import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageHeader } from "@/components/AppShell";
import { ApplicationFlowMap } from "@/components/ApplicationFlowMap";
import { CloudRunRequestActivity } from "@/components/CloudRunRequestActivity";
import { ProjectPicker } from "@/components/ProjectPicker";
import { ProjectLiveRefresh } from "@/components/ProjectLiveRefresh";
import { IncidentRows } from "@/components/ProjectHistory";
import { CountMix, RankedBars, TimeVolume } from "@/components/TelemetryVisuals";
import { TraceWaterfall } from "@/components/TraceWaterfall";
import { buildApplicationFlow } from "@/lib/application-flow";
import { formatDuration, percentile } from "@/lib/analytics";
import { cloudRunMonitorHref, correlateCloudRunLogs, type CloudRunRequest } from "@/lib/cloud-run-monitor";
import { groupAlertProjects, selectAlertProjects, type AlertSource } from "@/lib/project-alerts";
import { projectArchiveScopes } from "@/lib/project-history";
import { projectTraceRanges, readProjectObservations, type ProjectObservation, type ProjectView } from "@/lib/project-observability";
import { formatCentralDateTime } from "@/lib/time";
import { buildTraceSummaries, type TraceSummary } from "@/lib/trace-analysis";
import { historicalInvestigationWindow } from "@/lib/investigation-evidence";
import "@/app/project-observability.css";

type LabObservation = Extract<ProjectObservation, { kind: "archive" }>;
type RequestObservation = Extract<ProjectObservation, { kind: "cloud-run" }>;
export type ProjectViewParams = { project?: string | string[]; minutes?: string; trace?: string; service?: string; at?: string };

const views = {
  overview: { path: "/", title: "Overview", description: "Request health and application traces across connected projects." },
  incidents: { path: "/incidents", title: "Incidents", description: "Track saved incidents, their RCA, and recent signals across connected projects." },
  correlation: { path: "/correlation", title: "Correlation", description: "Follow observed dependencies and compare failures by deployed revision." },
  traces: { path: "/traces", title: "Traces", description: "Explore ingested spans and sampled Cloud Run requests for the selected projects." },
  logs: { path: "/logs", title: "Logs", description: "Read current request records from the connected Cloud Logging views." },
} as const;

function viewHref(view: ProjectView | "alerts" | "history" | "investigations" | "vm-failover", selectedIds: string[], options?: {
  minutes?: number; trace?: string; at?: string; service?: string;
}) {
  const query = new URLSearchParams();
  for (const id of selectedIds) query.append("project", id);
  if (options?.minutes) query.set("minutes", String(options.minutes));
  if (options?.trace) query.set("trace", options.trace);
  if (options?.at) query.set("at", options.at);
  if (options?.service) query.set("service", options.service);
  const path = view === "alerts" ? "/alerts" : view === "history" ? "/incidents/history" :
    view === "investigations" ? "/investigations" : view === "vm-failover" ? "/correlation/vm-failover" : views[view].path;
  return query.size ? path + "?" + query.toString() : path;
}

export function ProjectObservability({ sources, view, params }: {
  sources: AlertSource[]; view: ProjectView; params: ProjectViewParams;
}) {
  const projects = groupAlertProjects(sources);
  const selection = selectAlertProjects(projects, params.project);
  if (!selection) notFound();
  const { path, title, description } = views[view];
  const minutes = projectTraceRanges.find(([value]) => String(value) === params.minutes)?.[0] ?? (view === "logs" ? 60 : 1440);
  const hasRange = view === "traces" || view === "correlation" || view === "logs";
  const at = hasRange ? params.at : undefined;
  const range = typeof at === "string" ? historicalInvestigationWindow(at) : null;
  const service = hasRange ? params.service : undefined;
  const trace = typeof params.trace === "string" && /^(?!0{32}$)[a-f0-9]{32}$/i.test(params.trace) ? params.trace.toLowerCase() : undefined;
  const selectedSources = selection.projects.flatMap(project => project.sources);
  const displayedSources = service ? selectedSources.filter(source => source.kind === "cloud-run" && source.target.service === service) : selectedSources;
  if ((at !== undefined && !range) || (service && !displayedSources.length)) notFound();
  const queryContext = { at, service };
  const overview = view === "overview";
  const scopes = overview || view === "incidents" ? projectArchiveScopes(selection.projects) : [];

  return <>
    <PageHeader eyebrow="PROJECT MONITORING" title={title} description={description}>
      <ProjectPicker key={selection.selectedIds.join(",")} action={path}
        minutes={hasRange ? minutes : undefined}
        at={at}
        options={projects.map(({ id, label, description, searchText }) => ({ id, label, description, searchText }))}
        selectedIds={selection.selectedIds} />
    </PageHeader>
    {view === "overview" && <div className="project-observability-links">
      <Link className="button" href={viewHref("alerts", selection.selectedIds)} prefetch={false}>View project alerts</Link>
    </div>}
    {(view === "incidents" || view === "correlation") && <div className="project-observability-links">
      {view === "incidents" && <Link className="button" href={viewHref("history", selection.selectedIds)}
        prefetch={false}>Incident history</Link>}
      <Link className="button" href={viewHref("investigations", selection.selectedIds)} prefetch={false}>Saved RCAs</Link>
      {view === "correlation" && <Link className="button"
        href={viewHref("vm-failover", selection.selectedIds)}>
        Review VM failover evidence
      </Link>}
    </div>}
    {(view === "logs" || view === "traces" || view === "incidents") && <ProjectLiveRefresh requestSignals={view === "incidents"} />}
    {scopes.length > 0 && <div className={`project-observations project-incident-panels${overview ? " project-overview-queue" : ""}`}>
      <p className="muted">Incidents refresh every 15 seconds while open.</p>
      {scopes.map(scope => <section key={scope.workspace} className="project-observation" aria-labelledby={`primary-incidents-${scope.workspace}`}>
        <div className="panel-title">
          <h2 id={`primary-incidents-${scope.workspace}`}>{overview ? "Latest incidents" : "Saved incidents"} · {scope.label}</h2>
          {overview && <Link href={viewHref("incidents", selection.selectedIds)} prefetch={false}>View incidents</Link>}
        </div>
        <Suspense fallback={<p role="status">Loading saved incidents…</p>}><IncidentRows scope={scope} live compact={overview} /></Suspense>
      </section>)}
    </div>}
    {range ? <nav className="trace-timebar" aria-label="Incident time range">
      <span>Incident window{service ? ` · ${service}` : ""}</span>
      <span>{formatCentralDateTime(range.from)} – {formatCentralDateTime(range.to)}</span>
      <Link href={viewHref(view, selection.selectedIds, { service })} prefetch={false}>Return to live</Link>
    </nav> : hasRange && <nav className="trace-timebar" aria-label="Telemetry time range">
      <span>Time range</span>
      {projectTraceRanges.map(([range, label]) => (
        <Link key={range} href={viewHref(view, selection.selectedIds, { minutes: range, service, trace: view === "traces" ? trace : undefined })} prefetch={false}
          aria-current={range === minutes ? "page" : undefined} className={range === minutes ? "active" : undefined}>{label}</Link>
      ))}
    </nav>}
    <Suspense key={`${selection.selectedIds.join(",")}:${minutes}:${trace ?? ""}:${at ?? ""}:${service ?? ""}`} fallback={<p role="status">Loading project data…</p>}>
      <ObservationList view={view} sources={displayedSources} range={range ?? undefined} queryContext={queryContext}
        selectedIds={selection.selectedIds} minutes={minutes} trace={trace} />
    </Suspense>
  </>;
}

async function ObservationList({ view, sources, selectedIds, minutes, trace, range, queryContext }: {
  view: ProjectView; sources: AlertSource[]; selectedIds: string[]; minutes: number; trace?: string;
  range?: { from: string; to: string }; queryContext: { at?: string; service?: string };
}) {
  const observations = await readProjectObservations(sources, view, minutes, range, view === "traces" ? trace : undefined);
  return <div className="project-observations">
    {observations.map(observation => {
      const source = observation.source;
      function sourceHref() {
        if (source.kind === "cloud-run") return cloudRunMonitorHref(source.target.id);
        const url = new URL(views[view].path, source.dashboard);
        if (view === "traces" || view === "correlation") url.searchParams.set("minutes", String(minutes));
        if (view === "traces" && trace && /^[0-9a-f]{32}$/i.test(trace)) url.searchParams.set("trace", trace);
        return url.href;
      }
      return <section key={source.id} className="project-observation" aria-labelledby={`project-source-${source.id}`}>
        <div className="panel-title project-observation-title">
          <div>
            <h2 id={`project-source-${source.id}`}>{source.label}</h2>
            <p>{source.kind === "archive" ? "Lab · OpenTelemetry" : `${source.target.project} · ${source.target.service}`}</p>
          </div>
          <Link href={sourceHref()} prefetch={false}>
            {source.kind === "archive" ? `Open Lab ${views[view].title.toLowerCase()}` : "Open request details"}
          </Link>
        </div>
        {view === "correlation" && (observation.kind === "archive"
          ? <ApplicationFlowMap key={`flow-${source.id}-${minutes}`}
              flow={buildApplicationFlow(observation.spans?.status === "available" ? observation.spans.records : [],
                { workspace: observation.source.workspace })}
              tracesHref={viewHref("traces", [source.id], { minutes })} />
          : <ApplicationFlowMap key={`flow-${source.id}-${minutes}`}
              flow={buildApplicationFlow(observation.appSpans?.status === "available" ? observation.appSpans.records : [], {
                workspace: observation.source.target.archiveWorkspace ?? "",
                cloudRun: { service: observation.source.target.service,
                  requests: observation.requests.status === "available" ? observation.requests.requests : [] },
              })}
              tracesHref={viewHref("traces", [`gcp-${observation.source.target.project}`], { minutes, service: observation.source.target.service })}
              requestsHref={viewHref("logs", [`gcp-${observation.source.target.project}`], { minutes, service: observation.source.target.service, at: queryContext.at })} />)}
        {observation.kind === "archive"
          ? <LabObservationPanel observation={observation} view={view} minutes={minutes} selectedIds={selectedIds} trace={trace} at={queryContext.at} />
          : <>
            {view === "overview" && <CloudRunCoverage observation={observation} />}
            {view === "traces" && observation.appSpans && (
              observation.appSpans.status === "available"
                ? <TracePanel traces={buildTraceSummaries(observation.appSpans.records.filter(row => row.service_name === observation.source.target.service))}
                    pinnedTrace={buildTraceSummaries((observation.appSpans.selectedRecords ?? [])
                      .filter(row => row.service_name === observation.source.target.service))[0]}
                    minutes={minutes} selectedIds={selectedIds} traceId={trace} label={source.label} context={queryContext} />
                : <p role="status">The application span feed is unavailable for this project.</p>
            )}
            <CloudRunObservationPanel observation={observation} view={view} />
          </>}
      </section>;
    })}
  </div>;
}

function CloudRunCoverage({ observation }: { observation: RequestObservation }) {
  const { requests, appSpans, endpointChecks, source } = observation;
  const requestAt = requests.status === "available" ? requests.requests[0]?.timestamp : undefined;
  const spanAt = appSpans?.status === "available" ? appSpans.records.reduce<string | undefined>((latest, span) =>
    !latest || Date.parse(span.observed_at) > Date.parse(latest) ? span.observed_at : latest, undefined) : undefined;
  const monitors = endpointChecks?.status === "ok" ? endpointChecks.data.endpoints.filter(endpoint =>
    endpoint.service_name === source.target.service) : [];
  const lastProbe = monitors.reduce<string | null>((latest, endpoint) => endpoint.last_probe_at &&
    (!latest || Date.parse(endpoint.last_probe_at) > Date.parse(latest)) ? endpoint.last_probe_at : latest, null);
  const delayed = lastProbe !== null && Date.now() - Date.parse(lastProbe) > 150_000;
  const coverage = [
    { label: "Cloud Run request logs", time: requestAt, status: requests.status === "available"
      ? requestAt ? requests.more ? "Latest sample" : "Records available" : requests.more ? "Incomplete response" : "No recent records"
      : "Unavailable" },
    { label: "Application traces", time: spanAt, status: appSpans?.status === "available"
      ? spanAt ? "Sampled traces" : "No recent spans"
      : appSpans?.status === "unavailable" ? "Unavailable" : "Disconnected" },
    { label: "Public endpoint checks", time: lastProbe, status: endpointChecks && endpointChecks.status !== "ok"
      ? "Unavailable" : delayed ? "Delayed" : lastProbe ? "Receiving" : monitors.length ? "Awaiting check" : "Disconnected" },
  ];
  return <section className="project-coverage" aria-labelledby={`coverage-${source.id}`}>
    <h3 id={`coverage-${source.id}`}>Telemetry coverage</h3>
    <ul>{coverage.map(({ label, time, status }) => <li key={label}>
      <strong>{label}</strong><span className="project-coverage-state" data-state={status}>{status}</span>
      {time && <time dateTime={time}>{formatCentralDateTime(time)}</time>}
    </li>)}</ul>
  </section>;
}

function LabObservationPanel({ observation, view, minutes, selectedIds, trace: traceId, at }: {
  observation: LabObservation; view: ProjectView; minutes: number; selectedIds: string[]; trace?: string; at?: string;
}) {
  const { source, archive, spans } = observation;
  if (view === "logs") return <p>Open the connected Lab workspace to read its ingested OpenTelemetry application logs.</p>;
  if (view === "incidents") {
    if (!archive?.available) return <p role="status">The Lab investigation archive is unavailable.</p>;
    return <>
      <CountMix inline title="Saved investigations" description="Lab investigations in the latest archive sample." entries={[
        { label: "Saved investigations", count: archive.alerts.length, tone: "info" },
      ]} />
      {archive.alerts.length ? <ul className="list project-observation-list">{archive.alerts.map(alert => (
        <li className="alert-card" key={alert.id}>
          <div><strong>{alert.service}</strong><p>{alert.detail} · {formatCentralDateTime(alert.at)}</p></div>
          <Link href={alert.href} prefetch={false}>Review saved evidence</Link>
        </li>
      ))}</ul> : <p className="muted">No saved Lab investigations in this sample.</p>}
      <Link className="text-link" href={new URL("/incidents/history", source.dashboard).href} prefetch={false}>Open Lab incident history</Link>
    </>;
  }

  if (spans?.status !== "available") {
    return <p role="status">{spans?.status === "not_configured" ? "Lab span access has not been configured for this dashboard." : "The Lab span feed is unavailable."}
      {archive?.available && ` ${archive.alerts.length} saved investigations are still available.`}</p>;
  }
  const traces = buildTraceSummaries(spans.records);
  const failures = traces.filter(trace => trace.errorCount > 0);
  if (view === "overview") {
    const serviceCount = new Set(spans.records.map(record => record.service_name)).size;
    return <>
      <div className="project-observation-metrics">
        <div><span>Services in trace sample</span><strong>{serviceCount}</strong></div>
        <div><span>Sampled traces</span><strong>{traces.length}</strong></div>
        <div><span>Traces with errors</span><strong>{failures.length}</strong></div>
        <div><span>Saved investigations</span><strong>{archive?.available ? archive.alerts.length : "Unavailable"}</strong></div>
      </div>
      <TimeVolume id="lab-trace-activity" title="Lab trace activity" unit="traces" bucketMinutes={Math.ceil(minutes / 12)}
        points={traces.map(trace => ({ at: trace.startedAt, failed: trace.errorCount > 0 }))}
        failedLabel="Traces with errors" neutralLabel="Other traces"
        link={{ href: viewHref("traces", ["lab"], { minutes }), label: "View traces" }} />
    </>;
  }

  if (view === "correlation") {
    return <div className="project-failed-paths">
      <h3>Observed failed paths</h3>
      {failures.length ? <>
        <p className="muted">Arrows show recorded parent and child spans. Open Lab correlation to review supporting evidence and RCA.</p>
        <ul className="list project-observation-list">
          {failures.slice(0, 8).map(trace => <FailedPath key={trace.traceId} trace={trace} minutes={minutes} selectedIds={selectedIds} />)}
        </ul>
      </> : <p className="muted">No failed Lab traces in this sample.</p>}
    </div>;
  }

  return <TracePanel traces={traces} pinnedTrace={buildTraceSummaries(spans.selectedRecords ?? [])[0]}
    minutes={minutes} selectedIds={selectedIds} traceId={traceId} label="Lab" context={{ at }} />;
}

function TracePanel({ traces, pinnedTrace, minutes, selectedIds, traceId, label, context }: {
  traces: TraceSummary[]; pinnedTrace?: TraceSummary; minutes: number; selectedIds: string[]; traceId?: string; label: string;
  context: { at?: string; service?: string };
}) {
  const failures = traces.filter(trace => trace.errorCount > 0);
  const recent = [...traces].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const rows = pinnedTrace ? [pinnedTrace, ...recent] : recent;
  const selected = traceId ? rows.find(trace => trace.traceId === traceId) : rows[0];
  const unavailable = <p role="status" className="muted">The selected trace is unavailable for {label} in this time range.</p>;
  if (!rows.length) return traceId ? unavailable : <p className="muted">No {label} traces in this time window.</p>;
  return <>
    <CountMix inline title={`${label} trace outcomes`}
      description={context.at && traceId ? "Selected trace in the incident window." : "Up to 50 of the most recent traces in this time range."} entries={[
      { label: "With errors", count: failures.length, tone: "danger" },
      { label: "Other traces", count: traces.length - failures.length, tone: "neutral" },
    ]} />
    <div className="trace-layout project-trace-layout">
      <div className="trace-list" aria-label={`Recent ${label} traces`}>
        {rows.map(trace => <Link key={trace.traceId} href={viewHref("traces", selectedIds, { ...context, minutes, trace: trace.traceId })}
          className={`trace-link ${trace.traceId === selected?.traceId ? "selected" : ""}`}
          aria-current={trace.traceId === selected?.traceId ? "page" : undefined} prefetch={false}>
          <div>
            <strong>{trace.root?.service_name ?? `${label} trace`}</strong>
            <p>{trace.root?.message ?? "Distributed trace"}</p>
            <p><time dateTime={trace.startedAt}>{formatCentralDateTime(trace.startedAt)}</time></p>
            <small>{trace.spans.length} spans · {trace.errorCount} errors · {trace.traceId.slice(0, 10)}</small>
          </div>
          <strong>{formatDuration(trace.durationMs)}</strong>
        </Link>)}
      </div>
      {selected ? <TraceWaterfall trace={selected} /> : unavailable}
    </div>
  </>;
}

function FailedPath({ trace, minutes, selectedIds }: { trace: TraceSummary; minutes: number; selectedIds: string[] }) {
  const byId = new Map(trace.spans.map(span => [span.span_id, span]));
  const edges = new Map<string, { parent: string; child: string }>();
  for (const span of trace.spans) {
    const parent = span.parent_span_id ? byId.get(span.parent_span_id) : undefined;
    if (!parent || parent.service_name === span.service_name) continue;
    edges.set(JSON.stringify([parent.service_name, span.service_name]), { parent: parent.service_name, child: span.service_name });
  }
  return <li className="alert-card">
    <div>
      {[...edges].slice(0, 4).map(([id, edge]) => <div className="project-path" key={id}>
        <span>{edge.parent}</span><span aria-hidden="true">→</span><span>{edge.child}</span>
      </div>)}
      {edges.size === 0 && <strong>{trace.root?.service_name ?? "Lab trace"}</strong>}
      <p>{trace.errorCount} failed {trace.errorCount === 1 ? "span" : "spans"} · {formatCentralDateTime(trace.startedAt)}</p>
    </div>
    <Link href={viewHref("traces", selectedIds, { minutes, trace: trace.traceId })} prefetch={false}>Open trace</Link>
  </li>;
}

function CloudRunObservationPanel({ observation, view }: { observation: RequestObservation; view: ProjectView }) {
  const { source, requests, containerLogs } = observation;
  if (view === "logs") return <>
    <h3>Request logs</h3>
    {requests.status !== "available" ? <p role="status">Cloud Run request logs are unavailable.</p>
      : requests.requests.length ? <CloudRunRequestList rows={requests.requests} />
        : <p>No Cloud Run request records in this time range.</p>}
    <h3>Container logs</h3>
    {containerLogs?.status === "available" ? <>
      {containerLogs.logs.length ? <ul className="list project-observation-list">
        {correlateCloudRunLogs(source.target, containerLogs.logs.slice(0, 30),
          requests.status === "available" ? requests.requests : [],
          observation.appSpans?.status === "available" ? observation.appSpans.records : [],
        ).map(({ log, request, span }) => <li key={log.id} className="alert-card">
          <span className={`pill ${["ERROR", "CRITICAL", "ALERT", "EMERGENCY"].includes(log.severity) ? "critical" : "info"}`}>{log.severity}</span>
          <div><strong>{log.stream}</strong>
            <p>{log.revision} · <time dateTime={log.timestamp}>{formatCentralDateTime(log.timestamp)}</time></p>
            {request && <p>Matched {request.method ? request.method + " " : ""}request · HTTP {request.status}
              {" · "}<time dateTime={request.timestamp}>{formatCentralDateTime(request.timestamp)}</time></p>}
            {span ? <p>Matched span <code>{span.span_id}</code> · Log source <code>{log.sourceId}</code></p>
              : log.traceId && <p>Trace recorded. A matching span is unavailable in this sample.</p>}
          </div>
          {span && <Link href={viewHref("traces", [`gcp-${source.target.project}`], {
            service: source.target.service, trace: span.trace_id, at: new Date(log.timestamp).toISOString(),
          })} prefetch={false}>Open matched trace</Link>}
        </li>)}
      </ul> : <p>No container log records in this time range.</p>}
      <a href={`https://console.cloud.google.com/run/detail/${source.target.region}/${source.target.service}/logs?project=${encodeURIComponent(source.target.project)}`}>Open original logs in Google Cloud</a>
    </> : <p role="status">{containerLogs?.status === "not_configured"
      ? "This service needs an approved container log view." : "Container log records are unavailable."}</p>}
  </>;
  if (requests.status !== "available") return <p role="status">Cloud Run request data is unavailable for this service.</p>;
  const rows = requests.requests;
  const failures = rows.filter(request => request.status >= 500);
  const errorLink = cloudRunMonitorHref(source.target.id) + "&errors=1";

  if (view === "correlation" || view === "incidents") {
    const revisions = new Map<string, number>();
    for (const failure of failures) revisions.set(failure.revision, (revisions.get(failure.revision) ?? 0) + 1);
    return <>
      <div className="project-observation-metrics">
        <div><span>HTTP 5xx in sample</span><strong>{failures.length}</strong></div>
        <div><span>Revisions with errors</span><strong>{revisions.size}</strong></div>
      </div>
      {failures.length ? <RankedBars title="Server errors by revision"
        description="HTTP 5xx in the returned Cloud Run request sample."
        entries={[...revisions.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
          .map(([label, count]) => ({ label, count, tone: "danger", href: errorLink }))} />
        : <p className="muted">No HTTP 5xx request logs in this sample.</p>}
      {view === "incidents" && <p className="muted">Saved incidents require a connected incident source.</p>}
    </>;
  }

  const durations = rows.flatMap(row => row.durationMs === null ? [] : [row.durationMs]);
  const sampled = view === "traces" ? rows.filter(row => row.sampledTraceId) : [];
  return <>
    {view === "traces" && <>
      <h3>Cloud Run trace references</h3>
      <p className="muted">This connection supplies request logs.{!observation.appSpans && " Connect application spans to see a distributed trace waterfall."}</p>
      <a href={`https://console.cloud.google.com/traces/list?project=${encodeURIComponent(source.target.project)}`}>Open Trace Explorer</a>
      {sampled.length ? <CloudRunRequestList rows={sampled} />
        : <p>No sampled trace references in the returned request logs for this time range.</p>}
    </>}
    <div className="project-observation-metrics">
      <div><span>Requests in sample</span><strong>{rows.length}</strong></div>
      <div><span>HTTP 5xx in sample</span><strong>{failures.length}</strong></div>
      <div><span>P95 latency in sample</span><strong>{durations.length ? formatDuration(percentile(durations, 95)) : "—"}</strong></div>
    </div>
    <CloudRunRequestActivity id={`${source.id}-activity`} title="Cloud Run request activity" sample={requests}
      failedLabel="HTTP 5xx"
      link={{ href: cloudRunMonitorHref(source.target.id), label: "View requests" }} />
  </>;
}


function CloudRunRequestList({ rows }: { rows: CloudRunRequest[] }) {
  return <ul className="list project-observation-list">{rows.slice(0, 30).map(row => (
    <li className="alert-card" key={row.id}>
      <span className={`pill ${row.status >= 500 ? "critical" : row.status >= 400 ? "warning" : "info"}`}>HTTP {row.status}</span>
      <div>
        <strong>{row.method ? `${row.method} request` : "Request"}</strong>
        <p>{row.revision} · <time dateTime={row.timestamp}>{formatCentralDateTime(row.timestamp)}</time>
          {row.durationMs !== null && ` · ${formatDuration(row.durationMs)}`}</p>
        {row.sampledTraceId && <small><code>{row.sampledTraceId}</code></small>}
      </div>
    </li>
  ))}</ul>;
}
