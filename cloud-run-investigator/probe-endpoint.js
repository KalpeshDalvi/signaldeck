import pg from "pg";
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
  if (args.length) {
    console.log(JSON.stringify(observation));
    return;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  await client.connect();
  try {
    const result = await persistEndpointObservation(client, target, observation);
    console.log(JSON.stringify({ diagnostic: observation.diagnostic, outcome: result }));
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error("Endpoint check failed", error?.code ?? error?.name ?? "unknown");
  process.exitCode = 1;
});
