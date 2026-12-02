"use client";

import Link from "next/link";
import { CountMix } from "@/components/TelemetryVisuals";
import { useVisiblePoll } from "@/components/useVisiblePoll";
import type { ProjectIncident } from "@/lib/project-history";
import { projectInvestigationHref } from "@/lib/project-history-links";
import { formatCentralDateTime } from "@/lib/time";
import { prioritizeProjectIncidents } from "@/lib/incident-workspace";

const stages = [
  { status: "detected", label: "Detected", tone: "warning", pill: "critical" },
  { status: "investigating", label: "Investigating", tone: "info", pill: "info" },
  { status: "mitigated", label: "Mitigated", tone: "violet", pill: "info" },
  { status: "resolved", label: "Resolved", tone: "healthy", pill: "healthy" },
] as const;

export function ProjectIncidentRows({ workspace, labDashboard, initial, live, compact }: {
  workspace: string;
  labDashboard?: string;
  initial: ProjectIncident[] | null;
  live: boolean;
  compact: boolean;
}) {
  const url = live ? "/api/project-incidents?" + new URLSearchParams({ workspace, ...(compact && { prioritize: "1" }) }) : null;
  const { data: incidents, refreshFailed } = useVisiblePoll<ProjectIncident>(url, "incidents", initial);

  if (incidents === null) return <p role="status">Incident history is unavailable for this project.</p>;
  const active = compact ? prioritizeProjectIncidents(incidents) : [];
  const recentResolutions = compact ? incidents.filter(incident => incident.status === "resolved").slice(0, active.length ? 1 : 3) : [];

  function rows(items: ProjectIncident[]) {
    return <ul className={`list project-observation-list${compact ? " incident-queue-rows" : ""}`}>
      {items.map(incident => {
        const started = incident.started_at && Number.isFinite(Date.parse(incident.started_at)) ? incident.started_at : undefined;
        const timestamp = incident.status !== "resolved" && started ? started : incident.updated_at;
        const caption = incident.status === "resolved" || !started ? "Updated" : "First observed";
        const service = incident.service_name && !incident.title.endsWith(` · ${incident.service_name}`) ? incident.service_name : undefined;
        return <li className="alert-card" key={incident.id} data-severity={incident.severity} data-status={incident.status}>
          {compact && <span className="incident-queue-severity">{incident.severity}</span>}
          <div className="incident-queue-description"><strong>{incident.title}</strong>
            <p>{[service, compact ? undefined : incident.severity, incident.owner || "Unassigned"].filter(Boolean).join(" · ")}</p>
          </div>
          <div className="incident-queue-state">
            <span className={`pill ${stages.find(stage => stage.status === incident.status)?.pill ?? "info"}`}>{incident.status}</span>
            <small>{caption} <time dateTime={timestamp}>{formatCentralDateTime(timestamp)}</time></small>
          </div>
          <div className="project-history-actions">
            {incident.investigation_id && <Link href={projectInvestigationHref(workspace, incident.investigation_id)} prefetch={false}>Review saved RCA</Link>}
            {labDashboard && <Link href={new URL(`/incidents/${incident.id}`, labDashboard).href} prefetch={false}>Open response</Link>}
          </div>
        </li>;
      })}
    </ul>;
  }

  return <>
    {refreshFailed && <p role="status">Live updates are temporarily unavailable. Showing the last results.</p>}
    {compact ? <>
      <div className="incident-queue-indicator"><span aria-hidden="true" data-active={active.length > 0} />
        {active.length ? `${active.length} active${incidents.length === 30 ? " in current results" : ""}` : "No active incidents in current results"}
      </div>
      {active.length > 0 && rows(active.slice(0, 4))}
      {recentResolutions.length > 0 && <div className="incident-queue-resolved"><h3>Recent resolutions</h3>{rows(recentResolutions)}</div>}
    </> : !incidents.length ? <p>No saved incidents for this project.</p> : <>
      <CountMix inline title="Response stages" description="Lifecycle status of saved incidents." entries={
        stages.map(({ status, label, tone }) => ({ label, tone, count: incidents.filter(incident => incident.status === status).length }))
      } />
      {rows(incidents)}
    </>}
  </>;
}
