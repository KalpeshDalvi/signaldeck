"use client";

import Link from "next/link";
import { useVisiblePoll } from "@/components/useVisiblePoll";
import type { ProjectInvestigation } from "@/lib/project-history";
import { formatCentralDateTime } from "@/lib/time";

export function LiveEndpointAlerts({ workspace, label, initialInvestigations }: {
  workspace: string;
  label: string;
  initialInvestigations: ProjectInvestigation[] | null;
}) {
  const url = "/api/project-endpoint-alerts?" + new URLSearchParams({ workspace });
  const { data: investigations, refreshFailed } = useVisiblePoll<ProjectInvestigation>(url, "investigations", initialInvestigations);

  return <section className="panel" aria-labelledby={`endpoint-alerts-${workspace}`}>
    <div className="panel-title">
      <h2 id={`endpoint-alerts-${workspace}`}>Public endpoint alerts · {label}</h2>
    </div>
    {investigations === null ? <p role="status">Endpoint alerts are unavailable.</p>
      : <>
        {refreshFailed && <p role="status">Live updates are temporarily unavailable. Showing the last results.</p>}
        {investigations.length === 0 ? <p>No public endpoint incidents recorded.</p>
          : <ul className="list incident-alert-list">{investigations.map(item =>
            <li className="alert-card" key={item.id}>
              <span className={`pill ${item.status === "resolved" ? "healthy" : "critical"}`}>
                {item.status === "resolved" ? "Recovered" : "Endpoint failure"}
              </span>
              <div><strong>{item.impacted_service ?? label}</strong>
                <p>{item.finding ?? "The endpoint check failed. Cause under investigation."}</p>
                <time dateTime={item.incident_at}>{formatCentralDateTime(item.incident_at)}</time>
              </div>
              <Link href={`/investigations/${encodeURIComponent(item.id)}?workspace=${encodeURIComponent(workspace)}`}
                prefetch={false}>Review endpoint RCA</Link>
            </li>)}</ul>}
      </>}
  </section>;
}
