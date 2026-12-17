import { isIPv4 } from "node:net";
import type { RootCauseInvestigation } from "./root-cause-investigation";
import type { TelemetryRecord } from "./telemetry";

const WINDOW_MS = 5 * 60_000;
const FLOW_WINDOW_MS = 10_000;
const sharedVpcKeys = ["gcp.gke.workload_project", "gcp.network.host_project", "gcp.network.name", "gcp.network.destination_project"];

type Observation = TelemetryRecord & { id: string };
type Flow = { source: string; sourcePort: number; destination: string; destinationPort: number };

function observations(records: TelemetryRecord[], name: string, origin: string): Observation[] {
  return records.filter((record): record is Observation =>
    record.signal_type === "log" && record.attributes["event.name"] === name &&
    record.attributes["signaldeck.network.verified_origin"] === origin &&
    typeof record.attributes["signaldeck.network.source_ref"] === "string" &&
    Boolean(record.id) && Number.isFinite(Date.parse(record.observed_at)),
  );
}

function ip(value: unknown) {
  return typeof value === "string" && isIPv4(value) ? value : null;
}

function port(value: unknown) {
  const n = typeof value === "number" || (typeof value === "string" && /^\d{1,5}$/.test(value))
    ? Number(value) : 0;
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function flow(record: Observation): Flow | null {
  const attrs = record.attributes;
  const source = ip(attrs["source.address"]);
  const sourcePort = port(attrs["source.port"]);
  const destination = ip(attrs["destination.address"]);
  const destinationPort = port(attrs["destination.port"]);
  if (attrs["network.transport"] !== "tcp" || !source || !sourcePort || !destination || !destinationPort) return null;
  return { source, sourcePort, destination, destinationPort };
}

function contains(cidr: string, address: string) {
  const [base, prefix, ...extra] = cidr.split("/");
  if (extra.length || !isIPv4(base) || !prefix || !/^(0|[1-9]|[12][0-9]|3[0-2])$/.test(prefix)) return null;
  const width = Number(prefix);
  const numeric = (value: string) => value.split(".").reduce((total, octet) => total * 256 + Number(octet), 0);
  return width === 0 || (numeric(base) >>> (32 - width)) === (numeric(address) >>> (32 - width));
}

function sameWorkspaceAndEnvironment(a: TelemetryRecord, b: TelemetryRecord) {
  return a.workspace_id === b.workspace_id && a.environment === b.environment;
}

function sameNode(a: Observation, b: Observation) {
  return sameWorkspaceAndEnvironment(a, b) &&
    ["k8s.cluster.uid", "k8s.node.name"].every(key =>
      typeof a.attributes[key] === "string" && a.attributes[key] !== "" && a.attributes[key] === b.attributes[key],
    );
}

function near(a: TelemetryRecord, b: TelemetryRecord, window: number) {
  return Math.abs(Date.parse(a.observed_at) - Date.parse(b.observed_at)) <= window;
}

function sameSharedVpc(a: Observation, b: Observation) {
  return sharedVpcKeys.every(key => a.attributes[key] === b.attributes[key]);
}

function sharedVpc(record: Observation): RootCauseInvestigation["sharedVpc"] {
  const [workloadProject, hostProject, network, destinationProject] = sharedVpcKeys.map(key => record.attributes[key]);
  if (typeof workloadProject === "string" && typeof hostProject === "string" &&
      typeof network === "string" && typeof destinationProject === "string") {
    return { workloadProject, hostProject, network, destinationProject };
  }
}

function firewallDecision(decisions: Observation[], probe: Observation, tuple: Flow, verdict: string) {
  const matching = decisions.filter(decision => {
    if (!sameNode(probe, decision) || !sameSharedVpc(probe, decision) || !near(probe, decision, FLOW_WINDOW_MS)) return false;
    const candidate = flow(decision);
    return candidate?.source === tuple.source && candidate.sourcePort === tuple.sourcePort &&
      candidate.destination === tuple.destination && candidate.destinationPort === tuple.destinationPort;
  });
  const first = matching[0];
  return first && matching.every(record => record.attributes["network.firewall.verdict"] === verdict &&
    firewallRule(record) === firewallRule(first) &&
    (verdict === "DENY" ||
      record.attributes["network.firewall.allowed_source_cidr"] === first.attributes["network.firewall.allowed_source_cidr"]))
    ? first : null;
}

function firewallRule(record: Observation) {
  const name = record.attributes["gcp.firewall.rule"];
  return typeof name === "string" && name ? name : undefined;
}

function evidence(record: Observation, message: string) {
  return { id: record.id, time: record.observed_at, service: record.service_name, traceId: record.trace_id, message, upstreamRef: String(record.attributes["signaldeck.network.source_ref"] ?? "") || undefined };
}

export function investigateGkeEgress(
  records: TelemetryRecord[],
  failures: TelemetryRecord[],
): RootCauseInvestigation | null {
  const probes = observations(records, "signaldeck.network.egress_probe", "instrumented_probe");
  if (!probes.length) return null;
  const decisions = observations(records, "signaldeck.network.firewall_decision", "gcp_firewall_log");
  const snapshots = observations(records, "signaldeck.gke.snat_snapshot", "gke_policy_read");

  let deniedFlow: RootCauseInvestigation | null = null;
  for (const failed of probes) {
    const attrs = failed.attributes;
    const pod = ip(attrs["k8s.pod.ip"]);
    const node = ip(attrs["k8s.node.ip"]);
    const podUid = attrs["k8s.pod.uid"];
    const failedFlow = flow(failed);
    if (attrs["network.probe.result"] !== "timeout" || !failed.trace_id || !pod || !node || pod === node ||
        typeof podUid !== "string" || !podUid || !failedFlow || failedFlow.source !== pod) continue;
    const failedTrace = failures.find(trace => trace.id && trace.trace_id === failed.trace_id &&
      trace.span_id === failed.span_id && trace.service_name === failed.service_name &&
      String(trace.attributes["otel.span.kind"]) === "3" && sameWorkspaceAndEnvironment(trace, failed) &&
      trace.attributes["destination.address"] === failedFlow.destination &&
      port(trace.attributes["destination.port"]) === failedFlow.destinationPort && near(trace, failed, FLOW_WINDOW_MS));
    if (!failedTrace?.id) continue;

    const denied = firewallDecision(decisions, failed, failedFlow, "DENY");
    if (!denied) continue;
    const legacyDenyRange = denied.attributes["network.firewall.allowed_source_cidr"];
    if (legacyDenyRange === undefined && firewallRule(denied) && !deniedFlow) {
      const endpoint = `${failedFlow.destination}:${failedFlow.destinationPort}`;
      deniedFlow = {
        source: "Network observations",
        conclusion: "firewall_denied",
        sharedVpc: sharedVpc(denied),
        initiatingChange: "Unverified",
        cause: "Destination firewall denied Pod traffic",
        mechanism: `The failed dependency connection to ${endpoint} reached the destination firewall from Pod IP ${pod}. The firewall denied that TCP flow.`,
        recovery: "Check the recorded ingress rule and the approved source range before making a change.",
        permanentFix: "Review the effective GKE egress source policy and intended firewall access for this destination.",
        prevention: "Check the observed egress source after changes to GKE network policy or firewall rules.",
        validation: "Retry the affected Pod request and verify the destination firewall allows the expected source.",
        evidence: [
          evidence({ ...failedTrace, id: failedTrace.id }, "Failed dependency span matched by trace, span, and destination."),
          evidence(failed, "Instrumented Pod connection timed out."),
          evidence(denied, "Destination ingress firewall denied the same TCP flow."),
        ],
        limitations: "The node-source control, effective masquerading policy and initiating change remain unverified.",
      };
    }
    for (const control of probes) {
      const elapsed = Date.parse(control.observed_at) - Date.parse(failed.observed_at);
      if (control.attributes["network.probe.result"] !== "connected" ||
          !(elapsed > 0 && elapsed <= WINDOW_MS) || !control.trace_id || control.trace_id === failed.trace_id ||
          control.service_name !== failed.service_name || !sameNode(failed, control) || !sameSharedVpc(failed, control) ||
          control.attributes["k8s.pod.uid"] !== podUid ||
          control.attributes["k8s.pod.ip"] !== pod || control.attributes["k8s.node.ip"] !== node) continue;
      const controlFlow = flow(control);
      if (!controlFlow || controlFlow.source !== node ||
          controlFlow.destination !== failedFlow.destination || controlFlow.destinationPort !== failedFlow.destinationPort) continue;
      const allowed = firewallDecision(decisions, control, controlFlow, "ALLOW");
      const cidr = allowed?.attributes["network.firewall.allowed_source_cidr"];
      if (!allowed || typeof cidr !== "string" || contains(cidr, pod) !== false || contains(cidr, node) !== true ||
          (legacyDenyRange !== undefined && legacyDenyRange !== cidr)) continue;
      const controlSpan = records.find(trace => trace.signal_type === "trace" && trace.trace_id === control.trace_id &&
        trace.span_id === control.span_id && trace.service_name === control.service_name &&
        sameWorkspaceAndEnvironment(trace, control) && near(trace, control, FLOW_WINDOW_MS) &&
        trace.severity !== "ERROR" && trace.attributes["destination.address"] === controlFlow.destination &&
        port(trace.attributes["destination.port"]) === controlFlow.destinationPort);
      const application = (span: TelemetryRecord, comparison: TelemetryRecord) => records.find(trace =>
        trace.signal_type === "trace" && trace.trace_id === span.trace_id && trace.span_id === span.parent_span_id &&
        trace.service_name === span.service_name && sameWorkspaceAndEnvironment(trace, span) &&
        near(trace, comparison, FLOW_WINDOW_MS) && String(trace.attributes["otel.span.kind"]) === "2");
      const original = application(failedTrace, failed);
      const subsequent = controlSpan && application(controlSpan, control);
      const route = original?.attributes["http.route"];
      const method = original?.attributes["http.request.method"];
      const applicationRecovered = Boolean(typeof route === "string" && route && typeof method === "string" && method &&
        original && (original.status_code ?? 0) >= 500 && subsequent &&
        subsequent.attributes["http.route"] === route && subsequent.attributes["http.request.method"] === method &&
        (subsequent.status_code ?? 0) >= 200 && (subsequent.status_code ?? Infinity) < 300);

      const candidates = snapshots.filter(item => sameNode(failed, item) && near(failed, item, WINDOW_MS) &&
        Date.parse(item.observed_at) <= Date.parse(failed.observed_at))
        .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at));
      const latest = candidates[0];
      const snapshot = latest && candidates
        .filter(item => item.observed_at === latest.observed_at)
        .every(item => ["gcp.gke.cluster.mode", "gcp.gke.egress_nat.action", "gcp.gke.egress_nat.destination_cidr",
          "gcp.gke.default_snat.enabled", "gcp.gke.ip_masq_agent.present"]
          .every(key => item.attributes[key] === latest.attributes[key])) ? latest : undefined;
      const policy = snapshot?.attributes;
      const noSnatRange = policy?.["gcp.gke.egress_nat.destination_cidr"];
      const disabledStandardSnat = policy?.["gcp.gke.cluster.mode"] === "STANDARD" &&
        policy["gcp.gke.default_snat.enabled"] === false && policy["gcp.gke.ip_masq_agent.present"] === false;
      const autopilotNoSnat = policy?.["gcp.gke.cluster.mode"] === "AUTOPILOT" &&
        policy["gcp.gke.egress_nat.action"] === "NoSNAT" &&
        typeof noSnatRange === "string" && contains(noSnatRange, failedFlow.destination) === true;
      const configurationFinding = disabledStandardSnat
        ? "GKE Standard had default SNAT disabled and no IP masquerade agent at failure time."
        : autopilotNoSnat ? "The GKE Autopilot NoSNAT policy preserved the Pod source for this destination." : null;
      const verifiedPolicy = snapshot && configurationFinding
        ? autopilotNoSnat && typeof noSnatRange === "string"
          ? { evidenceId: snapshot.id, mode: "autopilot" as const, destinationRange: noSnatRange }
          : { evidenceId: snapshot.id, mode: "standard" as const }
        : undefined;
      const endpoint = `${failedFlow.destination}:${failedFlow.destinationPort}`;
      const sources = [
        evidence({ ...failedTrace, id: failedTrace.id }, "Failed dependency span matched by trace, span, and destination."),
        evidence(failed, `The probe timed out. The observed source was Pod IP ${pod} for ${endpoint}.`),
        evidence(denied, `The firewall denied Pod source ${pod}. The allow rule matched by the control listed source range ${cidr}.`),
        evidence(control, `The same Pod reached ${endpoint} when the observed source was node IP ${node}.`),
        evidence(allowed, `Firewall allowed node IP ${node} within ${cidr}.`),
      ];
      if (snapshot && configurationFinding) sources.push(evidence(snapshot, configurationFinding));
      if (applicationRecovered && original?.id && subsequent?.id) {
        sources.push(evidence({ ...original, id: original.id }, "The original application operation failed."));
        sources.push(evidence({ ...subsequent, id: subsequent.id }, "The same application operation succeeded with the node-source control."));
      }

      return {
        source: "Network observations",
        conclusion: configurationFinding ? "policy_corroborated" : "firewall_mismatch",
        sharedVpc: sharedVpc(denied),
        initiatingChange: "Unverified",
        applicationControlPassed: applicationRecovered,
        networkComparison: {
          destination: endpoint,
          allowedSourceRange: cidr,
          operation: typeof route === "string" && route && typeof method === "string" && method ? `${method} ${route}` : undefined,
          failedSpanId: failedTrace.id,
          failed: {
            sourceIp: pod,
            sourcePort: failedFlow.sourcePort,
            probeEvidenceId: failed.id,
            firewallEvidenceId: denied.id,
            firewallRule: firewallRule(denied),
            application: applicationRecovered && original?.id && original.status_code
              ? { status: original.status_code, evidenceId: original.id } : undefined,
          },
          control: {
            sourceIp: node,
            sourcePort: controlFlow.sourcePort,
            probeEvidenceId: control.id,
            firewallEvidenceId: allowed.id,
            firewallRule: firewallRule(allowed),
            application: applicationRecovered && subsequent?.id && subsequent.status_code
              ? { status: subsequent.status_code, evidenceId: subsequent.id } : undefined,
          },
          policy: verifiedPolicy,
        },
        cause: configurationFinding ? "GKE Pod traffic lacked IP masquerading" : "Pod egress source outside the firewall allowlist",
        mechanism: `The failed flow reached the firewall with Pod source ${pod}, outside ${cidr}. The same endpoint accepted the node-source control from ${node}.` +
          (configurationFinding ? " " + configurationFinding : ""),
        recovery: "Repeat the controlled Pod and node-source probes before making a network change.",
        permanentFix: configurationFinding
          ? "Review and restore node-source masquerading for the affected destination while preserving the approved firewall source range."
          : "Inspect effective GKE SNAT policy for the destination before selecting a fix.",
        prevention: "Check the observed egress source against the approved firewall range after GKE network policy changes.",
        validation: "Repeat the affected Pod request. Confirm the firewall sees an allowed source, the TCP connection succeeds, and the application operation recovers.",
        evidence: sources,
        limitations: configurationFinding
          ? "These observations support the failure mechanism for this endpoint. The change or actor that established the configuration remains unverified."
          : "The source mismatch is observed. The configuration or change that preserved the Pod source remains unverified.",
      };
    }
  }
  return deniedFlow;
}
