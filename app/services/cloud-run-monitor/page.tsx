import { notFound } from "next/navigation";
import { PageHeader } from "@/components/AppShell";
import { formatDuration, percentile } from "@/lib/analytics";
import { cloudRunMonitorTarget, readCloudRunRequests } from "@/lib/cloud-run-monitor";
import { formatCentralDateTime } from "@/lib/time";
import "./monitor.css";

export const dynamic = "force-dynamic";

export default async function CloudRunMonitorPage() {
  const target = cloudRunMonitorTarget();
  if (!target) notFound();

  const result = await readCloudRunRequests(target);
  const requests = result.status === "available" ? result.requests : [];
  const durations = requests.flatMap(request => request.durationMs === null ? [] : [request.durationMs]);
  const serverErrors = requests.filter(request => request.status >= 500).length;

  return <>
    <PageHeader eyebrow="CLOUD RUN" title={target.service} description={`Read-only request monitoring in ${target.region}.`}>
      <a className="button" href="/services/cloud-run-monitor">Refresh</a>
    </PageHeader>
    {result.status === "available" ? <>
      <div className="metrics cloud-run-monitor-stats">
        <article><span>Requests sampled</span><strong>{requests.length}</strong></article>
        <article><span>Server errors in sample</span><strong>{serverErrors}</strong></article>
        <article><span>P95 response time in sample</span><strong>{durations.length ? formatDuration(percentile(durations, 95)) : "—"}</strong></article>
      </div>
      <article className="panel">
        <div className="panel-title"><div>
          <h2>Recent requests</h2>
          <p>{result.more ? "Showing the latest page of up to 100 logs." : "Showing available logs from the past 24 hours."} Source is Cloud Run request logging.</p>
        </div></div>
        {requests.length ? <div className="cloud-run-monitor-table">
          <table>
            <thead><tr><th scope="col">Time</th><th scope="col">HTTP status</th><th scope="col">Response time</th><th scope="col">Revision</th></tr></thead>
            <tbody>{requests.map(request => <tr key={request.id}>
              <td><time dateTime={request.timestamp}>{formatCentralDateTime(request.timestamp)}</time></td>
              <td><span className={request.status >= 500 ? "bad-text" : undefined}>{request.status}</span></td>
              <td>{request.durationMs === null ? "—" : formatDuration(request.durationMs)}</td>
              <td>{request.revision}</td>
            </tr>)}</tbody>
          </table>
        </div> : <p>No request records were returned in the past 24 hours.</p>}
      </article>
    </> : <article className="panel empty-state">
      <h2>Request logs unavailable</h2>
      <p>{result.status === "permission_denied"
        ? "SignalDeck’s identity lacks read access to the configured log resource."
        : "Cloud Logging did not return a usable response. Refresh to try again."}</p>
    </article>}
  </>;
}
