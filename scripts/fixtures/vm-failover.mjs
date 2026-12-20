import { validateVmFailoverTarget } from "../vm-failover-evidence.mjs";

export function vmFailoverFixture() {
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
