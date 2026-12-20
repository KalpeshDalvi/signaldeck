import type { ArchivedEvidence, ArchivedInvestigation } from "./investigation-archive";
import type { ProjectIncident } from "./project-history";

export type EvidenceStep = {
  id: "impact" | "failure" | "change" | "recovery";
  label: string;
  title: string;
  state: string;
  tone: "info" | "critical" | "warning" | "healthy";
  description: string;
  recordIds: string[];
};

const changeTypes = new Set(["k8s_audit", "deployment", "deployment_change", "audit_log", "cloud_run_audit"]);

export function investigationSteps(record: ArchivedInvestigation, evidence: ArchivedEvidence[]): EvidenceStep[] {
  const changes: ArchivedEvidence[] = [];
  const recovery: ArchivedEvidence[] = [];
  const signals: ArchivedEvidence[] = [];
  for (const item of evidence) {
    if (changeTypes.has(item.source_type)) changes.push(item);
    else if (item.source_type === "endpoint_probe" && item.payload.diagnostic === "healthy") recovery.push(item);
    else signals.push(item);
  }

  const failedCheck = signals.find(item => item.source_type === "endpoint_probe");
  const status = failedCheck?.payload.status_code;
  const impactTitle = failedCheck
    ? typeof status === "number" ? `Public check returned HTTP ${status}` : "Public endpoint check failed"
    : record.impacted_service ?? "Affected workload unknown";
  const recoveryConfirmed = Boolean(record.restored_at);
  const steps: EvidenceStep[] = [
    {
      id: "impact", label: "Impact", title: impactTitle, state: signals.length ? "Observed" : "Evidence pending",
      tone: signals.length ? "info" : "warning",
      description: failedCheck ? "Impact observed from the configured public probe." : "Affected workload and archived failure signals.",
      recordIds: (failedCheck ? [failedCheck] : signals.slice(0, 1)).map(item => item.id),
    },
    {
      id: "failure", label: "Failure", title: record.verified_mechanism ? "Mechanism identified" : "Cause under investigation",
      state: record.verified_mechanism ? "Verified mechanism" : "Unverified mechanism", tone: "critical",
      description: record.verified_mechanism ?? record.hypothesis ?? "Review the available records for failure signals.",
      recordIds: signals.map(item => item.id),
    },
  ];
  if (changes.length || record.initiating_change) steps.push({
    id: "change", label: "Change", title: record.initiating_change ? "Initiating change recorded" : "Change records available",
    state: record.initiating_change ? "Recorded" : "Causal link unverified", tone: "warning",
    description: record.initiating_change ?? "The archived change records can be reviewed for a connection to the failure.",
    recordIds: changes.map(item => item.id),
  });
  steps.push({
    id: "recovery", label: "Recovery", title: recoveryConfirmed ? "Recovery confirmed" :
      record.status === "resolved" ? "Resolution recorded" : "Recovery check pending",
    state: recoveryConfirmed ? "Validated" : "Validation pending", tone: recoveryConfirmed ? "healthy" : "info",
    description: recoveryConfirmed ? "The monitor recorded a successful recovery check." :
      record.verification_plan ?? "A successful recovery check has yet to be recorded in this investigation.",
    recordIds: recovery.map(item => item.id),
  });
  return steps;
}

const severityOrder = { "SEV-1": 0, "SEV-2": 1, "SEV-3": 2 };

export function prioritizeProjectIncidents(incidents: readonly ProjectIncident[]) {
  return incidents.filter(incident => incident.status !== "resolved").sort((left, right) =>
    (severityOrder[left.severity] ?? 3) - (severityOrder[right.severity] ?? 3) ||
    Date.parse(right.updated_at) - Date.parse(left.updated_at));
}
