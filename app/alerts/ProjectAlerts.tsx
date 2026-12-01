import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PageHeader } from "@/components/AppShell";
import { ProjectPicker } from "@/components/ProjectPicker";
import { groupAlertProjects, readProjectAlerts, selectAlertProjects, type AlertSource } from "@/lib/project-alerts";
import { formatCentralDateTime } from "@/lib/time";
import { listEndpointInvestigations, projectArchiveScopes } from "@/lib/project-history";
import { LiveEndpointAlerts } from "./LiveEndpointAlerts";

export function ProjectAlerts({ sources, project }: { sources: AlertSource[]; project?: string | string[] }) {
  const projects = groupAlertProjects(sources);
  const selection = selectAlertProjects(projects, project);
  if (!selection) notFound();
  return <>
    <PageHeader eyebrow="INCIDENT RESPONSE" title="Alerts" description="Review recent alerts across connected projects.">
      <ProjectPicker key={selection.selectedIds.join(",")}
        options={projects.map(({ id, label, description, searchText }) => ({ id, label, description, searchText }))}
        selectedIds={selection.selectedIds} />
    </PageHeader>
    {process.env.SIGNALDECK_PROJECT_ENDPOINTS_ENABLED === "true" &&
      projectArchiveScopes(selection.projects).filter(scope => !scope.labDashboard).map(scope =>
        <Suspense key={scope.workspace} fallback={<p role="status">Loading endpoint incidents…</p>}>
          <EndpointAlerts workspace={scope.workspace} label={scope.label} />
        </Suspense>)}
    <Suspense key={selection.selectedIds.join(",")} fallback={<p role="status">Loading alerts…</p>}>
      <ProjectAlertList sources={selection.projects.flatMap(project => project.sources)} />
    </Suspense>
  </>;
}

async function ProjectAlertList({ sources }: { sources: AlertSource[] }) {
  const { alerts, limited, unavailable } = await readProjectAlerts(sources);
  const archive = sources.find(source => source.kind === "archive");
  const hasCloudRun = sources.some(source => source.kind === "cloud-run");
  return <section className="panel" aria-labelledby="project-alerts-title">
    <div className="panel-title">
      <div>
        <h2 id="project-alerts-title">Recent alerts</h2>
        <p>{archive && "Up to 30 saved investigations from SignalDeck Lab. "}
          {hasCloudRun && "Cloud Run server errors from the past 24 hours."}</p>
      </div>
      {archive && <Link href={new URL("/alerts", archive.dashboard).href} prefetch={false}>Open Lab alerts</Link>}
    </div>
    {unavailable.length > 0 && (
      <p role="status" className="project-alert-unavailable">Alerts unavailable for {unavailable.map(source => source.label).join(", ")}.</p>
    )}
    {limited && <p className="muted">Showing the most recent results from the returned sample.</p>}
    {alerts.length > 0 ? (
      <ul className="list incident-alert-list">
        {alerts.map(alert => (
          <li className="alert-card" key={`${alert.source.id}:${alert.id}`}>
            <span className={`pill ${alert.source.kind === "archive" ? "info" : "critical"}`}>{alert.badge}</span>
            <div>
              <strong>{alert.service}</strong>
              <p>
                {alert.source.label}
                {alert.source.kind === "cloud-run" && ` · ${alert.source.target.project}`}
                {" · "}{alert.detail}{" · "}<time dateTime={alert.at}>{formatCentralDateTime(alert.at)}</time>
              </p>
            </div>
            <Link href={alert.href} prefetch={false}>{alert.source.kind === "archive" ? "Review evidence" : "View request errors"}</Link>
          </li>
        ))}
      </ul>
    ) : unavailable.length < sources.length ? (
      <div className="empty-state"><h3>No alerts in the available results</h3></div>
    ) : null}
  </section>;
}

async function EndpointAlerts({ workspace, label }: { workspace: string; label: string }) {
  const result = await listEndpointInvestigations(workspace);
  return <LiveEndpointAlerts workspace={workspace} label={label}
    initialInvestigations={result.status === "ok" ? result.data.investigations : null} />;
}
