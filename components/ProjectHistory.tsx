import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageHeader } from "@/components/AppShell";
import { ProjectPicker } from "@/components/ProjectPicker";
import { CountMix } from "@/components/TelemetryVisuals";
import { groupAlertProjects, selectAlertProjects, type AlertSource } from "@/lib/project-alerts";
import { listProjectIncidents, listProjectInvestigations, projectArchiveScopes, projectInvestigationHref, type ProjectArchiveScope } from "@/lib/project-history";
import { formatCentralDateTime } from "@/lib/time";
import "@/app/project-observability.css";

export function ProjectHistory({ sources, project, page }: {
  sources: AlertSource[]; project?: string | string[]; page: "incidents" | "investigations";
}) {
  const projects = groupAlertProjects(sources);
  const selection = selectAlertProjects(projects, project);
  if (!selection) notFound();
  const incidents = page === "incidents";
  const scopes = projectArchiveScopes(selection.projects);

  return <>
    <PageHeader eyebrow={incidents ? "INCIDENT COMMAND" : "DURABLE EVIDENCE"}
      title={incidents ? "Incident history" : "Saved investigations"}
      description={incidents ? "Saved response records and linked investigations by project." : "Saved findings and source evidence by project."}>
      <ProjectPicker action={incidents ? "/incidents/history" : "/investigations"}
        key={selection.selectedIds.join(",")} selectedIds={selection.selectedIds}
        options={projects.map(({ id, label, description, searchText }) => ({ id, label, description, searchText }))} />
    </PageHeader>
    {scopes.length === 0
      ? <article className="panel"><p>Connect an incident archive for the selected projects.</p></article>
      : <div className="project-observations">
        {scopes.map(scope => <section className="project-observation" aria-labelledby={`saved-${scope.workspace}`} key={scope.workspace}>
          <h2 id={`saved-${scope.workspace}`}>{scope.label}</h2>
          <Suspense fallback={<p role="status">Loading saved records…</p>}>
            {incidents ? <IncidentRows scope={scope} /> : <InvestigationRows scope={scope} />}
          </Suspense>
        </section>)}
      </div>}
  </>;
}

async function IncidentRows({ scope }: { scope: ProjectArchiveScope }) {
  const result = await listProjectIncidents(scope.workspace);
  if (result.status !== "ok" || !Array.isArray(result.data.incidents)) return <p role="status">Incident history is unavailable for this project.</p>;
  const incidents = result.data.incidents;
  if (!incidents.length) return <p>No saved incidents for this project.</p>;
  return <>
    <CountMix inline title="Response stages" description="Lifecycle status of saved incidents." entries={[
      { label: "Detected", count: incidents.filter(item => item.status === "detected").length, tone: "warning" },
      { label: "Investigating", count: incidents.filter(item => item.status === "investigating").length, tone: "info" },
      { label: "Mitigated", count: incidents.filter(item => item.status === "mitigated").length, tone: "violet" },
      { label: "Resolved", count: incidents.filter(item => item.status === "resolved").length, tone: "healthy" },
    ]} />
    <ul className="list project-observation-list">
      {incidents.map(incident => <li className="alert-card" key={incident.id}>
        <span className="pill info">{incident.status}</span>
        <div><strong>{incident.title}</strong>
          <p>{incident.severity} · {incident.owner || "Unassigned"} · {formatCentralDateTime(incident.updated_at)}</p>
        </div>
        <div className="project-history-actions">
          {incident.investigation_id && <Link href={projectInvestigationHref(scope.workspace, incident.investigation_id)} prefetch={false}>Review saved RCA</Link>}
          {scope.labDashboard && <Link href={new URL(`/incidents/${incident.id}`, scope.labDashboard).href} prefetch={false}>Open response</Link>}
        </div>
      </li>)}
    </ul>
  </>;
}

async function InvestigationRows({ scope }: { scope: ProjectArchiveScope }) {
  const result = await listProjectInvestigations(scope.workspace);
  if (result.status !== "ok" || !Array.isArray(result.data.investigations)) return <p role="status">Saved investigations are unavailable for this project.</p>;
  const investigations = result.data.investigations;
  if (!investigations.length) return <p>No saved investigations for this project.</p>;
  return <ul className="list project-observation-list">
    {investigations.map(investigation => <li className="alert-card" key={investigation.id}>
      <span className={`pill ${investigation.has_verified_mechanism ? "healthy" : "info"}`}>
        {investigation.has_verified_mechanism ? "Mechanism verified" : "Evidence captured"}
      </span>
      <div><strong>{investigation.impacted_service ?? "Unknown workload"}</strong>
        <p>{investigation.environment} · {formatCentralDateTime(investigation.incident_at)}</p></div>
      <Link href={projectInvestigationHref(scope.workspace, investigation.id)} prefetch={false}>Review saved RCA</Link>
    </li>)}
  </ul>;
}
