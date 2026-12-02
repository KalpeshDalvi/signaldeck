import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { get } from "node:https";
import { promisify } from "node:util";
import { buildEgressEvidence, validateAttempts } from "./gke-egress-evidence.mjs";

const exec = promisify(execFile);
const maxBytes = 2 * 1024 * 1024;

async function gcloud(args, operation) {
  try {
    const result = await exec("gcloud", [...args, "--quiet"], { timeout: 20_000, maxBuffer: maxBytes });
    return result.stdout;
  } catch {
    throw new Error(operation + " failed. Check SDK authentication and scoped read permissions.");
  }
}

function readPolicies(endpoint, ca, accessToken) {
  const path = "/apis/networking.gke.io/v1/egressnatpolicies?limit=250";
  return new Promise((resolve, reject) => {
    const request = get(new URL(path, "https://" + endpoint), {
      ca: Buffer.from(ca, "base64"), headers: { Authorization: "Bearer " + accessToken },
      timeout: 10_000,
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error("GKE policy list returned HTTP " + response.statusCode));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > maxBytes) {
          request.destroy(new Error("GKE policy response exceeded its bound"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (data.metadata?.continue || !Array.isArray(data.items)) throw new Error("GKE policy list was incomplete");
          resolve(data.items);
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("GKE policy list timed out")));
    request.on("error", reject);
  });
}

function validName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(value);
}

async function snapshot(project, region, name) {
  if (![project, region, name].every(validName)) throw new Error("Specify a valid GCP project, region, and cluster");
  const raw = await gcloud(["container", "clusters", "describe", name, "--project=" + project, "--region=" + region,
    "--format=json(id,autopilot.enabled,endpoint,masterAuth.clusterCaCertificate)"], "Cluster metadata read");
  const cluster = JSON.parse(raw);
  if (cluster.autopilot?.enabled !== true || !cluster.id ||
      !/^[A-Za-z0-9.:-]+$/.test(cluster.endpoint ?? "") || !cluster.masterAuth?.clusterCaCertificate) {
    throw new Error("Cluster metadata does not describe a reachable Autopilot endpoint");
  }
  const accessToken = (await gcloud(["auth", "print-access-token"], "GCP SDK access token")).trim();
  const policies = await readPolicies(cluster.endpoint, cluster.masterAuth.clusterCaCertificate, accessToken);
  return {
    capturedAt: new Date().toISOString(), cluster: cluster.id, autopilot: true,
    policies: policies.map(({ metadata, spec }) => ({
      metadata: { name: metadata.name, uid: metadata.uid, resourceVersion: metadata.resourceVersion },
      spec: { action: spec.action, destinations: spec.destinations },
    })),
  };
}

async function readFirewall(input) {
  const { failed, control, receiver } = validateAttempts(input);
  const from = new Date(Date.parse(failed.at) - 10_000).toISOString();
  const to = new Date(Date.parse(control?.at ?? failed.at) + 10_000).toISOString();
  const tuple = (attempt, ip) => `(jsonPayload.connection.src_ip="${ip}" AND jsonPayload.connection.src_port=${attempt.sourcePort})`;
  const filter = [
    'log_id("compute.googleapis.com/firewall")',
    `jsonPayload.instance.project_id="${receiver.project}"`,
    `(jsonPayload.instance.vm_name="${receiver.instance}" OR jsonPayload.instance.instance_name="${receiver.instance}")`,
    `jsonPayload.instance.zone="${receiver.zone}"`,
    'jsonPayload.connection.protocol=6',
    `jsonPayload.connection.dest_ip="${failed.destIp}"`,
    `jsonPayload.connection.dest_port=${failed.destPort}`,
    `timestamp >= "${from}" AND timestamp <= "${to}"`,
    control ? `(${tuple(failed, failed.podIp)} OR ${tuple(control, control.nodeIp)})` : tuple(failed, failed.podIp),
  ].join(" AND ");
  const result = await gcloud(["logging", "read", filter, "--project=" + receiver.project, "--limit=201", "--format=json"],
    "Destination firewall log read");
  return JSON.parse(result);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === "snapshot" && args.length === 3) {
    console.log(JSON.stringify(await snapshot(...args), null, 2));
  } else if (command === "collect" && (args.length === 1 || args.length === 2)) {
    const input = JSON.parse(await readFile(args[0], "utf8"));
    const observed = args[1] ? JSON.parse(await readFile(args[1], "utf8")) : undefined;
    const result = buildEgressEvidence(input, await readFirewall(input), observed);
    console.error(result.status);
    if (result.payload) console.log(JSON.stringify(result.payload));
    else process.exitCode = 2;
  } else {
    throw new Error("Usage: node scripts/collect-gke-egress.mjs snapshot PROJECT REGION CLUSTER | collect ATTEMPTS_JSON [SNAPSHOT_JSON]");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
