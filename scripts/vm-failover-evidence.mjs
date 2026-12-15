import { isIPv4 } from "node:net";

const sourceId = value => typeof value === "string" && /^[A-Za-z0-9_.:/@-]{1,160}$/.test(value);
const name = value => typeof value === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(value);
const instanceId = value => typeof value === "string" && /^\d{1,24}$/.test(value);
const port = value => Number.isInteger(value) && value > 0 && value <= 65535;
const time = input => typeof input === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(input)
  ? Date.parse(input) : NaN;
const matched = (actual, expected) => Object.entries(expected).every(([field, value]) => actual?.[field] === value);
const successStatus = value => /^2\d{2}$/.test(String(value));

function internalIp(ip) {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function validateVmFailoverTarget(config) {
  const { pathId, clientAddress, endpoint, loadBalancerType } = config ?? {};
  if (!name(pathId) || !internalIp(clientAddress) || !internalIp(endpoint?.address) ||
      endpoint.address === clientAddress || !["http", "https"].includes(endpoint.protocol) || !port(endpoint.port) ||
      typeof endpoint.host !== "string" || !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(endpoint.host) ||
      typeof endpoint.path !== "string" || !/^\/(?!\/)[A-Za-z0-9/_.-]{0,199}$/.test(endpoint.path) ||
      endpoint.path.split("/").some(part => part === "." || part === "..") ||
      !["internal-passthrough", "internal-proxy"].includes(loadBalancerType)) {
    throw new Error("Expected one registered private IPv4 HTTP endpoint and an internal load balancer type");
  }
  const { address, protocol, host, path, port: destinationPort } = endpoint;
  return { pathId, clientAddress, endpoint: { address, protocol, host, path, port: destinationPort } };
}

function validateEvidenceScope(config) {
  const { network, proxies, eastInstances, centralUpstreams } = config;
  const validVm = vm => name(vm?.project) && name(vm.zone) && instanceId(vm.instanceId);
  const bounded = (values, validate) => Array.isArray(values) && values.length > 0 && values.length <= 100 && values.every(validate);
  if (!name(network?.hostProject) || !name(network.name) ||
      !bounded(proxies, vm => validVm(vm) && name(vm.name)) ||
      !bounded(eastInstances, validVm) ||
      !bounded(centralUpstreams, item => internalIp(item?.address) && port(item.port))) {
    throw new Error("Expected a network, NGINX VM identities, East VM identities, and Central upstream addresses");
  }
}

function validateProbe(probe, target) {
  if (!matched(probe, { pathId: target.pathId, clientAddress: target.clientAddress }) ||
      !matched(probe.endpoint, target.endpoint) ||
      !/^[0-9a-f]{32}$/.test(probe.requestId ?? "") ||
      !Number.isFinite(time(probe.startedAt)) || !Number.isFinite(time(probe.finishedAt)) ||
      time(probe.finishedAt) < time(probe.startedAt) || time(probe.finishedAt) - time(probe.startedAt) > 6000 ||
      !["http_response", "connect_timeout", "response_timeout", "connection_error", "response_limit"].includes(probe.outcome) ||
      (probe.sourcePort != null && !port(probe.sourcePort)) ||
      (probe.outcome === "http_response"
        ? !Number.isInteger(probe.status) || probe.status < 100 || probe.status > 599
        : probe.status != null)) {
    throw new Error("The probe does not match the registered client and endpoint");
  }
}

function providerRef(entry) {
  return typeof entry?.logName === "string" && /^projects\/[a-z][a-z0-9-]{0,62}\/logs\/[A-Za-z0-9_.%-]{1,100}$/.test(entry.logName) &&
    sourceId(entry.insertId)
    ? { logName: entry.logName, insertId: entry.insertId, timestamp: entry.timestamp }
    : null;
}

function findDeny(config, probe, entries) {
  if (config.loadBalancerType !== "internal-passthrough" ||
      probe.outcome !== "connect_timeout" || !port(probe.sourcePort)) return null;
  const matching = entries.filter(entry => {
    const packet = entry?.jsonPayload;
    return providerRef(entry) && entry.logName === `projects/${config.network.hostProject}/logs/compute.googleapis.com%2Ffirewall` &&
      time(entry.timestamp) >= time(probe.startedAt) - 2000 && time(entry.timestamp) <= time(probe.finishedAt) + 2000 &&
      matched(packet?.vpc, { project_id: config.network.hostProject, vpc_name: config.network.name }) &&
      config.proxies.some(vm => matched(packet?.instance, { project_id: vm.project, zone: vm.zone, vm_name: vm.name })) &&
      matched(packet.connection, {
        protocol: 6, src_ip: probe.clientAddress, src_port: probe.sourcePort,
        dest_ip: probe.endpoint.address, dest_port: probe.endpoint.port,
      });
  });
  if (!matching.length || matching.some(({ jsonPayload }) => {
    const { direction, action } = jsonPayload.rule_details ?? {};
    return jsonPayload.disposition !== "DENIED" ||
      (direction != null && String(direction).toUpperCase() !== "INGRESS") ||
      (action != null && action !== "DENY");
  })) return null;

  const rules = new Set(matching.map(entry => entry.jsonPayload.rule_details?.reference).filter(sourceId));
  const attributed = rules.size === 1 && matching.find(({ jsonPayload }) => {
    const { reference, action, direction } = jsonPayload.rule_details ?? {};
    return sourceId(reference) && action === "DENY" && String(direction).toUpperCase() === "INGRESS";
  });
  return { ...providerRef(attributed || matching[0]), rule: attributed ? attributed.jsonPayload.rule_details.reference : null };
}

function findEastStops(config, probe, entries) {
  const operations = new Set(["v1.compute.instances.stop", "v1.compute.instances.start", "v1.compute.instances.reset"]);
  return config.eastInstances.flatMap(vm => {
    const last = entries.filter(entry => providerRef(entry) &&
      entry.logName === `projects/${vm.project}/logs/cloudaudit.googleapis.com%2Factivity` &&
      entry.resource?.type === "gce_instance" &&
      matched(entry.resource.labels, { project_id: vm.project, zone: vm.zone, instance_id: vm.instanceId }) &&
      entry.protoPayload?.serviceName === "compute.googleapis.com" &&
      operations.has(entry.protoPayload.methodName) && entry.operation?.last === true &&
      (entry.protoPayload.status?.code === undefined || entry.protoPayload.status.code === 0) &&
      time(entry.timestamp) <= time(probe.startedAt) && time(entry.timestamp) >= time(probe.startedAt) - 15 * 60_000
    ).sort((a, b) => time(b.timestamp) - time(a.timestamp));
    return last[0]?.protoPayload.methodName === "v1.compute.instances.stop" &&
      !last.some(entry => time(entry.timestamp) === time(last[0].timestamp) && entry.protoPayload.methodName !== "v1.compute.instances.stop")
      ? [{ instanceId: vm.instanceId, ...providerRef(last[0]) }] : [];
  });
}

function findCentralRecovery(config, probe, entries) {
  if (probe.outcome !== "http_response" || !successStatus(probe.status)) return null;
  const matches = entries.filter(entry => providerRef(entry) && entry.resource?.type === "gce_instance" &&
    config.proxies.some(vm => entry.logName === `projects/${vm.project}/logs/signaldeck-nginx-access` &&
      matched(entry.resource.labels, { project_id: vm.project, zone: vm.zone, instance_id: vm.instanceId })) &&
    entry.jsonPayload?.client_request_id === probe.requestId &&
    time(entry.timestamp) >= time(probe.startedAt) - 2000 && time(entry.timestamp) <= time(probe.finishedAt) + 2000
  );
  if (matches.length !== 1) return null;
  const [entry] = matches;
  const payload = entry.jsonPayload;
  const addresses = typeof payload.upstream_addr === "string" ? payload.upstream_addr.split(",").map(s => s.trim()) : [];
  const statuses = String(payload.upstream_status ?? "").split(",").map(s => s.trim());
  const upstream = config.centralUpstreams.find(item => `${item.address}:${item.port}` === addresses.at(-1));
  return String(payload.status) === String(probe.status) && upstream && addresses.length === statuses.length && successStatus(statuses.at(-1))
    ? { ...providerRef(entry), upstream: { address: upstream.address, port: upstream.port } } : null;
}

export function analyzeVmFailover(config, evidence) {
  const target = validateVmFailoverTarget(config);
  validateEvidenceScope(config);
  const { failed, recovery, firewall = [], computeAudit = [], nginx = [] } = evidence ?? {};
  for (const records of [firewall, computeAudit, nginx]) {
    if (!Array.isArray(records) || records.length > 200) throw new Error("Provider evidence is incomplete or out of bounds");
  }
  validateProbe(failed, target);
  if (failed.outcome === "http_response" && successStatus(failed.status)) throw new Error("Expected a failed probe");
  let recovered = null;
  if (recovery !== undefined) {
    validateProbe(recovery, target);
    if (failed.requestId === recovery.requestId || time(recovery.startedAt) <= time(failed.finishedAt) ||
        time(recovery.startedAt) - time(failed.finishedAt) > 30 * 60_000) {
      throw new Error("Recovery requires a later request from the same client and endpoint");
    }
    recovered = findCentralRecovery(config, recovery, nginx);
  }
  const denied = findDeny(config, failed, firewall);
  return {
    pathId: target.pathId,
    failure: {
      requestId: failed.requestId, observedAt: failed.startedAt, probeOutcome: failed.outcome,
      conclusion: denied?.rule ? "firewall_denied_before_nginx" : "unverified",
      ...(denied?.rule ? {} : { limitation: denied
        ? "A matching firewall denial was observed. The ingress rule was not identified in the available records."
        : config.loadBalancerType === "internal-proxy"
          ? "A proxied connection needs a separate, verified backend-hop observation."
          : "No unique firewall denial matched the client connection." }),
      evidence: denied,
    },
    east: { completedStops: findEastStops(config, failed, computeAudit), configuredInstances: config.eastInstances.length },
    recovery: {
      requestId: recovery?.requestId ?? null,
      conclusion: recovered ? "central_upstream_confirmed" :
        recovery?.outcome === "http_response" && successStatus(recovery.status) ? "http_success_upstream_unverified" : "unverified",
      evidence: recovered,
    },
  };
}
