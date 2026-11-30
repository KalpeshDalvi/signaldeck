import Link from "next/link";
import { PageHeader } from "@/components/AppShell";
import { TimeVolume } from "@/components/TelemetryVisuals";
import { formatDuration, formatRate, summarizeOverview } from "@/lib/analytics";
import { ProjectObservability, type ProjectViewParams } from "@/components/ProjectObservability";
import { alertSources } from "@/lib/project-alerts";
import { readTelemetry, type TelemetryRecord } from "@/lib/telemetry";
import { formatCentralTime } from "@/lib/time";
import "./overview.css";

export const dynamic = "force-dynamic";

const signalTypes = [
  ["trace", "Trace spans"],
  ["log", "Application logs"],
  ["metric", "Metrics"],
  ["k8s_event", "Kubernetes events"],
  ["deployment", "Deployments"],
] as const;

function isError(record: TelemetryRecord) {
  return (record.status_code ?? 0) >= 500 || record.severity?.toUpperCase() === "ERROR";
}

export default async function Home({ searchParams }: { searchParams: Promise<ProjectViewParams> }) {
  const sources = alertSources();
  if (sources.length) return <ProjectObservability view="overview" sources={sources} params={await searchParams} />;
  const records = await readTelemetry(500);
  const summary = summarizeOverview(records);
  const traces = records.filter(record => record.signal_type === "trace");
  const recentSignals = records
    .filter(record => isError(record) || record.signal_type === "k8s_event")
    .slice(0, 4);
  const newest = records.reduce((latest, record) => {
    const time = Date.parse(record.observed_at);
    return Number.isFinite(time) && time > latest ? time : latest;
  }, 0);
  const sourceCounts = signalTypes.map(([type, label]) => ({
    type, label, count: records.filter(record => record.signal_type === type).length,
  }));

  return <div className="overview">
    <PageHeader eyebrow="WORKSPACE" title="Overview" description="See what’s running, what’s failing, and where to investigate.">
      {newest > 0 && <span className="overview-recency">Latest signal <time dateTime={new Date(newest).toISOString()}>{formatCentralTime(newest)}</time></span>}
      <Link className="button primary" href="/connect"><span aria-hidden="true">＋</span> Add environment</Link>
    </PageHeader>

    <section className="overview-metrics" aria-label="Telemetry summary">
      <article><span>Services observed</span><strong>{summary.serviceCount}</strong><small>{summary.healthyCount} healthy in sample</small></article>
      <article><span>Span rate</span><strong>{traces.length ? formatRate(summary.requestRate) : "—"}</strong><small>per minute in sample</small></article>
      <article><span>Span error rate</span><strong className={summary.errorRate >= 2 ? "bad-text" : undefined}>{traces.length ? `${summary.errorRate.toFixed(1)}%` : "—"}</strong><small>{traces.length ? "From returned spans" : "Awaiting trace data"}</small></article>
      <article><span>P95 span latency</span><strong>{summary.p95 ? formatDuration(summary.p95) : "—"}</strong><small>{summary.p95 ? "95th percentile" : "Awaiting duration data"}</small></article>
      <article><span>Services to review</span><strong className={summary.criticalAlerts ? "bad-text" : undefined}>{summary.activeAlerts}</strong><small>{summary.criticalAlerts} critical in sample</small></article>
    </section>

    {!records.length && (
      <section className="panel overview-empty" aria-labelledby="overview-empty-title">
        <div>
          <h2 id="overview-empty-title">Waiting for telemetry</h2>
          <p>Connect an OpenTelemetry collector to see service health and incident signals.</p>
        </div>
        <Link className="button" href="/connect">View connection setup</Link>
      </section>
    )}

    <div className="overview-grid">
      <TimeVolume id="trace-activity-title" title="Trace activity" unit="spans" failedLabel="Failed spans" neutralLabel="Other spans"
        points={traces.map(trace => ({ at: trace.observed_at, failed: isError(trace) }))}
        link={{ href: "/traces", label: "View traces" }} />

      <article className="panel" aria-labelledby="recent-signals-title">
        <div className="panel-title">
          <div><h2 id="recent-signals-title">Recent signals</h2><p>Errors and Kubernetes events</p></div>
          <Link className="overview-panel-link" href="/incidents">Incidents <span aria-hidden="true">↗</span></Link>
        </div>
        {recentSignals.length ? <ul className="overview-events">
          {recentSignals.map((event, index) => (
            <li key={event.id ?? `${event.observed_at}-${index}`}>
              <span className={`overview-event-mark ${isError(event) ? "overview-event-error" : ""}`} aria-hidden="true">{isError(event) ? "!" : "◇"}</span>
              <div>
                <strong>{event.message}</strong>
                <small>{event.service_name} · {event.environment}</small>
              </div>
              <time dateTime={event.observed_at}>{formatCentralTime(event.observed_at)}</time>
            </li>
          ))}
        </ul> : <p className="overview-no-data">No error or Kubernetes signals in the current sample.</p>}
      </article>

      <article className="panel" aria-labelledby="service-health-title">
        <div className="panel-title">
          <div><h2 id="service-health-title">Service health</h2><p>Ranked by error rate and latency</p></div>
          <Link className="overview-panel-link" href="/services">All services <span aria-hidden="true">↗</span></Link>
        </div>
        {summary.services.length ? (
          <div className="overview-table-wrap">
            <table className="overview-table">
              <thead><tr><th scope="col">Service</th><th scope="col">Status</th><th scope="col">Spans/min</th><th scope="col">Errors</th><th scope="col">P95</th></tr></thead>
              <tbody>{summary.services.slice(0, 5).map(service => (
                <tr key={`${service.environment}-${service.name}`}>
                  <th scope="row">
                    <Link href={`/services/${encodeURIComponent(service.name)}?environment=${encodeURIComponent(service.environment)}`}>{service.name}</Link>
                    <small>{service.environment}</small>
                  </th>
                  <td><span className={`pill ${service.status.toLowerCase()}`}>{service.status}</span></td>
                  <td>{formatRate(service.requestRate)}</td>
                  <td>{service.errorRate.toFixed(1)}%</td>
                  <td>{service.p95 ? formatDuration(service.p95) : "—"}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        ) : <p className="overview-no-data">Services appear when this workspace receives their traces.</p>}
      </article>

      <article className="panel overview-sources" aria-labelledby="sources-title">
        <div className="panel-title"><div><h2 id="sources-title">Telemetry sources</h2><p>{records.length} records in the current sample</p></div></div>
        {records.length > 0 && <div className="overview-source-bar" aria-hidden="true">
          {sourceCounts.filter(source => source.count > 0).map(source => (
            <i key={source.type} data-signal={source.type} style={{ flexGrow: source.count }} />
          ))}
        </div>}
        <dl className="overview-source-list">
          {sourceCounts.map(source => <div key={source.type}>
            <dt><i data-signal={source.type} aria-hidden="true" />{source.label}</dt>
            <dd>{source.count}</dd>
          </div>)}
        </dl>
        {summary.slowestTrace && <div className="overview-slowest">
          <span>Slowest span</span>
          <strong title={summary.slowestTrace.message}>{summary.slowestTrace.message}</strong>
          <span>{formatDuration(summary.slowestTrace.duration_ms ?? 0)}</span>
        </div>}
      </article>
    </div>
  </div>;
}
