import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { collectVmFailover, probeVmPath } from "./check-vm-failover.mjs";
import { analyzeVmFailover, validateVmFailoverTarget } from "./vm-failover-evidence.mjs";

function fixture() {
  const config = {
    pathId: "checkout-internal", clientAddress: "10.1.1.20", loadBalancerType: "internal-passthrough",
    endpoint: { protocol: "http", host: "checkout.internal", address: "10.2.1.10", port: 80, path: "/health" },
    network: { hostProject: "fixture-network", name: "shared-vpc" },
    proxies: [{ project: "fixture-nginx", zone: "us-central1-a", name: "nginx-central", instanceId: "301" }],
    eastInstances: [{ project: "fixture-app", zone: "us-east1-a", instanceId: "701" }],
    centralUpstreams: [{ address: "10.3.1.10", port: 8080 }],
  };
  const target = validateVmFailoverTarget(config);
  const failed = {
    ...target, requestId: "1".repeat(32), sourcePort: 45000, outcome: "connect_timeout",
    startedAt: "2026-12-14T14:00:00.000Z", finishedAt: "2026-12-14T14:00:04.500Z",
  };
  const recovery = {
    ...target, requestId: "2".repeat(32), sourcePort: 45010, outcome: "http_response", status: 200,
    startedAt: "2026-12-14T14:03:00.000Z", finishedAt: "2026-12-14T14:03:00.050Z",
  };
  const firewall = {
    logName: "projects/fixture-network/logs/compute.googleapis.com%2Ffirewall",
    insertId: "original-firewall-deny", timestamp: failed.startedAt,
    jsonPayload: {
      disposition: "DENIED", rule_details: { direction: "ingress", action: "DENY", reference: "network:shared-vpc/firewall:deny" },
      vpc: { project_id: "fixture-network", vpc_name: "shared-vpc" },
      instance: { project_id: "fixture-nginx", zone: "us-central1-a", vm_name: "nginx-central" },
      connection: { protocol: 6, src_ip: config.clientAddress, src_port: failed.sourcePort,
        dest_ip: config.endpoint.address, dest_port: config.endpoint.port },
    },
  };
  const computeAudit = {
    logName: "projects/fixture-app/logs/cloudaudit.googleapis.com%2Factivity",
    insertId: "original-east-stop", timestamp: "2026-12-14T13:59:00.000Z",
    resource: { type: "gce_instance", labels: { project_id: "fixture-app", zone: "us-east1-a", instance_id: "701" } },
    operation: { last: true },
    protoPayload: { serviceName: "compute.googleapis.com", methodName: "v1.compute.instances.stop", status: { code: 0 } },
  };
  const nginx = {
    logName: "projects/fixture-nginx/logs/signaldeck-nginx-access",
    insertId: "original-nginx-central", timestamp: recovery.finishedAt,
    resource: { type: "gce_instance", labels: { project_id: "fixture-nginx", zone: "us-central1-a", instance_id: "301" } },
    jsonPayload: { client_request_id: recovery.requestId, status: 200, upstream_addr: "10.5.1.11:8080, 10.3.1.10:8080",
      upstream_status: "502, 200" },
  };
  return { config, evidence: { failed, recovery, firewall: [firewall], computeAudit: [computeAudit], nginx: [nginx] } };
}

test("separates stopped East VMs, an exact ingress deny before NGINX, and a proven Central response", () => {
  const { config, evidence } = fixture();
  const output = analyzeVmFailover(config, evidence);
  assert.equal(output.failure.conclusion, "firewall_denied_before_nginx");
  assert.equal(output.failure.evidence.insertId, "original-firewall-deny");
  assert.equal(output.east.completedStops[0].insertId, "original-east-stop");
  assert.equal(output.recovery.conclusion, "central_upstream_confirmed");
  assert.equal(output.recovery.evidence.insertId, "original-nginx-central");
});

