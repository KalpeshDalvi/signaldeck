import Link from "next/link";
import { PageHeader } from "@/components/AppShell";
import { InvestigationEvidencePath } from "@/components/InvestigationEvidencePath";
import { getProjectInvestigation, projectInvestigationHref } from "@/lib/project-history";
import { getArchivedInvestigation } from "@/lib/investigation-archive";
import { formatCentralDateTime } from "@/lib/time";
import { Suspense } from "react";
import { suggestIncidentRecovery } from "@/lib/incident-recovery";
import { getInvestigationIncidentId } from "@/lib/incident-investigation-links";
import { investigationSteps } from "@/lib/incident-workspace";
import { alertSources, groupAlertProjects } from "@/lib/project-alerts";
import { historicalInvestigationWindow } from "@/lib/investigation-evidence";
import "./workspace.css";

export const dynamic = "force-dynamic";

async function IncidentResponseLink({ id }: { id: string }) {
  const incidentId = await getInvestigationIncidentId(id).catch((error: unknown) => {
    console.error("Unable to retrieve investigation incident", error instanceof Error ? error.name : "");
    return null;
  });
  return incidentId ? <Link href={`/incidents/${incidentId}`}>Open incident response</Link> : null;
}

function elapsedFrom(start: string, end: string) {
  const seconds = Math.round((Date.parse(end) - Date.parse(start)) / 1000);
  return seconds >= 0 && Number.isFinite(seconds) ? `${seconds} sec from first failed check` : undefined;
}

