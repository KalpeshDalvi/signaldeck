import Link from "next/link";
import { ProjectHistory } from "@/components/ProjectHistory";
import { alertSources } from "@/lib/project-alerts";
import { PageHeader } from "@/components/AppShell";
import { CountMix } from "@/components/TelemetryVisuals";
import { listArchivedInvestigations } from "@/lib/investigation-archive";
import { formatCentralDateTime } from "@/lib/time";

export const dynamic = "force-dynamic";
export default async function InvestigationsPage({ searchParams }: { searchParams: Promise<{ project?: string | string[] }> }) {
  const sources = alertSources();
  if (sources.length) return <ProjectHistory sources={sources} project={(await searchParams).project} page="investigations" />;
  const result = await listArchivedInvestigations();
  const investigations = result.status === "ok" ? result.data.investigations : [];
  return <>
    <PageHeader eyebrow="DURABLE EVIDENCE" title="Saved investigations"
      description="Archived incident evidence persists independently of raw telemetry retention." />
    {investigations.length > 0 && <div className="visual-spacing">
      <CountMix title="Evidence status" description="Findings recorded in the saved investigations below" entries={[
        { label: "Verified mechanism", count: investigations.filter(item => item.verified_mechanism).length, tone: "healthy" },
        { label: "Working hypothesis", count: investigations.filter(item => !item.verified_mechanism && item.hypothesis).length, tone: "warning" },
        { label: "Evidence captured", count: investigations.filter(item => !item.verified_mechanism && !item.hypothesis).length, tone: "info" },
      ]} />
    </div>}
    {result.status !== "ok" ?
      <article className="panel">
        <h2>Investigation archive unavailable</h2>
        <p>{result.status === "not_configured"
          ? "The authenticated read API is not configured."
          : "The archive schema or read API may not be deployed, or the database may be temporarily unavailable. Check the Cloud Run read API logs before treating this as an empty archive."}</p>
      </article> :
      investigations.length === 0 ?
      <article className="panel"><h2>No saved investigations yet</h2>
        <p>After migration 003 is applied and SIGNALDECK_ARCHIVE_ENABLED=true is set on the ingestion service, new qualifying failures will create saved investigations automatically.</p>
      </article> :
      <div className="list panel">
        {investigations.map(item => <div className="alert-card" key={item.id}>
          <span className="pill info">{item.status}</span>
          <div>
            <strong>{item.impacted_service ?? "Unknown workload"} · {item.environment}</strong>
            <p><time dateTime={item.incident_at}>{formatCentralDateTime(item.incident_at)}</time> · {item.hypothesis ?? "Evidence captured; diagnosis pending"}</p>
            <small>{item.verified_mechanism
              ? "Verified mechanism recorded"
              : "Root cause not independently verified"}</small>
          </div>
          <Link href={`/investigations/${item.id}`}>Review evidence →</Link>
        </div>)}
      </div>}
  </>;
}
