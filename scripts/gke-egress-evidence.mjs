import { isIPv4 } from "node:net";

const FLOW_MS = 10_000;
const POLICY_MS = 300_000;
const token = value => typeof value === "string" && /^[A-Za-z0-9_.:/@-]{1,180}$/.test(value);
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;
const traceId = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);
const spanId = value => typeof value === "string" && /^[a-f0-9]{16}$/.test(value) && !/^0+$/.test(value);
const validTime = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
  && Number.isFinite(Date.parse(value));
export const validGcpName = value => typeof value === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(value);

function cidrContains(cidr, ip) {
  if (typeof cidr !== "string" || !isIPv4(ip)) return null;
  const [base, prefix, ...rest] = cidr.split("/");
  if (rest.length || !isIPv4(base) || !/^(0|[1-9]|[12][0-9]|3[0-2])$/.test(prefix)) return null;
  const number = value => value.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
  const shift = 32 - Number(prefix);
  return shift === 32 || number(base) >>> shift === number(ip) >>> shift;
}

export function validateAttempts(input) {
  const { failed, control, receiver, workload } = input ?? {};
  if (![receiver?.project, receiver?.instance, receiver?.zone].every(validGcpName) ||
      (receiver.vpc !== undefined && ![receiver.vpc?.project, receiver.vpc?.name, receiver.vpc?.subnet].every(validGcpName))) {
    throw new Error("Invalid destination firewall scope");
  }
  if (workload !== undefined && ![workload?.project, workload?.location, workload?.cluster].every(validGcpName)) {
    throw new Error("Invalid workload project, location, or cluster");
  }
  const identity = ["cluster", "node", "podUid", "namespace", "service", "environment"];
  for (const attempt of control === undefined ? [failed] : [failed, control]) {
    if (!attempt || !identity.every(key => token(attempt[key])) ||
        ![attempt.podIp, attempt.nodeIp, attempt.destIp].every(isIPv4) || attempt.podIp === attempt.nodeIp ||
        !port(attempt.sourcePort) || !port(attempt.destPort) ||
        !traceId(attempt.traceId) || !spanId(attempt.spanId) || !validTime(attempt.at)) {
      throw new Error("Invalid instrumented TCP attempt");
    }
  }
  if (failed.result !== "timeout") throw new Error("Invalid failed TCP observation");
  if (control === undefined) return { failed, control, receiver, workload };

  const elapsed = Date.parse(control.at) - Date.parse(failed.at);
  if (![...identity, "podIp", "nodeIp", "destIp", "destPort"].every(key => failed[key] === control[key]) ||
      failed.traceId === control.traceId || control.result !== "connected" ||
      elapsed <= 0 || elapsed > POLICY_MS) throw new Error("TCP observations do not describe a comparable failed attempt and control");
  return { failed, control, receiver, workload };
}

export function firewallLogName(receiver) {
  return `projects/${receiver.vpc?.project ?? receiver.project}/logs/compute.googleapis.com%2Ffirewall`;
}

function matchesLog(entry, receiver, attempt, wireIp) {
  const payload = entry?.jsonPayload;
  const connection = payload?.connection;
  const instance = payload?.instance;
  const rule = payload?.rule_details;
  return entry?.logName === firewallLogName(receiver) &&
    token(entry.insertId) && validTime(entry.timestamp) && Math.abs(Date.parse(entry.timestamp) - Date.parse(attempt.at)) <= FLOW_MS &&
    instance?.project_id === receiver.project && instance?.zone === receiver.zone &&
    (instance?.vm_name ?? instance?.instance_name) === receiver.instance &&
    (instance?.instance_name === undefined || instance.instance_name === receiver.instance) &&
    (!receiver.vpc || (payload.vpc?.project_id === receiver.vpc.project &&
      payload.vpc.vpc_name === receiver.vpc.name && payload.vpc.subnetwork_name === receiver.vpc.subnet)) &&
    String(rule?.direction ?? "").toUpperCase() === "INGRESS" &&
    connection?.protocol === 6 && connection.src_ip === wireIp && connection.src_port === attempt.sourcePort &&
    connection.dest_ip === attempt.destIp && connection.dest_port === attempt.destPort;
}

function decision(entries, receiver, attempt, wireIp, action) {
  const matching = entries.filter(entry => matchesLog(entry, receiver, attempt, wireIp));
  const disposition = action === "ALLOW" ? "ALLOWED" : "DENIED";
  if (!matching.length || matching.some(entry =>
    entry.jsonPayload.disposition !== disposition || entry.jsonPayload.rule_details.action !== action
  )) return null;
  const signatures = new Set(matching.map(entry => JSON.stringify([
    entry.jsonPayload.rule_details.reference, entry.jsonPayload.rule_details.source_range,
  ])));
  if (signatures.size !== 1 || !token(matching[0].jsonPayload.rule_details.reference)) return null;
  return matching[0];
}

function attribute([key, value]) {
  return { key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value } };
}