export default async function SavedInvestigationPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ workspace?: string | string[] }>;
}) {
  const [{ id }, { workspace }] = await Promise.all([params, searchParams]);
  const result = Array.isArray(workspace) ? { status: "not_found" as const, data: null } :
    workspace !== undefined ? await getProjectInvestigation(workspace, id) : await getArchivedInvestigation(id);
  if (result.status !== "ok") {
    return <>
      <PageHeader eyebrow="DURABLE EVIDENCE" title="Investigation unavailable"
        description="The requested archived investigation could not be retrieved." />
      <article className="panel">
        <p>{result.status === "not_found"
          ? "This investigation does not exist in the configured workspace."
          : "The archive could not be read. Check the read API configuration or database availability."}</p>
        <Link href="/investigations">Return to saved investigations</Link>
      </article>
    </>;
  }
  const { investigation: record, evidence } = result.data;
  const guidance = suggestIncidentRecovery(evidence, record.impacted_service);
  const project = workspace === undefined ? undefined : groupAlertProjects(alertSources()).find(item =>
    item.sources.some(source => source.kind === "archive" ? source.workspace === workspace : source.target.archiveWorkspace === workspace),
  );
  const scopeQuery = project ? "?" + new URLSearchParams({ project: project.id }) : "";
  const cloudRun = project?.sources.find(source => source.kind === "cloud-run" &&
    source.target.archiveWorkspace === workspace && source.target.service === record.impacted_service);
  const telemetryQuery = project && historicalInvestigationWindow(record.incident_at)
    ? new URLSearchParams({ project: project.id, at: record.incident_at }) : undefined;
  if (telemetryQuery && cloudRun?.kind === "cloud-run") telemetryQuery.set("service", cloudRun.target.service);
  const traceQuery = telemetryQuery ? new URLSearchParams(telemetryQuery) : undefined;
  const trace = evidence.find(item => item.source_type === "trace" && typeof item.payload.trace_id === "string" &&
    /^(?!0{32}$)[a-f0-9]{32}$/i.test(item.payload.trace_id))?.payload.trace_id;
  if (traceQuery && typeof trace === "string") traceQuery.set("trace", trace);
  const recovery = record.immediate_recovery ?? guidance?.recovery;
  const validation = record.verification_plan ?? guidance?.validation;
  const finding = record.verified_mechanism ?? record.hypothesis;
  return <>
    <div className="investigation-breadcrumb">
      <Link href={`/incidents${scopeQuery}`}>Incidents</Link><span aria-hidden="true">/</span>
      <Link href={`/investigations${scopeQuery}`}>Saved investigations</Link>
    </div>
    <PageHeader eyebrow="INCIDENT INVESTIGATION"
      title={record.impacted_service ?? "Unknown workload"}
      description={[project?.label, record.environment].filter(Boolean).join(" · ")}>
      <span className={`pill ${record.status === "resolved" ? "healthy" : "info"}`}>{record.status}</span>
      {workspace === undefined && <Suspense><IncidentResponseLink id={record.id} /></Suspense>}
      <a className="button" href={typeof workspace === "string" ? projectInvestigationHref(workspace, record.id, true)
        : `/investigations/${record.id}/postmortem`}>Download draft postmortem</a>
    </PageHeader>
    <div className="investigation-workspace">
      <div className="investigation-hero">
        <section className="panel investigation-finding" aria-labelledby="investigation-finding-title">
          <span className={`pill ${record.verified_mechanism ? "info" : "warning"}`}>
            {record.verified_mechanism ? "Verified mechanism" : "Cause under investigation"}
          </span>
          <h2 id="investigation-finding-title">{finding ?? "Investigation awaiting evidence"}</h2>
          {!record.initiating_change && <p className="investigation-confidence">Initiating change unverified</p>}
          <dl className="investigation-times">
            <div><dt>{record.detected_at ? "First failed check" : "First observed"}</dt><dd><time dateTime={record.incident_at}>{formatCentralDateTime(record.incident_at)}</time></dd></div>
            {record.detected_at && <div><dt>Incident detected</dt><dd><time dateTime={record.detected_at}>{formatCentralDateTime(record.detected_at)}</time>
              <small>{elapsedFrom(record.incident_at, record.detected_at)}</small></dd></div>}
            {record.restored_at && <div><dt>Recovery confirmed</dt><dd><time dateTime={record.restored_at}>{formatCentralDateTime(record.restored_at)}</time>
              <small>{elapsedFrom(record.incident_at, record.restored_at)}</small></dd></div>}
          </dl>
          {telemetryQuery && cloudRun && <div className="investigation-telemetry-links">
            <Link href={`/correlation?${telemetryQuery}`} prefetch={false}>Application flow around failure</Link>
            <Link href={`/logs?${telemetryQuery}`} prefetch={false}>Request logs around failure</Link>
            {traceQuery && <Link href={`/traces?${traceQuery}`} prefetch={false}>Application traces around failure</Link>}
          </div>}
        </section>
        <section className="panel investigation-recovery" aria-labelledby="investigation-recovery-title">
          <h2 id="investigation-recovery-title">{record.status === "resolved" ? "Recovery guidance" : "What to do next"}</h2>
          <p>{recovery ?? "Review the saved evidence before choosing a mitigation."}</p>
          {validation && <div><h3>How to validate</h3><p>{validation}</p></div>}
        </section>
      </div>
      {result.data.evidence_truncated === true
        ? <p role="status" className="pill warning">Partial timeline · Showing the first 200 records. Later evidence is omitted.</p>
        : result.data.evidence_truncated === undefined && evidence.length === 200
          ? <p role="status">The timeline reached its 200-record limit. Later evidence may be missing.</p> : null}
      <InvestigationEvidencePath steps={investigationSteps(record, evidence)} evidence={evidence}>
        <details className="panel investigation-technical">
          <summary>Technical findings</summary>
          <dl>
            {record.verified_mechanism && record.hypothesis && <div><dt>Working hypothesis</dt><dd>{record.hypothesis}</dd></div>}
            <div><dt>Initiating change</dt><dd>{record.initiating_change ?? "Unverified"}</dd></div>
            {record.initiating_actor && <div><dt>Initiating identity</dt><dd>{record.initiating_actor}</dd></div>}
            {record.recurrence_prevention && <div><dt>Prevention</dt><dd>{record.recurrence_prevention}</dd></div>}
            {guidance && (!record.immediate_recovery || !record.verification_plan) &&
              <div><dt>Recovery guidance sources</dt><dd>{guidance.sourceIds.map(id => <code key={id}>{id}</code>)}</dd></div>}
            {record.limitations && <div><dt>Coverage and limits</dt><dd>{record.limitations}</dd></div>}
          </dl>
        </details>
      </InvestigationEvidencePath>
    </div>
  </>;
}
