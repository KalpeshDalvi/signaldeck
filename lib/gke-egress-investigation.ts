import { isIPv4 } from "node:net";
import type { RootCauseInvestigation } from "./root-cause-investigation";
import type { TelemetryRecord } from "./telemetry";

const WINDOW_MS = 5 * 60_000;
const FLOW_WINDOW_MS = 10_000;

type Observation = TelemetryRecord & { id: string };
type Flow = { source: string; sourcePort: number; destination: string; destinationPort: number };

function observations(records: TelemetryRecord[], name: string): Observation[] {
  return records.filter((record): record is Observation =>
    record.signal_type === "log" && record.attributes["event.name"] === name &&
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

function firewallDecision(decisions: Observation[], probe: Observation, tuple: Flow, verdict: string) {
  const matching = decisions.filter(decision => {
    if (!sameNode(probe, decision) || !near(probe, decision, FLOW_WINDOW_MS)) return false;
    const candidate = flow(decision);
    return candidate?.source === tuple.source && candidate.sourcePort === tuple.sourcePort &&
      candidate.destination === tuple.destination && candidate.destinationPort === tuple.destinationPort;
  });
  return matching.length && matching.every(record => record.attributes["network.firewall.verdict"] === verdict)
    ? matching[0] : null;
}

function evidence(record: Observation, message: string) {
  return { id: record.id, time: record.observed_at, service: record.service_name, traceId: record.trace_id, message };
}

export function investigateGkeEgress(
  records: TelemetryRecord[],
  failures: TelemetryRecord[],
): RootCauseInvestigation | null {
  const probes = observations(records, "signaldeck.network.egress_probe");
  if (probes.length < 2) return null;
  const decisions = observations(records, "signaldeck.network.firewall_decision");
  const snapshots = observations(records, "signaldeck.gke.snat_snapshot");

  for (const failed of probes) {
    const attrs = failed.attributes;
    const pod = ip(attrs["k8s.pod.ip"]);
    const node = ip(attrs["k8s.node.ip"]);
    const podUid = attrs["k8s.pod.uid"];
    const failedFlow = flow(failed);
    if (attrs["network.probe.result"] !== "timeout" || !failed.trace_id || !pod || !node || pod === node ||
        typeof podUid !== "string" || !podUid || !failedFlow || failedFlow.source !== pod) continue;
    const failedTrace = failures.find(trace => trace.id && trace.trace_id === failed.trace_id &&
      trace.service_name === failed.service_name && sameWorkspaceAndEnvironment(trace, failed) &&
      near(trace, failed, FLOW_WINDOW_MS));
    if (!failedTrace?.id) continue;

    const denied = firewallDecision(decisions, failed, failedFlow, "DENY");
    const cidr = denied?.attributes["network.firewall.allowed_source_cidr"];
    if (!denied || typeof cidr !== "string" || contains(cidr, pod) !== false || contains(cidr, node) !== true) continue;

    for (const control of probes) {
      const elapsed = Date.parse(control.observed_at) - Date.parse(failed.observed_at);
      if (control.attributes["network.probe.result"] !== "connected" ||
          !(elapsed > 0 && elapsed <= WINDOW_MS) || !control.trace_id || control.trace_id === failed.trace_id ||
          control.service_name !== failed.service_name || !sameNode(failed, control) ||
          control.attributes["k8s.pod.uid"] !== podUid ||
          control.attributes["k8s.pod.ip"] !== pod || control.attributes["k8s.node.ip"] !== node) continue;
      const controlFlow = flow(control);
      if (!controlFlow || controlFlow.source !== node ||
          controlFlow.destination !== failedFlow.destination || controlFlow.destinationPort !== failedFlow.destinationPort) continue;
      const allowed = firewallDecision(decisions, control, controlFlow, "ALLOW");
      if (!allowed || allowed.attributes["network.firewall.allowed_source_cidr"] !== cidr) continue;

      const snapshot = snapshots.filter(item => sameNode(failed, item) && near(failed, item, WINDOW_MS) &&
        Date.parse(item.observed_at) <= Date.parse(failed.observed_at))
        .sort((a, b) => Date.parse(b.observed_at) - Date.parse(a.observed_at))[0];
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
      const endpoint = `${failedFlow.destination}:${failedFlow.destinationPort}`;
      const sources = [
        evidence({ ...failedTrace, id: failedTrace.id }, "Failed application trace associated with the TCP probe."),
        evidence(failed, `The probe timed out. The observed source was Pod IP ${pod} for ${endpoint}.`),
        evidence(denied, `Firewall denied ${pod}. The permitted source range was ${cidr}.`),
        evidence(control, `The same Pod reached ${endpoint} when the observed source was node IP ${node}.`),
        evidence(allowed, `Firewall allowed node IP ${node} within ${cidr}.`),
      ];
      if (snapshot && configurationFinding) sources.push(evidence(snapshot, configurationFinding));

      return {
        source: "Network observations",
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
  return null;
}