function record(name, reference, message, at, attempt, attributes = {}, linked = false) {
  return {
    ...(linked ? { traceId: attempt.traceId, spanId: attempt.spanId } : {}),
    timeUnixNano: (BigInt(Date.parse(at)) * 1_000_000n).toString(), severityNumber: 9,
    body: { stringValue: message },
    attributes: Object.entries({
      "event.name": name, "signaldeck.network.source_ref": reference, "k8s.cluster.uid": attempt.cluster,
      "k8s.namespace.name": attempt.namespace, "k8s.node.name": attempt.node, ...attributes,
    }).map(attribute),
  };
}

function networkPayload(attempt, logs) {
  return { resourceLogs: [{
    resource: { attributes: Object.entries({ "service.name": attempt.service, "deployment.environment": attempt.environment }).map(attribute) },
    scopeLogs: [{ logRecords: logs }],
  }] };
}

function connectionRecords(attempt, entry, verdict, receiver, workload, cidr) {
  const connection = entry.jsonPayload.connection;
  const hostProject = receiver.vpc?.project ?? receiver.project;
  const sharedVpc = workload && receiver.vpc && (workload.project !== hostProject || receiver.project !== hostProject)
    ? {
        "gcp.gke.workload_project": workload.project,
        "gcp.network.host_project": hostProject,
        "gcp.network.name": receiver.vpc.name,
        "gcp.network.destination_project": receiver.project,
      }
    : {};
  const flow = {
    "network.transport": "tcp", "source.address": connection.src_ip, "source.port": connection.src_port,
    "destination.address": attempt.destIp, "destination.port": attempt.destPort,
    ...sharedVpc,
  };
  return [
    record("signaldeck.network.egress_probe", `otlp:${attempt.traceId}:${attempt.spanId}`,
      "Instrumented TCP attempt matched the destination firewall tuple", attempt.at, attempt, {
        ...flow, "k8s.pod.uid": attempt.podUid, "k8s.pod.ip": attempt.podIp, "k8s.node.ip": attempt.nodeIp,
        "network.probe.result": attempt.result,
      }, true),
    record("signaldeck.network.firewall_decision", `gcp-firewall:${hostProject}:${entry.insertId}`,
      "Destination ingress firewall decision", entry.timestamp, attempt, {
        ...flow, "network.firewall.verdict": verdict, "gcp.firewall.rule": entry.jsonPayload.rule_details.reference,
        ...(cidr ? { "network.firewall.allowed_source_cidr": cidr } : {}),
      }),
  ];
}

/** Transform exact destination-side firewall records and a pre-failure API snapshot into OTLP observations. */
export function buildEgressEvidence(input, entries, snapshot) {
  const { failed, control, receiver, workload } = validateAttempts(input);
  if (workload && !receiver.vpc) throw new Error("Workload evidence requires a resolved destination VPC");
  if (!Array.isArray(entries) || entries.length > 200) throw new Error("Firewall evidence result is incomplete or out of bounds");
  const denied = decision(entries, receiver, failed, failed.podIp, "DENY");
  if (!control) return denied
    ? { status: "firewall_denied", payload: networkPayload(failed, connectionRecords(failed, denied, "DENY", receiver, workload)) }
    : { status: "missing_firewall_deny", payload: null };
  const allowed = decision(entries, receiver, control, control.nodeIp, "ALLOW");
  if (!denied || !allowed) return { status: "missing_firewall_pair", payload: null };

  const ranges = allowed.jsonPayload.rule_details.source_range;
  if (!Array.isArray(ranges) || !ranges.length ||
      !ranges.every(range => cidrContains(range, failed.podIp) === false)) {
    return { status: "unverified_firewall_source_range", payload: null };
  }
  const cidr = ranges.find(range => cidrContains(range, control.nodeIp) === true);
  if (!cidr) return { status: "unverified_firewall_source_range", payload: null };

  const logs = [
    ...connectionRecords(failed, denied, "DENY", receiver, workload),
    ...connectionRecords(control, allowed, "ALLOW", receiver, workload, cidr),
  ];

  const age = validTime(snapshot?.capturedAt) ? Date.parse(failed.at) - Date.parse(snapshot.capturedAt) : -1;
  const match = snapshot?.autopilot === true && snapshot.cluster === failed.cluster &&
    age >= 0 && age <= POLICY_MS && Array.isArray(snapshot.policies)
    ? snapshot.policies.find(policy => token(policy?.metadata?.uid) && token(policy.metadata.resourceVersion) &&
      policy.spec?.action === "NoSNAT" && Array.isArray(policy.spec.destinations) &&
      policy.spec.destinations.some(({ cidr }) => cidrContains(cidr, failed.destIp) === true))
    : null;
  if (match) {
    const range = match.spec.destinations.find(({ cidr }) => cidrContains(cidr, failed.destIp) === true).cidr;
    logs.push(record("signaldeck.gke.snat_snapshot", `k8s:${match.metadata.uid}:${match.metadata.resourceVersion}`,
      "Pre-failure Autopilot EgressNATPolicy", snapshot.capturedAt, failed, {
        "gcp.gke.cluster.mode": "AUTOPILOT", "gcp.gke.egress_nat.action": "NoSNAT",
        "gcp.gke.egress_nat.destination_cidr": range,
      }));
  }
  return {
    status: match ? "policy_observed" : "firewall_pair_only",
    payload: networkPayload(failed, logs),
  };
}