test("does not claim the blocked hop from missing, ambiguous, or out-of-scope evidence", () => {
  for (const change of [
    ({ evidence }) => { evidence.firewall = []; },
    ({ evidence }) => { evidence.firewall[0].jsonPayload.connection.src_port++; },
    ({ evidence }) => { evidence.firewall[0].jsonPayload.vpc.vpc_name = "other-vpc"; },
    ({ evidence }) => { evidence.firewall[0].timestamp = "2026-12-14T14:01:00.000Z"; },
    ({ evidence }) => { evidence.firewall[0].jsonPayload.instance.vm_name = "different-proxy"; },
    ({ evidence }) => {
      const conflict = structuredClone(evidence.firewall[0]);
      conflict.jsonPayload.disposition = "ALLOWED";
      conflict.jsonPayload.rule_details.action = "ALLOW";
      evidence.firewall.push(conflict);
    },
    ({ config }) => { config.loadBalancerType = "internal-proxy"; },
    ({ evidence }) => { evidence.failed.outcome = "response_timeout"; },
  ]) {
    const scenario = fixture();
    change(scenario);
    assert.equal(analyzeVmFailover(scenario.config, scenario.evidence).failure.conclusion, "unverified");
  }
});

test("keeps East start events and a successful probe without Central evidence distinct", () => {
  const { config, evidence } = fixture();
  const start = structuredClone(evidence.computeAudit[0]);
  start.timestamp = "2026-12-14T13:59:59.000Z";
  start.protoPayload.methodName = "v1.compute.instances.start";
  evidence.computeAudit.push(start);
  evidence.nginx[0].jsonPayload.client_request_id = "8".repeat(32);
  const output = analyzeVmFailover(config, evidence);
  assert.deepEqual(output.east.completedStops, []);
  assert.equal(output.recovery.conclusion, "http_success_upstream_unverified");
  evidence.recovery.clientAddress = "10.1.1.21";
  assert.throws(() => analyzeVmFailover(config, evidence), /registered client/);
});

test("only accepts an internal registered target and bounded evidence", () => {
  const { config, evidence } = fixture();
  for (const address of ["8.8.8.8", "169.254.169.254", "127.0.0.1"]) {
    assert.throws(() => validateVmFailoverTarget({ ...config, endpoint: { ...config.endpoint, address } }), /private IPv4/);
  }
  assert.throws(() => validateVmFailoverTarget({ ...config, endpoint: { ...config.endpoint, path: "/../secrets" } }), /registered private/);
  assert.throws(() => analyzeVmFailover(config, { ...evidence, nginx: Array(201).fill(evidence.nginx[0]) }), /out of bounds/);
});

test("queries each provider in its registered project and keeps the original evidence references", async () => {
  const { config, evidence } = fixture();
  const projects = [];
  const readLogs = async (project, filter) => {
    projects.push(project);
    const query = filter.join(" ");
    if (project === config.network.hostProject) {
      assert.match(query, /src_port=45000/);
      assert.match(query, /vm_name="nginx-central"/);
      return evidence.firewall;
    }
    if (project === config.eastInstances[0].project) {
      assert.match(query, /resource.labels.instance_id="701"/);
      return evidence.computeAudit;
    }
    assert.equal(project, config.proxies[0].project);
    assert.ok(query.includes(`client_request_id="${evidence.recovery.requestId}"`));
    return evidence.nginx;
  };
  assert.deepEqual(await collectVmFailover(config, evidence.failed, evidence.recovery, readLogs),
    analyzeVmFailover(config, evidence));
  assert.deepEqual(projects, ["fixture-network", "fixture-app", "fixture-nginx"]);
  await assert.rejects(collectVmFailover(config, evidence.failed, evidence.recovery, async () => {
    throw new Error("Host log access denied");
  }), /access denied/);
});

test("performs one GET, forwards its request ID, and records the actual source port without collecting the response body", async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, route: req.url, id: req.headers["x-request-id"], port: req.socket.remotePort });
    res.end("response body should remain out of the evidence packet");
  }).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const result = await probeVmPath({
    pathId: "fixture-http",
    clientAddress: "127.0.0.1",
    endpoint: { protocol: "http", host: "fixture.internal", address: "127.0.0.1", port: server.address().port, path: "/health" },
  });
  assert.equal(result.outcome, "http_response");
  assert.equal(result.status, 200);
  assert.deepEqual(requests, [{ method: "GET", route: "/health", id: result.requestId, port: result.sourcePort }]);
  assert.doesNotMatch(JSON.stringify(result), /response body/);
});

test("a timeout after TCP connects remains distinct from a pre-NGINX connection timeout", async t => {
  const server = http.createServer(() => {}).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const result = await probeVmPath({
    pathId: "fixture-http",
    clientAddress: "127.0.0.1",
    endpoint: { protocol: "http", host: "fixture.internal", address: "127.0.0.1", port: server.address().port, path: "/health" },
  }, 1000);
  assert.equal(result.outcome, "response_timeout");
  assert.ok(result.sourcePort > 0);
  assert.equal(result.status, null);
});
