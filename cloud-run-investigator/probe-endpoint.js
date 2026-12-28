import pg from "pg";
import { captureEndpointAudit, endpointAuditTarget } from "./endpoint-audit.js";
import { endpointTarget, observeEndpoint, persistEndpointObservation } from "./endpoint-probe.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--preview")) throw new Error("Usage: probe-endpoint [--preview]");
  const target = endpointTarget();
  if (!args.length) {
    for (const key of ["PGHOST", "PGDATABASE", "PGUSER", "PGPASSWORD"]) {
      if (!process.env[key]) throw new Error(`Missing ${key}`);
    }
  }
  const observation = await observeEndpoint(target);
  // Never backdate a late observation to a different minute. The job
  // entrypoint keeps its existing behavior when run outside the HTTP worker.
  const slot = process.env.SIGNALDECK_PROBE_SLOT_MS;
  if (slot !== undefined && Math.floor(Date.parse(observation.observedAt) / 60000) * 60000 !== Number(slot)) {
    throw new Error("Probe started outside its scheduled minute");
  }
  if (args.length) {
    console.log(JSON.stringify(observation));
    return;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  await client.connect();
  try {
    const result = await persistEndpointObservation(client, target, observation);
    console.log(JSON.stringify({ diagnostic: observation.diagnostic, outcome: result, ...(slot === undefined ? {} : { observedAt: observation.observedAt }) }));

    try {
      const auditTarget = endpointAuditTarget(target);
      if (auditTarget && await captureEndpointAudit(client, auditTarget)) {
        console.log("Archived preceding Cloud Run IAP configuration evidence");
      }
    } catch {
      console.error("Endpoint audit enrichment unavailable. The probe result was saved.");
    }
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error("Endpoint check failed", error?.code ?? error?.name ?? "unknown");
  process.exitCode = 1;
});
