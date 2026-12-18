import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { persistCloudRunFailures } from "../cloud-run-investigator/cloud-run-capture.js";

// This suite needs its own fresh, disposable PG cluster. Migrations 003/004
// intentionally check the database name. Never point this at a proxy or a real instance.
const connection = process.env.TEST_MIGRATION_DATABASE_URL;
test("fresh migration chain, grants, rollback, capture replay and scoped retention", { skip: !connection }, async t => {
  const url = new URL(connection);
  assert.equal(url.protocol, "postgresql:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/signaldeck");
  assert.equal(url.search, "");
  assert.equal(url.username, "postgres");
  const db = new pg.Client({ connectionString: connection });
  await db.connect();
  t.after(() => db.end());
  const one = async (sql, params) => (await db.query(sql, params)).rows[0];
  const { empty } = await one(`SELECT NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
    AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname LIKE 'signaldeck%')
    AND inet_server_addr() IS NOT NULL AND current_database()='signaldeck' AS empty`);
  assert.equal(empty, true, "Requires a fresh isolated database and cluster");
  const folder = new URL("../cloud-sql/migrations/", import.meta.url);
  const files = (await readdir(folder)).filter(f => f.endsWith(".sql")).sort();
  const grants = "003_archive_runtime_grants.sql";
  files.splice(files.indexOf(grants), 1);
  files.splice(files.indexOf("003_durable_investigations.sql") + 1, 0, grants);
  await db.query("CREATE ROLE signaldeck_reader LOGIN; CREATE ROLE signaldeck_ingest LOGIN");
  for (const file of files) {
    const sql = await readFile(new URL(file, folder), "utf8");
    if (file.startsWith("013_")) {
      assert.match(sql, /COMMIT;\s*$/);
      await db.query(sql.replace(/COMMIT;\s*$/, "ROLLBACK;"));
      assert.equal((await one("SELECT to_regclass('public.endpoint_audit_targets') AS target")).target, null);
      assert.equal((await one("SELECT to_regclass('public.endpoint_monitors') AS prior")).prior, "endpoint_monitors");
    }
    await db.query(sql);
  }
  assert.deepEqual(await one(`SELECT
    has_table_privilege('signaldeck_reader','public.investigations','SELECT') AS readable,
    has_any_column_privilege('signaldeck_reader','public.investigation_evidence','INSERT,UPDATE') AS writable,
    has_table_privilege('signaldeck_ingest','public.investigation_evidence','SELECT,UPDATE,DELETE') AS mutable,
    has_any_column_privilege('signaldeck_cloud_run_capture','public.incidents','INSERT,UPDATE') AS direct,
    has_function_privilege('signaldeck_reader','public.cleanup_workspace_telemetry(text,integer,integer)','EXECUTE') AS cleanup,
    (SELECT indisvalid FROM pg_index WHERE indexrelid='telemetry_workspace_ingested_idx'::regclass) AS indexed`),
    { readable: true, writable: false, mutable: false, direct: false, cleanup: false, indexed: true });
  await db.query(`INSERT INTO workspaces(id,name) VALUES ('alpha','Alpha'),('beta','Beta');
    INSERT INTO cloud_run_capture_targets VALUES ('alpha','fixture','us-central1','api','signaldeck_cloud_run_capture');
    INSERT INTO telemetry_events(workspace_id,signal_type,service_name,created_at)
      SELECT id,'log','api',now()-interval '8 days' FROM workspaces;
    SET SESSION AUTHORIZATION signaldeck_cloud_run_capture`);
  const target = {workspace:"alpha", project:"fixture", region:"us-central1", service:"api"};
  const observedAt = new Date(Date.now() - 60_000).toISOString();
  const failures = Array.from({length: 100}, (_, i) => ({
    revision:"api-v1", insertId:"event-" + i, observedAt, status:503, diagnostic:"unattributed"
  }));
  await assert.rejects(persistCloudRunFailures(db, target, [...failures, {...failures[0], status:200}]), {code:"22023"});
  assert.equal(await persistCloudRunFailures(db, target, failures), 100);
  assert.equal(await persistCloudRunFailures(db, target, failures), 0);
  // Measure replay on the same scoped connection after the warm-up above.
  // Enforce round trips and correctness, not wall-clock speed on shared runners.
  const elapsed = [];
  for (let i = 0; i < 20; i++) {
    let calls = 0;
    const counted = { query(...args) { calls++; return db.query(...args); } };
    const start = performance.now();
    assert.equal(await persistCloudRunFailures(counted, target, failures), 0);
    elapsed.push(performance.now() - start);
    assert.equal(calls, 3);
  }
  elapsed.sort((a,b) => a-b);
  t.diagnostic(`100 duplicate records, 3 calls each replay, n=20, p50=${elapsed[9].toFixed(2)}ms p95=${elapsed[18].toFixed(2)}ms`);
  await db.query("RESET SESSION AUTHORIZATION");
  assert.equal((await one("SELECT cleanup_workspace_telemetry('alpha', 7, 1) AS count")).count, 1);
  assert.deepEqual(await one(`SELECT (SELECT workspace_id FROM telemetry_events) AS kept,
    (SELECT count(*)::int FROM investigation_evidence) AS preserved,
    (SELECT count(*)::int FROM incidents) AS incidents`), {kept:"beta",preserved:100,incidents:1});
});
