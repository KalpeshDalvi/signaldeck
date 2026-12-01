import { ProjectObservability, type ProjectViewParams } from "@/components/ProjectObservability";
import { alertSources } from "@/lib/project-alerts";
import { PageHeader } from "@/components/AppShell";
import { CountMix, type VisualTone } from "@/components/TelemetryVisuals";
import { readTelemetry } from "@/lib/telemetry";
import { formatCentralTime } from "@/lib/time";

export const dynamic = "force-dynamic";

const logPill: Record<VisualTone, string> = {
  danger: "critical", warning: "warning", info: "info", healthy: "healthy", neutral: "info", violet: "info",
};

function logTone(level: string): VisualTone {
  if (["FATAL", "CRITICAL", "ERROR"].includes(level)) return "danger";
  if (level === "WARN") return "warning";
  if (level === "INFO") return "info";
  return "neutral";
}

export default async function Logs({ searchParams }: {
  searchParams: Promise<ProjectViewParams & { level?: string; service?: string; order?: string }>;
}) {
  const filters = await searchParams;
  const sources = alertSources();
  if (sources.length) return <ProjectObservability view="logs" sources={sources} params={filters} />;
  const rawLogs = await readTelemetry(200, "log");
  const logs = rawLogs.map(log => {
    const level = (log.severity ?? "INFO").toUpperCase();
    return { ...log, level: level === "WARNING" ? "WARN" : level };
  });
  const services = [...new Set(logs.map(log => log.service_name))].sort();
  const levels = [...new Set(logs.map(log => log.level))].sort();
  const service = services.includes(filters.service ?? "") ? filters.service : undefined;
  const level = levels.includes(filters.level ?? "") ? filters.level : undefined;
  const oldest = filters.order === "asc";
  const serviceLogs = service ? logs.filter(log => log.service_name === service) : logs;
  const filtered = serviceLogs.filter(log => !level || log.level === level)
    .sort((first, second) => oldest
      ? Date.parse(first.observed_at) - Date.parse(second.observed_at)
      : Date.parse(second.observed_at) - Date.parse(first.observed_at));

  return <>
    <PageHeader eyebrow="LOG MANAGEMENT" title="Logs" description="Review severity, service, and trace context in the latest 200 returned records.">
      <span className="pill info">{filtered.length} shown</span>
    </PageHeader>
    {serviceLogs.length > 0 && <div className="visual-spacing">
      <CountMix title="Log severity" description={service ? `Returned logs for ${service}` : "Returned logs across services"}
        entries={levels.map(label => {
          const query = new URLSearchParams({ level: label });
          if (service) query.set("service", service);
          if (oldest) query.set("order", "asc");
          return { label, tone: logTone(label), count: serviceLogs.filter(log => log.level === label).length, href: "/logs?" + query };
        })} />
    </div>}
    <article className="panel">
      <form className="visual-log-filters" action="/logs">
        <label>Severity <select name="level" defaultValue={level ?? ""} key={level ?? "any-level"}>
          <option value="">All levels</option>{levels.map(value => <option value={value} key={value}>{value}</option>)}
        </select></label>
        <label>Service <select name="service" defaultValue={service ?? ""} key={service ?? "any-service"}>
          <option value="">All services</option>{services.map(value => <option value={value} key={value}>{value}</option>)}
        </select></label>
        <label>Order <select name="order" defaultValue={oldest ? "asc" : "desc"} key={oldest ? "ascending" : "descending"}>
          <option value="desc">Newest first</option><option value="asc">Oldest first</option>
        </select></label>
        <button type="submit">Apply filters</button>
        {(level || service || oldest) && <a className="visual-panel-link" href="/logs">Clear filters</a>}
      </form>
      {filtered.length ? (
        <ul className="visual-log-list">
          {filtered.map((log, index) => (
            <li key={log.id ?? `${log.observed_at}-${index}`}>
              <time dateTime={log.observed_at}>{formatCentralTime(log.observed_at)}</time>
              <span className={`pill ${logPill[logTone(log.level)]}`}>{log.level}</span>
              <div>
                <strong>{log.service_name}</strong><small>{log.environment}</small>
                <p>{log.message}</p>
                {log.trace_id && <code>Trace {log.trace_id}</code>}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="empty-state">
          <h2>{logs.length ? "No logs match these filters" : "No logs received"}</h2>
          <p>{logs.length ? "Adjust the service or severity to see more records." : "Connect your application or collector to send logs."}</p>
        </div>
      )}
    </article>
  </>;
}
