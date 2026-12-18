import pg from "pg";
import { captureWindow, cloudRunCaptureTarget, persistCloudRunFailures, readCloudRunFailures } from "./cloud-run-capture.js";

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--preview")) throw new Error("Usage: capture-cloud-run [--preview]");
  const target = cloudRunCaptureTarget();
  const window = captureWindow();
  const failures = await readCloudRunFailures(target, window);
  if (args[0] === "--preview") {
    const counts = new Map();
    for (const failure of failures) counts.set(failure.diagnostic, (counts.get(failure.diagnostic) ?? 0) + 1);
    console.log(JSON.stringify({ mode: "preview", failures: failures.length, diagnostics: Object.fromEntries(counts) }));
    return;
  }
  for (const key of ["PGHOST", "PGDATABASE", "PGUSER", "PGPASSWORD"]) {
    if (!process.env[key]) throw new Error(`Missing ${key}`);
  }
  if (!failures.length) {
    console.log(JSON.stringify({ mode: "capture", failures: 0, captured: 0, database: "not_checked" }));
    return;
  }
  const client = new pg.Client({ connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  await client.connect();
  try {
    const captured = await persistCloudRunFailures(client, target, failures);
    console.log(JSON.stringify({ mode: "capture", failures: failures.length, captured }));
  } finally {
    await client.end();
  }
}

main().catch(error => {
  console.error("Cloud Run capture failed", error?.code ?? error?.name ?? "unknown");
  process.exitCode = 1;
});
