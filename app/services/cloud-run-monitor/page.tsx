import { notFound } from "next/navigation";
import { PageHeader } from "@/components/AppShell";
import { CloudRunRequestActivity } from "@/components/CloudRunRequestActivity";
import { CountMix } from "@/components/TelemetryVisuals";
import { formatDuration, percentile } from "@/lib/analytics";
import { cloudRunMonitorHref, cloudRunMonitorTargets, groupCloudRunTargets, readCloudRunRequests, selectCloudRunTarget } from "@/lib/cloud-run-monitor";
import { formatCentralDateTime } from "@/lib/time";
import "./monitor.css";

export const dynamic = "force-dynamic";

export default async function CloudRunMonitorPage({ searchParams }: {
  searchParams: Promise<{ target?: string | string[]; errors?: string | string[] }>;
}) {
  const targets = cloudRunMonitorTargets();
  const { target: targetId, errors } = await searchParams;
  const target = selectCloudRunTarget(targets, targetId);
  if (!target) notFound();

  const errorsOnly = errors === "1";
  const href = cloudRunMonitorHref(target.id);
  const result = await readCloudRunRequests(target, { errorsOnly });
  const requests = result.status === "available" ? result.requests : [];
  const durations = requests.flatMap(request => request.durationMs === null ? [] : [request.durationMs]);
  const serverErrors = requests.filter(request => request.status >= 500).length;

  return <>
    <PageHeader eyebrow="CLOUD RUN" title={target.service} description={`${target.app} · ${target.project} · ${target.region}`}>
      <a className="button" href={errorsOnly ? href : href + "&errors=1"}>{errorsOnly ? "All requests" : "Server errors only"}</a>
      <a className="button" href={errorsOnly ? href + "&errors=1" : href}>Refresh</a>
    </PageHeader>
    <form className="panel cloud-run-target-picker" action="/services/cloud-run-monitor" method="get">
      {errorsOnly && <input type="hidden" name="errors" value="1" />}
      <label htmlFor="cloud-run-target">App and service</label>
      <select id="cloud-run-target" name="target" defaultValue={target.id} key={target.id}>
        {Array.from(groupCloudRunTargets(targets), ([app, services]) => <optgroup key={app} label={app}>
          {services.map(service => <option key={service.id} value={service.id}>
            {service.service} · {service.project} · {service.region}
          </option>)}
        </optgroup>)}
      </select>
      <button type="submit">View requests</button>
    </form>
    {result.status === "available" ? <>
      <div className="metrics cloud-run-monitor-stats">
        <article><span>Requests shown</span><strong>{requests.length}</strong></article>
        <article><span>Server errors in sample</span><strong>{serverErrors}</strong></article>
        <article><span>P95 response time in sample</span><strong>{durations.length ? formatDuration(percentile(durations, 95)) : "—"}</strong></article>
      </div>
      {requests.length > 0 && <div className="visual-grid">
        <CloudRunRequestActivity id="cloud-run-request-activity" title="Request activity" sample={result} failedLabel="Server errors" />
        <CountMix title="HTTP responses" description="Status groups in the displayed request sample" entries={[
          { label: "1xx information", count: requests.filter(request => request.status < 200).length, tone: "neutral" },
          { label: "2xx success", count: requests.filter(request => request.status >= 200 && request.status < 300).length, tone: "healthy" },
          { label: "3xx redirects", count: requests.filter(request => request.status >= 300 && request.status < 400).length, tone: "info" },
          { label: "4xx client errors", count: requests.filter(request => request.status >= 400 && request.status < 500).length, tone: "warning" },
          { label: "5xx server errors", count: serverErrors, tone: "danger" },
        ]} />
      </div>}
      <article className="panel">
        <div className="panel-title"><div>
          <h2>{errorsOnly ? "Recent server errors" : "Recent requests"}</h2>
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
        </div> : <p>{result.more ? "Cloud Logging returned an incomplete page with no displayable requests." :
          errorsOnly ? "No server errors were returned in the past 24 hours." : "No request records were returned in the past 24 hours."}</p>}
      </article>
    </> : <article className="panel empty-state">
      <h2>Request logs unavailable</h2>
      <p>{result.status === "permission_denied"
        ? "SignalDeck’s identity lacks read access to the configured log resource."
        : "Cloud Logging did not return a usable response. Refresh to try again."}</p>
    </article>}
  </>;
}
