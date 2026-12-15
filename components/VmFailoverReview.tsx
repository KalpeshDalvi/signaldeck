"use client";

import { useRef, useState } from "react";
import { formatCentralDateTime } from "@/lib/time";
import { readVmFailoverReport } from "@/lib/vm-failover-report";

type Review = ReturnType<typeof readVmFailoverReport>;
type Evidence = { logName: string; insertId: string; timestamp: string };

const outcomes: Record<string, string> = {
  connect_timeout: "TCP connection timed out",
  http_response: "Unexpected HTTP response",
  response_timeout: "HTTP response timed out after TCP connected",
  connection_error: "Connection error",
  response_limit: "Probe response size limit exceeded",
};

function SourceReference({ evidence }: { evidence: Evidence }) {
  return <dl className="vm-failover-reference">
    <dt>Original record ID</dt><dd><code>{evidence.insertId}</code></dd>
    <dt>Provider log</dt><dd><code>{evidence.logName}</code></dd>
    <dt>Observed</dt><dd>{formatCentralDateTime(evidence.timestamp)}</dd>
  </dl>;
}

export function VmFailoverReview() {
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState("");
  const revision = useRef(0);

  async function openReport(file?: File) {
    const pending = ++revision.current;
    setReview(null);
    setError("");
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      setError("Choose a report smaller than 2 MiB.");
      return;
    }
    try {
      const result = readVmFailoverReport(JSON.parse(await file.text()));
      if (pending === revision.current) setReview(result);
    } catch {
      if (pending === revision.current) setError("Choose the JSON report produced by the VM failover check.");
    }
  }

  const firewall = review?.failure.firewall;
  const upstream = review?.recovery.upstream;
  return <div className="vm-failover-review">
    <section className="panel">
      <label htmlFor="vm-failover-report"><strong>Open VM failover report</strong></label>
      <p>The report is read in this browser. It does not upload data or create an incident.</p>
      <input id="vm-failover-report" type="file" accept=".json,application/json"
        onChange={event => void openReport(event.currentTarget.files?.[0])} />
      {error && <p role="alert">{error}</p>}
    </section>
    {review && <div className="vm-failover-review" aria-live="polite">
      <div className="panel-title"><div>
        <h2>{review.pathId}</h2>
        <p>Imported operator report · {formatCentralDateTime(review.failure.observedAt)}</p>
      </div></div>
      <section className="panel">
        <h2>Request path</h2>
        <ol className="vm-failover-path" aria-label="Client to application request path">
          <li><strong>Client</strong><small>{outcomes[review.failure.probeOutcome]}</small></li>
          <li><strong>Internal load balancer</strong><small>{firewall?.rule ? "Ingress denied before NGINX" : firewall ? "Firewall denial observed" : "Blocked hop unverified"}</small></li>
          <li><strong>NGINX</strong><small>{upstream ? "Recovery request matched" : "Recovery upstream unverified"}</small></li>
          <li><strong>Central application</strong><small>{upstream ? "Recovery response confirmed" : "Central recovery unverified"}</small></li>
        </ol>
      </section>
      <section className="panel">
        <h2>Client failure</h2>
        <p>Probe request <code>{review.failure.requestId}</code></p>
        {firewall?.rule ? <>
          <p>The report matched the timed-out client connection to an ingress denial on the NGINX backend.</p>
          <p>Firewall rule <code>{firewall.rule}</code></p>
        </> : firewall
          ? <p>Cloud Logging recorded a denial for the exact connection. The available records leave the ingress rule unverified.</p>
          : <p>The available evidence leaves the failure mechanism unverified.</p>}
        {firewall && <SourceReference evidence={firewall} />}
      </section>
      <section className="panel">
        <h2>East VM changes</h2>
        <p>Completed stop recorded for {review.east.stops.length} of {review.east.count} configured East VMs.
          The stop records alone do not establish why the client request failed.</p>
        {review.east.stops.map(stop => <details key={stop.instanceId + stop.logName + stop.insertId}>
          <summary>VM {stop.instanceId} stop record</summary>
          <SourceReference evidence={stop} />
        </details>)}
      </section>
      <section className="panel">
        <h2>Recovery validation</h2>
        {review.recovery.requestId && <p>Probe request <code>{review.recovery.requestId}</code></p>}
        {upstream ? <><p>The report matched the successful response to a registered Central upstream in NGINX.</p>
          <SourceReference evidence={upstream} /></> : review.recovery.httpSuccess
          ? <p>A later request succeeded. The serving region remains unverified.</p>
          : <p>Recovery remains unverified.</p>}
      </section>
    </div>}
  </div>;
}
