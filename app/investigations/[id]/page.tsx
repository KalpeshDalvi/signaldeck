import Link from "next/link";
import { PageHeader } from "@/components/AppShell";
import { CountMix, type VisualTone } from "@/components/TelemetryVisuals";
import { getProjectInvestigation, projectInvestigationHref } from "@/lib/project-history";
import { getArchivedInvestigation } from "@/lib/investigation-archive";
import { formatCentralDateTime } from "@/lib/time";
import { Suspense } from "react";
import { suggestIncidentRecovery } from "@/lib/incident-recovery";
import { getInvestigationIncidentId } from "@/lib/incident-investigation-links";

export const dynamic = "force-dynamic";

async function IncidentResponseLink({ id }: { id: string }) {
  const incidentId = await getInvestigationIncidentId(id).catch((error: unknown) => {
    console.error("Unable to retrieve investigation incident", error instanceof Error ? error.name : "");
    return null;
  });
  return incidentId ? <Link href={`/incidents/${incidentId}`}>Open incident response</Link> : null;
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
  const counts = new Map<string, number>();
  for (const item of evidence) counts.set(item.source_type, (counts.get(item.source_type) ?? 0) + 1);
  const types: Record<string, { label: string; tone: VisualTone }> = {
    trace: { label: "Traces", tone: "healthy" },
    log: { label: "Logs", tone: "info" },
    k8s_event: { label: "Kubernetes events", tone: "warning" },
    deployment: { label: "Deployments", tone: "violet" },
    cloud_run_request: { label: "Cloud Run requests", tone: "violet" },
    endpoint_probe: { label: "Public endpoint checks", tone: "info" },
  };
  return <>
    <PageHeader eyebrow="SAVED INVESTIGATION"
      title={`${record.impacted_service ?? "Unknown workload"} · ${record.environment}`}
      description={`Evidence recorded around ${formatCentralDateTime(record.incident_at)}`}>
      <span className="pill info">{record.status}</span>
      {workspace === undefined && <Suspense><IncidentResponseLink id={record.id} /></Suspense>}
      <a href={typeof workspace === "string" ? projectInvestigationHref(workspace, record.id, true)
        : `/investigations/${record.id}/postmortem`}>Download draft postmortem</a>
    </PageHeader>
    <p style={{ marginBottom: 16 }}><Link href="/investigations">All saved investigations</Link></p>
    {record.detected_at && <article className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title"><h2>Detection and recovery</h2></div>
      <p>First failed check {formatCentralDateTime(record.incident_at)}</p>
      <p>Incident detected {formatCentralDateTime(record.detected_at)}
        {" · "}{Math.round((Date.parse(record.detected_at) - Date.parse(record.incident_at)) / 1000)} seconds from the first failed check</p>
      <p>{record.restored_at
        ? `Recovery confirmed ${formatCentralDateTime(record.restored_at)} · ${Math.round((Date.parse(record.restored_at) - Date.parse(record.incident_at)) / 1000)} seconds from the first failed check`
        : "Recovery confirmation pending"}</p>
    </article>}
    {counts.size > 0 && <div className="visual-spacing">
      <CountMix title="Preserved evidence" description="Types of records retained for this investigation"
        entries={Array.from(counts, ([source, count]) => ({
          label: types[source]?.label ?? source, tone: types[source]?.tone ?? "neutral", count,
        }))} />
    </div>}
    <article className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title"><div><h2>Finding and confidence boundary</h2>
        <p>Captured findings are distinct from independently verified causation</p></div></div>
      <p><strong>Working hypothesis:</strong> {record.hypothesis ?? "Not determined"}</p>
      <p><strong>Verified mechanism:</strong> {record.verified_mechanism ?? "Not independently verified"}</p>
      <p><strong>Initiating change:</strong> {record.initiating_change ?? "Not yet identified"}</p>
      <p><strong>Initiating identity:</strong> {record.initiating_actor ?? "Not yet identified"}</p>
      <p><strong>Immediate recovery:</strong> {record.immediate_recovery ?? guidance?.recovery ?? "Requires investigation"}</p>
      <p><strong>Prevention:</strong> {record.recurrence_prevention ?? "Requires further evidence"}</p>
      <p><strong>Verification:</strong> {record.verification_plan ?? guidance?.validation ?? "Requires validation"}</p>
      {guidance && (!record.immediate_recovery || !record.verification_plan) &&
        <p>Suggested recovery checks use source IDs {guidance.sourceIds.join(", ")}.</p>}
      <p><strong>Limitations:</strong> {record.limitations ?? "No limitations recorded"}</p>
    </article>
    <article className="panel">
      <div className="panel-title"><div><h2>Preserved evidence timeline</h2>
        <p>{evidence.length} saved source record{evidence.length === 1 ? "" : "s"} · retained independently of raw telemetry · US Central Time</p></div></div>
      {evidence.length === 0 ? <p>No evidence records have been stored for this investigation.</p> :
        <div className="list visual-evidence-list">{evidence.map(item =>
          <div className="list-item" key={item.id}><div style={{ width: "100%" }}>
            <strong>{types[item.source_type]?.label ?? item.source_type} · {item.summary}</strong>
            <p>Observed: {item.source_event_at ? <time dateTime={item.source_event_at}>{formatCentralDateTime(item.source_event_at)}</time> : "Unknown"}
              {" · "}Captured: <time dateTime={item.captured_at}>{formatCentralDateTime(item.captured_at)}</time></p>
            <small>Resource: {item.resource_name ?? "Unknown"} · Source ID: {item.source_event_id}</small>
            <pre style={{ fontSize: 12, overflowWrap: "anywhere", whiteSpace: "pre-wrap", marginTop: 8 }}>
              {JSON.stringify(item.payload, null, 2)}
            </pre>
          </div></div>
        )}</div>}
    </article>
  </>;
}
