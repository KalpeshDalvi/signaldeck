"use client";

import Link from "next/link";
import { CountMix } from "@/components/TelemetryVisuals";
import { useVisiblePoll } from "@/components/useVisiblePoll";
import type { ProjectIncident } from "@/lib/project-history";
import { projectInvestigationHref } from "@/lib/project-history-links";
import { formatCentralDateTime } from "@/lib/time";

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
  const url = live ? "/api/project-incidents?" + new URLSearchParams({ workspace }) : null;
  const { data: incidents, refreshFailed } = useVisiblePoll<ProjectIncident>(url, "incidents", initial);

  if (incidents === null) return <p role="status">Incident history is unavailable for this project.</p>;

  return <>
    {refreshFailed && <p role="status">Live updates are temporarily unavailable. Showing the last results.</p>}
    {!incidents.length ? <p>No saved incidents for this project.</p> : <>
      {!compact && <CountMix inline title="Response stages" description="Lifecycle status of saved incidents." entries={
        stages.map(({ status, label, tone }) => ({ label, tone, count: incidents.filter(incident => incident.status === status).length }))
      } />}
      <ul className="list project-observation-list">
        {(compact ? incidents.slice(0, 4) : incidents).map(incident => <li className="alert-card" key={incident.id}>
          <span className={`pill ${stages.find(stage => stage.status === incident.status)?.pill ?? "info"}`}>{incident.status}</span>
          <div><strong>{incident.title}</strong>
            <p>{incident.severity} · {incident.owner || "Unassigned"} · {formatCentralDateTime(incident.updated_at)}</p>
          </div>
          <div className="project-history-actions">
            {incident.investigation_id && <Link href={projectInvestigationHref(workspace, incident.investigation_id)} prefetch={false}>Review saved RCA</Link>}
            {labDashboard && <Link href={new URL(`/incidents/${incident.id}`, labDashboard).href} prefetch={false}>Open response</Link>}
          </div>
        </li>)}
      </ul>
    </>}
  </>;
}
