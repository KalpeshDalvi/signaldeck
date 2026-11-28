import type { ReactNode } from "react";
import type { RootCauseInvestigation } from "@/lib/root-cause-investigation";
import { formatCentralDateTime } from "@/lib/time";

export function NetworkInvestigationSummary({ finding, service, dependency }: {
  finding: RootCauseInvestigation;
  service: string;
  dependency?: string;
}) {
  const policySupported = finding.conclusion === "policy_corroborated";
  return (
    <article className="panel rca-summary" aria-labelledby="network-investigation-title">
      <div className="panel-title">
        <h2 id="network-investigation-title">Root-cause investigation</h2>
      </div>
      <h3>{service} could not reach {dependency ?? "a dependency"}</h3>
      <p className="rca-summary-lead">The firewall blocked the request because it came from the Pod’s IP address.</p>
      <dl className="rca-summary-findings">
        <div>
          <dt>Why it happened</dt>
          <dd>{policySupported
            ? "The GKE network settings kept the Pod’s own IP address on traffic to this destination."
            : "We confirmed the firewall block. The GKE setting behind it is still unknown."}</dd>
        </div>
        <div>
          <dt>What worked in the test</dt>
          <dd>{finding.applicationControlPassed
            ? "The firewall accepted the node’s IP address, and the same application request succeeded."
            : "The connection worked using the node’s IP address. Application recovery still needs a check."}</dd>
        </div>
        <div>
          <dt>What to check next</dt>
          <dd>{policySupported
            ? "Review the GKE rule for this destination. After an approved fix, retry the same request from the affected Pod."
            : "Check which GKE network rule applied to this destination when the request failed."}</dd>
        </div>
      </dl>
      <p className="rca-summary-change"><strong>What started it</strong> The change that led to the failure is still unknown.</p>
      <details className="rca-disclosure">
        <summary>Show evidence and technical details</summary>
        <div className="rca-disclosure-body">
          <h3>{finding.cause}</h3>
          <p>{finding.mechanism}</p>
          <ul className="list rca-source-list" aria-label="Source records">
            {finding.evidence.map(record => (
              <li className="list-item" key={record.id}>
                <div>
                  <strong>{record.service} · {formatCentralDateTime(record.time)}</strong>
                  <p>{record.message}</p>
                  <small>Source ID: {record.id}</small>
                  {record.traceId && <small>Trace: {record.traceId}</small>}
                  {record.upstreamRef && <small>Original record: {record.upstreamRef}</small>}
                </div>
              </li>
            ))}
          </ul>
          <dl className="rca-summary-findings">
            <div><dt>Immediate recovery</dt><dd>{finding.recovery}</dd></div>
            <div><dt>Permanent fix</dt><dd>{finding.permanentFix}</dd></div>
            <div><dt>Prevent recurrence</dt><dd>{finding.prevention}</dd></div>
            <div><dt>Verify the fix</dt><dd>{finding.validation}</dd></div>
          </dl>
          <p>{finding.limitations}</p>
        </div>
      </details>
    </article>
  );
}

export function CorrelationAnalysis({ collapsed, children }: { collapsed: boolean; children: ReactNode }) {
  if (!collapsed) return children;
  return (
    <details className="panel rca-disclosure">
      <summary>Show full investigation</summary>
      <div className="rca-disclosure-body">{children}</div>
    </details>
  );
}
