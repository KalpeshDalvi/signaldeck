import type { ReactNode } from "react";
import type { RootCauseInvestigation } from "@/lib/root-cause-investigation";
import { NetworkInvestigationReport, NetworkTrafficDiagram } from "./NetworkInvestigationReport";

export function NetworkInvestigationSummary({ finding, service, dependency, environment }: {
  finding: RootCauseInvestigation;
  service: string;
  dependency?: string;
  environment: string;
}) {
  const policySupported = finding.conclusion === "policy_corroborated";
  const comparison = finding.networkComparison;
  const sharedVpc = finding.sharedVpc;
  return (
    <article className="panel rca-summary" aria-labelledby="network-investigation-title">
      <div className="panel-title">
        <h2 id="network-investigation-title">Root-cause investigation</h2>
        {comparison && <a className="rca-evidence-link" href="#traffic-diagram">View traffic diagram</a>}
      </div>
      <h3>{service} could not reach {dependency ?? "a dependency"}</h3>
      <p className="rca-summary-lead">{comparison
        ? "The firewall blocked the request because it came from the Pod’s IP address."
        : "The destination firewall denied the failed TCP connection from the Pod IP."}</p>
      {sharedVpc && <p className="rca-summary-change">
        <strong>Shared VPC path</strong>{" "}
        <code>{sharedVpc.workloadProject}</code> → <code>{sharedVpc.hostProject}/{sharedVpc.network}</code> →{" "}
        <code>{sharedVpc.destinationProject}</code>
      </p>}
      <dl className="rca-summary-findings">
        <div>
          <dt>Why it happened</dt>
          <dd>{policySupported
            ? "The GKE network settings kept the Pod’s own IP address on traffic to this destination."
            : "We confirmed the firewall block. The GKE setting behind it is still unknown."}</dd>
        </div>
        <div>
          <dt>What worked in the test</dt>
          <dd>{comparison
            ? finding.applicationControlPassed
              ? "The firewall accepted the node’s IP address, and the same application request succeeded."
              : "The connection worked using the node’s IP address. Application recovery still needs a check."
            : "Node-source connectivity and application recovery are unverified."}</dd>
        </div>
        <div>
          <dt>What to check next</dt>
          <dd>{policySupported
            ? "Review the GKE rule for this destination. After an approved fix, retry the same request from the affected Pod."
            : "Check which GKE network rule applied to this destination when the request failed."}</dd>
        </div>
      </dl>
      <p className="rca-summary-change"><strong>What started it</strong> The change that led to the failure is still unknown.</p>
      {comparison && <NetworkTrafficDiagram comparison={comparison} />}
      <details className="rca-disclosure">
        <summary>Open technical RCA</summary>
        <NetworkInvestigationReport finding={finding} comparison={comparison} environment={environment} />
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
