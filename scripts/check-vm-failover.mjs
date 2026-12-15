import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { analyzeVmFailover, validateVmFailoverTarget } from "./vm-failover-evidence.mjs";

export function probeVmPath({ pathId, clientAddress, endpoint }, timeout = 4500) {
  const requestId = randomBytes(16).toString("hex");
  const startedAt = new Date().toISOString();
  const transport = endpoint.protocol === "https" ? https : http;
  return new Promise(resolve => {
    let socket;
    let sourcePort;
    let tcpConnected = false;
    let finished = false;
    const finish = (outcome, status = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      resolve({
        pathId, clientAddress, endpoint, requestId, startedAt, finishedAt: new Date().toISOString(),
        sourcePort: sourcePort ?? socket?.localPort ?? null, outcome, status,
      });
    };
    const deadline = setTimeout(() => {
      finish(tcpConnected ? "response_timeout" : "connect_timeout");
      req.destroy();
    }, timeout);
    const req = transport.get({
      hostname: endpoint.address, port: endpoint.port, path: endpoint.path, localAddress: clientAddress,
      agent: false, ...(endpoint.protocol === "https" ? { servername: endpoint.host } : {}),
      headers: { Host: endpoint.host, "X-Request-ID": requestId },
    }, response => {
      let bytes = 0;
      response.on("data", chunk => {
        bytes += chunk.length;
        if (bytes <= 32_768) return;
        finish("response_limit");
        response.destroy();
      });
      response.on("end", () => finish("http_response", response.statusCode));
      response.on("error", () => finish("connection_error"));
      response.on("aborted", () => finish("connection_error"));
    });
    req.on("socket", value => {
      socket = value;
      socket.once("connect", () => {
        tcpConnected = true;
        sourcePort = socket.localPort;
      });
    });
    req.on("error", () => finish("connection_error"));
  });
}

async function readJson(path) {
  const { size } = await stat(path);
  if (size > 2 * 1024 * 1024) throw new Error("VM failover input exceeds 2 MiB");
  return JSON.parse(await readFile(path, "utf8"));
}

async function readCloudLogs(project, terms) {
  try {
    const { stdout } = await promisify(execFile)("gcloud", [
      "logging", "read", terms.join(" AND "), "--project=" + project, "--quiet",
      "--freshness=7d", "--limit=201", "--format=json",
    ], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
    const entries = JSON.parse(stdout);
    if (!Array.isArray(entries) || entries.length > 200) throw new Error("Log result is out of bounds");
    return entries;
  } catch {
    throw new Error(`Could not read complete VM failover logs for ${project}`);
  }
}

function logWindow(from, to, before = 2000, after = 2000) {
  return [
    `timestamp >= "${new Date(Date.parse(from) - before).toISOString()}"`,
    `timestamp <= "${new Date(Date.parse(to) + after).toISOString()}"`,
  ];
}

export async function collectVmFailover(config, failed, recovery, readLogs = readCloudLogs) {
  analyzeVmFailover(config, { failed, recovery });
  const queries = [];
  function vmQueries(kind, vms, log, terms) {
    for (const project of new Set(vms.map(vm => vm.project))) {
      const reporters = vms.filter(vm => vm.project === project).map(vm =>
        `(resource.labels.instance_id="${vm.instanceId}" AND resource.labels.zone="${vm.zone}")`);
      queries.push({ kind, project, terms: [
        `log_id("${log}")`, 'resource.type="gce_instance"', `resource.labels.project_id="${project}"`,
        `(${reporters.join(" OR ")})`, ...terms,
      ] });
    }
  }
  if (config.loadBalancerType === "internal-passthrough" && failed.outcome === "connect_timeout" &&
      Number.isInteger(failed.sourcePort) && failed.sourcePort > 0 && failed.sourcePort <= 65535) {
    const project = config.network.hostProject;
    const reporters = config.proxies.map(vm =>
      `(jsonPayload.instance.project_id="${vm.project}" AND jsonPayload.instance.zone="${vm.zone}" AND jsonPayload.instance.vm_name="${vm.name}")`);
    queries.push({ kind: "firewall", project, terms: [
      'log_id("compute.googleapis.com/firewall")', `jsonPayload.vpc.project_id="${project}"`,
      `jsonPayload.vpc.vpc_name="${config.network.name}"`,
      `(${reporters.join(" OR ")})`, 'jsonPayload.connection.protocol=6',
      `jsonPayload.connection.src_ip="${failed.clientAddress}"`, `jsonPayload.connection.src_port=${failed.sourcePort}`,
      `jsonPayload.connection.dest_ip="${failed.endpoint.address}"`, `jsonPayload.connection.dest_port=${failed.endpoint.port}`,
      ...logWindow(failed.startedAt, failed.finishedAt),
    ] });
  }
  vmQueries("computeAudit", config.eastInstances, "cloudaudit.googleapis.com/activity", [
    'protoPayload.serviceName="compute.googleapis.com"',
    '(protoPayload.methodName="v1.compute.instances.stop" OR protoPayload.methodName="v1.compute.instances.start" OR protoPayload.methodName="v1.compute.instances.reset")',
    ...logWindow(failed.startedAt, failed.startedAt, 15 * 60_000, 0),
  ]);
  if (recovery) {
    vmQueries("nginx", config.proxies, "signaldeck-nginx-access", [
      `jsonPayload.client_request_id="${recovery.requestId}"`, ...logWindow(recovery.startedAt, recovery.finishedAt),
    ]);
  }
  if (queries.length > 10) throw new Error("The VM failover check exceeds its project read limit");
  const evidence = { failed, recovery, firewall: [], computeAudit: [], nginx: [] };
  for (const {kind, project, terms} of queries) evidence[kind].push(...await readLogs(project, terms));
  return analyzeVmFailover(config, evidence);
}

async function main() {
  const [command, config, evidence, ...extra] = process.argv.slice(2);
  if (command === "probe" && config && !evidence) {
    console.log(JSON.stringify(await probeVmPath(validateVmFailoverTarget(await readJson(config))), null, 2));
  } else if (command === "analyze" && config && evidence && !extra.length) {
    const args = await Promise.all([readJson(config), readJson(evidence)]);
    console.log(JSON.stringify(analyzeVmFailover(...args), null, 2));
  } else if (command === "collect" && config && evidence && extra.length <= 1) {
    const [scope, failed, recovery] = await Promise.all([readJson(config), readJson(evidence),
      extra[0] ? readJson(extra[0]) : undefined]);
    console.log(JSON.stringify(await collectVmFailover(scope, failed, recovery), null, 2));
  } else {
    throw new Error("Usage: node scripts/check-vm-failover.mjs probe CONFIG_JSON | analyze CONFIG_JSON EVIDENCE_JSON | collect CONFIG_JSON FAILED_JSON [RECOVERY_JSON]");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof SyntaxError ? "Invalid JSON in VM failover input" : error.message);
    process.exitCode = 1;
  }
}
