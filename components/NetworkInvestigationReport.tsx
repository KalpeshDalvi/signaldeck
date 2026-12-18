import type { ReactNode } from "react";
import type { NetworkAttempt, NetworkComparison, RootCauseInvestigation } from "@/lib/root-cause-investigation";
import { formatCentralDateTime } from "@/lib/time";

const sourceRecordId = (recordId: string) => `rca-record-${recordId}`;

function EvidenceLink({ id, children }: { id: string; children: ReactNode }) {
  return <a className="rca-evidence-link" href={`#${encodeURIComponent(sourceRecordId(id))}`}>{children}</a>;
}

function TrafficPath({ attempt, failed }: { attempt: NetworkAttempt; failed: boolean }) {
  return (
    <section className={`rca-path ${failed ? "rca-path-denied" : "rca-path-allowed"}`}>
      <div className="rca-path-heading">
        <h5>{failed ? "Failed request" : "Node-source control"}</h5>
        <span className="rca-verdict">{failed ? "Denied" : "Allowed"}</span>
      </div>
      <ol className="rca-path-steps">
        <li>
          <strong>{failed ? "Pod source" : "Node source"}</strong>
          <code>{attempt.sourceIp}:{attempt.sourcePort}</code>
        </li>
        <li>
          <strong>Destination firewall</strong>
          {attempt.firewallRule && <code>{attempt.firewallRule}</code>}
        </li>
        <li>
          <strong>{failed ? "TCP timed out" : "TCP connected"}</strong>
          {attempt.application && <span>HTTP {attempt.application.status}</span>}
        </li>
      </ol>
    </section>
  );
}

export function NetworkTrafficDiagram({ comparison }: { comparison: NetworkComparison }) {
  return (
    <figure className="rca-flow" id="traffic-diagram" aria-labelledby="rca-flow-title" tabIndex={-1}>
      <figcaption>
        <h4 id="rca-flow-title">Traffic diagram</h4>
        <p>Both attempts used the same Pod and destination. The allow rule matched source range <code>{comparison.allowedSourceRange}</code>.</p>
      </figcaption>
      <div className="rca-flow-lanes">
        <TrafficPath attempt={comparison.failed} failed />
        <TrafficPath attempt={comparison.control} failed={false} />
      </div>
    </figure>
  );
}

function EvidenceChain({ comparison }: { comparison: NetworkComparison }) {
  const { policy } = comparison;
  return (
    <section aria-labelledby="rca-chain-title">
      <h4 id="rca-chain-title">Evidence chain</h4>
      <ol className="rca-chain">
        <li>
          <strong>The application’s dependency call failed</strong>
          <p>The dependency span and probe share a trace, span, and destination.</p>
          <div className="rca-evidence-links">
            <EvidenceLink id={comparison.failedSpanId}>Failed dependency span</EvidenceLink>
            <EvidenceLink id={comparison.failed.probeEvidenceId}>Failed probe</EvidenceLink>
            {comparison.failed.application && (
              <EvidenceLink id={comparison.failed.application.evidenceId}>Application HTTP {comparison.failed.application.status}</EvidenceLink>
            )}
          </div>
        </li>
        <li>
          <strong>The firewall denied the Pod source</strong>
          <p>The destination firewall logged an exact match for the TCP flow. The Pod IP was outside the source range of the rule that accepted the control.</p>
          <EvidenceLink id={comparison.failed.firewallEvidenceId}>Firewall denial</EvidenceLink>
        </li>
        <li>
          <strong>{policy ? "GKE settings explain the preserved Pod IP" : "GKE setting remains unverified"}</strong>
          {policy ? (
            <>
              {policy.mode === "autopilot"
                ? <p>The pre-failure <code>NoSNAT</code> policy matched destination range <code>{policy.destinationRange}</code>. That policy preserves the Pod source IP for this destination.</p>
                : <p>The pre-failure snapshot showed default SNAT disabled and no IP masquerade agent on the node. This explains why the connection kept the Pod source IP.</p>}
              <EvidenceLink id={policy.evidenceId}>GKE configuration record</EvidenceLink>
            </>
          ) : <p>A matching configuration record from before the failure is still needed.</p>}
        </li>
        <li>
          <strong>The same Pod reached the same destination using the node IP</strong>
          <p>The probe connected and the destination firewall logged the corresponding allow.</p>
          <div className="rca-evidence-links">
            <EvidenceLink id={comparison.control.probeEvidenceId}>Successful probe</EvidenceLink>
            <EvidenceLink id={comparison.control.firewallEvidenceId}>Firewall allow</EvidenceLink>
            {comparison.control.application && (
              <EvidenceLink id={comparison.control.application.evidenceId}>Application HTTP {comparison.control.application.status}</EvidenceLink>
            )}
          </div>
        </li>
      </ol>
    </section>
  );
}

export function NetworkInvestigationReport({ finding, comparison, environment }: {
  finding: RootCauseInvestigation;
  comparison?: NetworkComparison;
  environment: string;
}) {
  const timeline = [...finding.evidence].sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
  return (
    <div className="rca-report">
      <section aria-labelledby="rca-mechanism-title">
        <div className="rca-report-heading">
          <h4 id="rca-mechanism-title">{finding.cause}</h4>
          <span className="pill info">{comparison?.policy ? "Mechanism corroborated" : comparison ? "Firewall mismatch confirmed" : "Firewall denial confirmed"}</span>
        </div>
        <p>{finding.mechanism}</p>
        {comparison && <a className="rca-evidence-link" href="#traffic-diagram">Go to traffic diagram</a>}
        <dl className="rca-report-scope">
          <div><dt>Environment</dt><dd>{environment}</dd></div>
          {comparison?.operation && <div><dt>Operation</dt><dd><code>{comparison.operation}</code></dd></div>}
          {comparison && <div><dt>Destination</dt><dd><code>{comparison.destination}</code></dd></div>}
          <div><dt>Initiating change</dt><dd>{finding.initiatingChange ?? "Unverified"}</dd></div>
        </dl>
      </section>

      {comparison && <EvidenceChain comparison={comparison} />}
      <section aria-labelledby="rca-recovery-title">
        <h4 id="rca-recovery-title">Recovery and follow-up</h4>
        <dl className="rca-summary-findings">
          <div><dt>Immediate check</dt><dd>{finding.recovery}</dd></div>
          <div><dt>Permanent fix</dt><dd>{finding.permanentFix}</dd></div>
          <div><dt>Prevent recurrence</dt><dd>{finding.prevention}</dd></div>
          <div><dt>Verify the fix</dt><dd>{finding.validation}</dd></div>
        </dl>
        <p className="rca-report-limits">{finding.limitations}</p>
      </section>
      <section aria-labelledby="rca-records-title">
        <h4 id="rca-records-title">Source records</h4>
        <ul className="list rca-source-list" aria-label="Source records">
          {timeline.map(record => (
            <li className="list-item" id={sourceRecordId(record.id)} key={record.id} tabIndex={-1}>
              <div>
                <strong>{record.service} · <time dateTime={record.time}>{formatCentralDateTime(record.time)}</time></strong>
                <p>{record.message}</p>
                <small>Source ID: {record.id}</small>
                {record.traceId && <small>Trace: {record.traceId}</small>}
                {record.upstreamRef && <small>Original record: {record.upstreamRef}</small>}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
