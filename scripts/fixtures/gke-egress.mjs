import { randomBytes } from "node:crypto";

const source = "10.52.4.17";
const node = "10.10.0.14";
const destination = "198.51.100.23";
const scope = {
  "k8s.cluster.uid": "fixture-cluster",
  "k8s.namespace.name": "fixture-namespace",
  "k8s.node.name": "fixture-node",
};
const endpoint = { "network.transport": "tcp", "destination.address": destination, "destination.port": 443 };
const attribute = (key, value) => ({
  key, value: typeof value === "number" ? { intValue: String(value) }
    : typeof value === "boolean" ? { boolValue: value } : { stringValue: value },
});

export function gkeEgressFixture(mode = "STANDARD") {
  const now = Date.now() - 3000;
  const timestamp = offset => (BigInt(now + offset) * 1_000_000n).toString();
  const spans = [];
  const logs = [];
  const resource = { attributes: [attribute("service.name", "checkout"), attribute("deployment.environment", "lab")] };
  const toAttrs = attrs => Object.entries(attrs).map(([key, value]) => attribute(key, value));

  function record(name, body, attrs, offset, traceId, spanId) {
    logs.push({
      ...(traceId && { traceId, spanId }),
      timeUnixNano: timestamp(offset), severityNumber: 9,
      body: { stringValue: body },
      attributes: toAttrs({ "event.name": name, "signaldeck.network.source_ref": "fixture:" + name + ":" + offset, ...attrs }),
    });
  }

  function attempt(offset, sourcePort, translate) {
    const observedSource = translate ? node : source;
    // The policy simulator admits only the node primary subnet.
    const accepted = observedSource.startsWith("10.10.0.");
    const traceId = randomBytes(16).toString("hex");
    const parent = randomBytes(8).toString("hex");
    const child = randomBytes(8).toString("hex");
    const flow = {
      ...scope, ...endpoint,
      "source.address": observedSource, "source.port": sourcePort,
    };
    spans.push({
      traceId, spanId: parent, kind: 2, name: "POST /checkout",
      startTimeUnixNano: timestamp(offset), endTimeUnixNano: timestamp(offset + (accepted ? 20 : 700)),
      attributes: toAttrs({ "http.response.status_code": accepted ? 200 : 500, "http.route": "/checkout",
        "http.request.method": "POST" }),
    }, {
      traceId, spanId: child, parentSpanId: parent, kind: 3, name: "Connect payments",
      startTimeUnixNano: timestamp(offset + 1), endTimeUnixNano: timestamp(offset + (accepted ? 18 : 680)),
      ...(accepted ? {} : { status: { code: 2 } }),
      attributes: toAttrs({ "server.address": "payments", ...endpoint }),
    });
    record("signaldeck.network.egress_probe", "TCP probe observation", {
      ...flow, "k8s.pod.uid": "fixture-pod",
      "k8s.pod.ip": source, "k8s.node.ip": node,
      "network.probe.result": accepted ? "connected" : "timeout",
    }, offset + 15, traceId, child);
    record("signaldeck.network.firewall_decision", "Firewall flow observation", {
      ...flow, "network.firewall.verdict": accepted ? "ALLOW" : "DENY", "network.firewall.allowed_source_cidr": "10.10.0.0/24",
    }, offset + 30);
    return { traceId, accepted };
  }

  record("signaldeck.gke.snat_snapshot", "GKE configuration observation", {
    ...scope, "gcp.gke.cluster.mode": mode,
    ...(mode === "AUTOPILOT"
      ? { "gcp.gke.egress_nat.action": "NoSNAT", "gcp.gke.egress_nat.destination_cidr": "198.51.100.23/32" }
      : { "gcp.gke.default_snat.enabled": false, "gcp.gke.ip_masq_agent.present": false }),
  }, 0);
  const failure = attempt(10, 41501, false);
  const control = attempt(900, 41502, true);
  return {
    traces: { resourceSpans: [{ resource, scopeSpans: [{ spans }] }] },
    logs: { resourceLogs: [{ resource, scopeLogs: [{ logRecords: logs }] }] },
    simulated: { failureAccepted: failure.accepted, controlAccepted: control.accepted, failureId: failure.traceId, controlId: control.traceId },
  };
}

export function rawGkeEgressFixture() {
  const fixture = gkeEgressFixture("AUTOPILOT");
  const [policy, failedProbe, , controlProbe] = fixture.logs.resourceLogs[0].scopeLogs[0].logRecords;
  const receiver = { project: "fixture-project", instance: "fixture-destination", zone: "us-central1-a" };
  const toIso = nanos => new Date(Number(BigInt(nanos) / 1_000_000n)).toISOString();
  const attempt = probe => {
    const value = key => Object.values(probe.attributes.find(attr => attr.key === key).value)[0];
    return {
      traceId: probe.traceId, spanId: probe.spanId, at: toIso(probe.timeUnixNano),
      cluster: value("k8s.cluster.uid"), node: value("k8s.node.name"), podUid: value("k8s.pod.uid"),
      namespace: value("k8s.namespace.name"), service: "checkout", environment: "lab",
      podIp: value("k8s.pod.ip"), nodeIp: value("k8s.node.ip"),
      sourcePort: Number(value("source.port")), destIp: value("destination.address"),
      destPort: Number(value("destination.port")), result: value("network.probe.result"),
    };
  };
  const failed = attempt(failedProbe);
  const control = attempt(controlProbe);
  const log = (probe, source, action) => ({
    logName: `projects/${receiver.project}/logs/compute.googleapis.com%2Ffirewall`,
    insertId: "fixture-firewall-" + action.toLowerCase(),
    timestamp: probe.at,
    jsonPayload: {
      connection: { src_ip: source, src_port: probe.sourcePort, dest_ip: probe.destIp, dest_port: probe.destPort, protocol: 6 },
      disposition: action === "DENY" ? "DENIED" : "ALLOWED",
      instance: { project_id: receiver.project, vm_name: receiver.instance, zone: receiver.zone },
      rule_details: {
        direction: "ingress", action, reference: "network:fixture/firewall:fixture-" + action.toLowerCase(),
        source_range: [action === "DENY" ? "0.0.0.0/0" : "10.10.0.0/24"],
      },
    },
  });
  return {
    traces: fixture.traces,
    attempts: { receiver, failed, control },
    entries: [log(failed, failed.podIp, "DENY"), log(control, control.nodeIp, "ALLOW")],
    snapshot: { autopilot: true, cluster: failed.cluster, capturedAt: toIso(policy.timeUnixNano), policies: [{
      metadata: { name: "default", uid: "fixture-nat-policy", resourceVersion: "42" },
      spec: { action: "NoSNAT", destinations: [{ cidr: "198.51.100.23/32" }] },
    }] },
  };
}

export function sharedVpcEgressFixture() {
  const fixture = rawGkeEgressFixture();
  const vpc = { project: "fixture-network-host", name: "shared-services", subnet: "database-subnet" };
  fixture.attempts.workload = { project: "fixture-workload", location: "us-central1", cluster: "gke-services" };
  fixture.attempts.receiver.project = "fixture-data";
  for (const entry of fixture.entries) {
    entry.logName = `projects/${vpc.project}/logs/compute.googleapis.com%2Ffirewall`;
    entry.jsonPayload.instance.project_id = fixture.attempts.receiver.project;
    entry.jsonPayload.vpc = { project_id: vpc.project, vpc_name: vpc.name, subnetwork_name: vpc.subnet };
  }
  return { ...fixture, vpc };
}
