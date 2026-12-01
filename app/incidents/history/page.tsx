import Link from "next/link";
import { ProjectHistory } from "@/components/ProjectHistory";
import { alertSources } from "@/lib/project-alerts";
import { PageHeader } from "@/components/AppShell";
import { CountMix } from "@/components/TelemetryVisuals";
import { INCIDENT_HISTORY_LIMIT, listIncidentHistory } from "@/lib/incidents";
import { formatCentralDateTime } from "@/lib/time";
import "../incidents.css";

export const dynamic = "force-dynamic";

export default async function IncidentHistoryPage({ searchParams }: { searchParams: Promise<{ project?: string | string[] }> }) {
  const sources = alertSources();
  if (sources.length) return <ProjectHistory sources={sources} project={(await searchParams).project} page="incidents" />;
  const incidents = await listIncidentHistory().catch(() => null);

  return <>
    <PageHeader eyebrow="INCIDENT COMMAND" title="Incident history"
      description={`Latest ${INCIDENT_HISTORY_LIMIT} incident records by last update`}>
      <Link className="incident-archive-view-all" href="/incidents">Current incidents</Link>
    </PageHeader>
    {incidents?.length ? <div className="visual-spacing">
      <CountMix title="Response stages" description="Lifecycle status of the incident records below" entries={[
        { label: "Detected", count: incidents.filter(incident => incident.status === "detected").length, tone: "warning" },
        { label: "Investigating", count: incidents.filter(incident => incident.status === "investigating").length, tone: "info" },
        { label: "Mitigated", count: incidents.filter(incident => incident.status === "mitigated").length, tone: "violet" },
        { label: "Resolved", count: incidents.filter(incident => incident.status === "resolved").length, tone: "healthy" },
      ]} />
    </div> : null}
    <section className="panel" aria-label="Incident records">
      {!incidents ? <p role="alert">Incident history is currently unavailable.</p> :
        incidents.length === 0 ? <p>No incidents have been recorded yet.</p> :
          <ul className="incident-archive-list">
            {incidents.map(incident => <li key={incident.id}>
              <Link className="incident-archive-entry" href={`/incidents/${incident.id}`} prefetch={false}>
                <div>
                  <strong>{incident.title}</strong>
                  <span className="incident-archive-environment">{incident.environment}</span>
                  <p>{incident.severity} · {incident.owner || "Unassigned"}</p>
                </div>
                <div className="incident-archive-meta">
                  <span className={`pill lifecycle-${incident.status}`}>{incident.status}</span>
                  <time dateTime={incident.updated_at}>{formatCentralDateTime(incident.updated_at)}</time>
                </div>
              </Link>
            </li>)}
          </ul>}
    </section>
  </>;
}
