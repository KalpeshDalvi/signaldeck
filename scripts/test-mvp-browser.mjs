import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { chromium } from "playwright";
import { vmFailoverFixture } from "./fixtures/vm-failover.mjs";
import { analyzeVmFailover } from "./vm-failover-evidence.mjs";
import { gkeEgressFixture, sharedVpcEgressFixture } from "./fixtures/gke-egress.mjs";
import { buildEgressEvidence } from "./gke-egress-evidence.mjs";
import { normalizeCloudRunFailure, persistCloudRunFailures } from "../cloud-run-investigator/cloud-run-capture.js";
import { endpointTarget, observeEndpoint, persistEndpointObservation } from "../cloud-run-investigator/endpoint-probe.js";
import { captureEndpointAudit, endpointAuditTarget } from "../cloud-run-investigator/endpoint-audit.js";

const root = new URL("../", import.meta.url);
const standalone = new URL(".next/standalone/", root);
const dbUrl = process.env.TEST_BROWSER_DATABASE_URL;
const writerPassword = "fixture-writer";
const ingestPassword = "fixture-ingest";
const readerPassword = "fixture-reader";
const ingestKey = "fixture-ingest-key";
const networkKey = "fixture-network-key";
const readKey = "fixture-read-key";
const alertFeedKey = "fixture-alert-feed-key";
const projectSpansKey = "fixture-project-spans-key";
const kubernetesKey = "fixture-kubernetes-key";
const appSpansKey = "fixture-app-project-spans-key";
const appIngestKey = "fixture-spacical-app-ingest-key";
const appTracePassword = "fixture-project-trace-writer";
const projectArchiveKey = "fixture-project-archive-key";
const capturePassword = "fixture-cloud-run-capture";
const probePassword = "fixture-endpoint-probe";

function jsonToken() {
  const encode = input => Buffer.from(JSON.stringify(input)).toString("base64url");
  const expires = Math.floor(Date.now() / 1000) + 3600;
  return encode({ alg: "HS256" }) + "." + encode({ exp: expires }) + ".fixture";
}

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}

async function start(t, { file, cwd = root, port, endpoint, env, args = [] }) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(file, cwd)), ...args], {
    cwd, env: { PATH: process.env.PATH, TZ: "UTC", HOSTNAME: "127.0.0.1", PORT: String(port), ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exit = once(child, "exit");
  let diagnostics = "";
  child.stderr.on("data", data => { diagnostics = (diagnostics + data).slice(-2000); });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.kill("SIGTERM");
    // A disposable server may wait for an idle browser connection during shutdown.
    const deadline = setTimeout(() => child.kill("SIGKILL"), 3000).unref();
    try {
      await exit;
    } finally {
      clearTimeout(deadline);
    }
  };
  t.after(stop);
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt++) {
    assert.equal(child.exitCode, null, diagnostics);
    const live = await fetch(origin + endpoint, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (live?.ok) return { origin, stop };
    await wait(100);
  }
  assert.fail(`${file} did not become ready: ${diagnostics}`);
}

function traceFixture(status, hasFailedDependency = false) {
  const traceId = randomBytes(16).toString("hex");
  const serverSpan = randomBytes(8).toString("hex");
  const start = BigInt(Date.now()) * 1_000_000n;
  const attribute = (key, value) => ({
    key, value: typeof value === "number" ? { intValue: String(value) } : { stringValue: value },
  });
  const span = (id, kind, method, route, code, begin, end) => ({
    traceId, spanId: id, kind, name: `${method} ${route}`,
    startTimeUnixNano: begin.toString(), endTimeUnixNano: end.toString(),
    attributes: [
      attribute("http.request.method", method), attribute("http.route", route),
      attribute("http.response.status_code", code),
    ],
  });
  const spans = [span(serverSpan, 2, "POST", "/checkout", status, start, start + 25_000_000n)];
  if (hasFailedDependency) {
    const dependency = span(randomBytes(8).toString("hex"), 3, "GET", "/inventory", 503,
      start + 1_000_000n, start + 20_000_000n);
    dependency.parentSpanId = serverSpan;
    dependency.attributes.push(attribute("server.address", "inventory"));
    spans.push(dependency);
  }
  return {
    traceId, count: spans.length,
    body: { resourceSpans: [{
      resource: { attributes: [attribute("service.name", "checkout"), attribute("deployment.environment", "lab")] },
      scopeSpans: [{ spans }],
    }] },
  };
}

test("Correlation reviews an operator VM failover report in the browser", { timeout: 30_000 }, async t => {
  await cp(new URL(".next/static/", root), new URL(".next/static/", standalone), { recursive: true });
  const { origin } = await start(t, { file: "server.js", cwd: standalone, port: 18911, endpoint: "/api/health" });
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  assert.equal((await page.goto(origin + "/correlation")).status(), 200);
  await page.getByRole("link", { name: "Review VM failover evidence" }).click();
  await page.getByRole("heading", { name: "VM failover evidence" }).waitFor();
  const outgoing = [];
  page.on("request", request => outgoing.push(request));
  const { config, evidence } = vmFailoverFixture();
  const input = page.getByLabel("Open VM failover report");
  const open = buffer => input.setInputFiles({ name: "report.json", mimeType: "application/json", buffer });

  await open(Buffer.from(JSON.stringify(analyzeVmFailover(config, evidence))));
  await page.getByText("Ingress denied before NGINX", { exact: true }).waitFor();
  await page.getByText("Recovery response confirmed", { exact: true }).waitFor();
  await page.getByText("original-nginx-central", { exact: true }).waitFor();
  await page.getByText(/Imported operator report.*CST/).waitFor();
  await page.getByText("VM 701 stop record", { exact: true }).click();
  await page.getByText("original-east-stop", { exact: true }).waitFor();
  await page.getByText("original-firewall-deny", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  const missingRule = structuredClone(evidence);
  missingRule.firewall[0].jsonPayload.rule_details = {};
  await open(Buffer.from(JSON.stringify(analyzeVmFailover(config, missingRule))));
  await page.getByText("Firewall denial observed", { exact: true }).waitFor();
  await page.getByText("original-firewall-deny", { exact: true }).waitFor();
  assert.equal(await page.getByText("Ingress denied before NGINX", { exact: true }).count(), 0);

  const proxyReport = analyzeVmFailover({ ...config, loadBalancerType: "internal-proxy" }, { ...evidence, nginx: [] });
  await open(Buffer.from(JSON.stringify(proxyReport)));
  await page.getByText("Blocked hop unverified", { exact: true }).waitFor();
  await page.getByText("A later request succeeded. The serving region remains unverified.").waitFor();
  assert.equal(await page.getByText("original-firewall-deny", { exact: true }).count(), 0);

  await open(Buffer.from("{}"));
  await page.getByRole("alert").getByText("Choose the JSON report produced by the VM failover check.").waitFor();
  assert.equal(await page.getByRole("heading", { name: "Request path" }).count(), 0);
  assert.deepEqual(outgoing.filter(request => request.method() !== "GET" || request.postData()), []);
  assert.deepEqual(errors, []);
});

test("disposable browser completes a linked incident and retains its resolution after replay",
  { skip: !dbUrl, timeout: 180_000 }, async t => {
    const database = new URL(dbUrl);
    assert.equal(database.protocol, "postgresql:");
    assert.equal(database.hostname, "127.0.0.1");
    assert.equal(database.pathname, "/signaldeck_browser_test");
    assert.equal(database.search, "");
    const db = new pg.Client({ connectionString: dbUrl });
    await db.connect();
    t.after(() => db.end());
    const existing = await db.query("SELECT to_regclass('public.workspaces') AS workspaces");
    assert.equal(existing.rows[0].workspaces, null, "the browser test requires an empty disposable database");
    for (const file of [
      "001_bootstrap.sql", "002_telemetry_retention.sql", "003_durable_investigations.sql",
      "005_incident_lifecycle_runtime_grants.sql", "006_investigation_acknowledgements.sql",
      "007_incident_investigation_links.sql",
    ]) {
      await db.query(await readFile(new URL("cloud-sql/migrations/" + file, root), "utf8"));
    }
    await db.query(`
      ALTER ROLE signaldeck_incident_writer PASSWORD '${writerPassword}';
      CREATE ROLE mvp_browser_ingest LOGIN PASSWORD '${ingestPassword}';
      CREATE ROLE signaldeck_reader LOGIN PASSWORD '${readerPassword}';
      GRANT USAGE ON SCHEMA public TO mvp_browser_ingest, signaldeck_reader;
      GRANT INSERT ON public.telemetry_events, public.investigation_evidence TO mvp_browser_ingest;
      GRANT SELECT, INSERT, UPDATE ON public.investigations TO mvp_browser_ingest;
      GRANT SELECT ON public.telemetry_events, public.investigations, public.investigation_evidence TO signaldeck_reader;
      INSERT INTO public.workspaces (id,name) VALUES ('default','Browser fixture'), ('other','Hidden fixture'), ('spacical-production','Spacical fixture');
    `);
    await db.query(await readFile(new URL("cloud-sql/migrations/010_cloud_run_incident_capture.sql", root), "utf8"));
    await db.query(`
      ALTER ROLE signaldeck_cloud_run_capture PASSWORD '${capturePassword}';
      INSERT INTO public.cloud_run_capture_targets
        (workspace_id, project_id, region, service_name, capture_role)
      VALUES ('spacical-production', 'fixture-project', 'us-central1', 'spacical-interiors', 'signaldeck_cloud_run_capture');
    `);
    await db.query(await readFile(new URL("cloud-sql/migrations/011_public_endpoint_incidents.sql", root), "utf8"));
    await db.query(`
      ALTER ROLE signaldeck_endpoint_probe PASSWORD '${probePassword}';
      INSERT INTO public.endpoint_monitors (workspace_id, endpoint_url, service_name, probe_role, availability_target)
      VALUES ('spacical-production','https://fixture.example/','spacical-interiors','signaldeck_endpoint_probe',99.90);
    `);
    await db.query(await readFile(new URL("cloud-sql/migrations/012_project_trace_ingest.sql", root), "utf8"));
    await db.query(await readFile(new URL("cloud-sql/migrations/013_endpoint_iap_audit_evidence.sql", root), "utf8"));
    await db.query(`
      INSERT INTO public.endpoint_audit_targets (workspace_id, endpoint_url, project_id, region)
      VALUES ('spacical-production', 'https://fixture.example/', 'fixture-project', 'us-central1');
    `);
    await db.query(`
      ALTER ROLE signaldeck_project_trace_writer PASSWORD '${appTracePassword}';
      INSERT INTO public.project_trace_sources (workspace_id, service_name, environment, ingest_role)
      VALUES ('spacical-production', 'spacical-interiors', 'production', 'signaldeck_project_trace_writer');
    `);
    const traceWriterUrl = new URL(dbUrl);
    traceWriterUrl.username = "signaldeck_project_trace_writer";
    traceWriterUrl.password = appTracePassword;
    const traceWriter = new pg.Client({ connectionString: traceWriterUrl.href });
    await traceWriter.connect();
    t.after(() => traceWriter.end());
    await assert.rejects(traceWriter.query("SELECT * FROM public.telemetry_events"), error => error.code === "42501");
    await assert.rejects(traceWriter.query("SELECT public.ingest_project_traces('default','spacical-interiors','production','[]')"),
      error => error.code === "42501");

    const captureUrl = new URL(dbUrl);
    captureUrl.username = "signaldeck_cloud_run_capture";
    captureUrl.password = capturePassword;
    const capture = new pg.Client({ connectionString: captureUrl.href });
    await capture.connect();
    t.after(() => capture.end());
    const target = { workspace: "spacical-production", project: "fixture-project", region: "us-central1", service: "spacical-interiors" };
    const now = Date.now();
    const previousBucket = Math.floor(now / 300000) * 300000 - 300000;
    const window = { from: now - 15 * 60_000, to: now };
    const evidence = (insertId, at, status, textPayload) => normalizeCloudRunFailure({
      insertId, timestamp: new Date(at).toISOString(), textPayload,
      logName: "projects/fixture-project/logs/run.googleapis.com%2Frequests",
      resource: { type: "cloud_run_revision", labels: {
        project_id: "fixture-project", location: "us-central1", service_name: "spacical-interiors",
        revision_name: "spacical-interiors-fixture",
      } },
      httpRequest: { status, requestUrl: "https://fixture.invalid/?private=raw-url", remoteIp: "192.0.2.12" },
    }, target, window);
    const failures = [
      evidence("unknown", previousBucket - 240000, 502, "private fixture payload"),
      evidence("transient", previousBucket + 60000, 502, "unknown application detail"),
      evidence("provider-startup", previousBucket + 70000, 500, "The request failed because the instance could not start successfully."),
    ];
    await assert.rejects(capture.query("SELECT * FROM public.incidents"), error => error.code === "42501");
    await assert.rejects(persistCloudRunFailures(capture, { ...target, workspace: "other" }, [failures[0]]), error => error.code === "42501");
    assert.equal(await persistCloudRunFailures(capture, target, failures), 3);
    assert.equal(await persistCloudRunFailures(capture, target, failures), 0);
    const { rows: capturedInvestigations } = await db.query(`
      SELECT id, verified_mechanism, initiating_change FROM public.investigations
      WHERE workspace_id = 'spacical-production' ORDER BY incident_at DESC
    `);
    assert.equal(capturedInvestigations.length, 2);
    const [savedSpacical, unverifiedSpacical] = capturedInvestigations;
    assert.match(savedSpacical.verified_mechanism, /failed to start/);
    assert.equal(savedSpacical.initiating_change, null);
    assert.equal(unverifiedSpacical.verified_mechanism, null);
    const { rows: [captureCounts] } = await db.query(`
      SELECT (SELECT count(*)::int FROM public.incidents WHERE workspace_id = 'spacical-production') AS incidents,
        (SELECT count(*)::int FROM public.investigation_evidence WHERE workspace_id = 'spacical-production') AS evidence
    `);
    assert.deepEqual(captureCounts, { incidents: 2, evidence: 3 });

    const { rows: [foreignArchive] } = await db.query(`
      INSERT INTO public.investigations (workspace_id,incident_key,incident_at,environment,impacted_service)
      VALUES ('other','app:lab:checkout:hidden',now(),'lab','checkout') RETURNING id
    `);

    const databaseEnv = { PGHOST: database.hostname, PGPORT: database.port || "5432",
      PGDATABASE: database.pathname.slice(1), SIGNALDECK_WORKSPACE_ID: "default" };
    const ingest = await start(t, {
      file: "cloud-run-ingest/server.js", port: 18799, endpoint: "/healthz",
      env: { ...databaseEnv, PGUSER: "mvp_browser_ingest", PGPASSWORD: ingestPassword,
        SIGNALDECK_INGESTION_KEY: ingestKey, SIGNALDECK_ARCHIVE_ENABLED: "true" },
    });
    const networkReceiver = await start(t, {
      file: "cloud-run-ingest/server.js", port: 18805, endpoint: "/ready",
      env: { ...databaseEnv, PGUSER: "mvp_browser_ingest", PGPASSWORD: ingestPassword,
        SIGNALDECK_NETWORK_EVIDENCE_KEY: networkKey,
        SIGNALDECK_NETWORK_EVIDENCE_SCOPE: JSON.stringify({
          cluster: "fixture-cluster", namespace: "fixture-namespace", service: "checkout", environment: "lab",
        }) },
    });
    const reader = await start(t, {
      file: "cloud-run-read-api/server.js", port: 18800, endpoint: "/healthz",
      env: { ...databaseEnv, PGUSER: "signaldeck_reader", PGPASSWORD: readerPassword, SIGNALDECK_READ_KEY: readKey, SIGNALDECK_ALERT_FEED_KEY: alertFeedKey, SIGNALDECK_PROJECT_SPANS_KEY: projectSpansKey,
        SIGNALDECK_PROJECT_ARCHIVE_KEY: projectArchiveKey, SIGNALDECK_PROJECT_ARCHIVE_WORKSPACES: "default,spacical-production",
        SIGNALDECK_PROJECT_KUBERNETES_KEY: kubernetesKey, SIGNALDECK_PROJECT_KUBERNETES_CLUSTER: "fixture-lab",
        SIGNALDECK_PROJECT_KUBERNETES_NAMESPACE: "signaldeck-lab",
        SIGNALDECK_APP_SPANS_KEY: appSpansKey, SIGNALDECK_APP_SPANS_WORKSPACE: "spacical-production" },
    });
    const appIngest = await start(t, {
      file: "cloud-run-ingest/server.js", port: 18803, endpoint: "/ready",
      env: { ...databaseEnv, PGUSER: "signaldeck_project_trace_writer", PGPASSWORD: appTracePassword,
        SIGNALDECK_INGEST_MODE: "project-traces", SIGNALDECK_INGESTION_KEY: appIngestKey,
        SIGNALDECK_WORKSPACE_ID: "spacical-production", SIGNALDECK_TRACE_SERVICE: "spacical-interiors",
        SIGNALDECK_TRACE_ENVIRONMENT: "production" },
    });
    const appTraceFixture = traceFixture(200, true);
    const sendApp = (path, token, type = "application/json") => fetch(appIngest.origin + path, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": type },
      body: JSON.stringify(appTraceFixture.body), signal: AbortSignal.timeout(3000),
    });
    assert.equal((await sendApp("/v1/traces", ingestKey)).status, 401);
    assert.equal((await sendApp("/v1/logs", appIngestKey)).status, 404);
    assert.equal((await sendApp("/v1/traces", appIngestKey, "application/x-protobuf")).status, 415);
    const replays = await Promise.all([sendApp("/v1/traces", appIngestKey), sendApp("/v1/traces", appIngestKey)]);
    assert.deepEqual(replays.map(response => response.status), [200, 200]);
    const { rows: isolatedRows } = await db.query(
      "SELECT workspace_id, service_name, message, attributes FROM public.telemetry_events WHERE trace_id=$1", [appTraceFixture.traceId]);
    assert.equal(isolatedRows.length, 2);
    assert.ok(isolatedRows.every(row => row.workspace_id === "spacical-production" && row.service_name === "spacical-interiors"));
    assert.doesNotMatch(JSON.stringify(isolatedRows), /checkout|inventory|http.route|server.address/);

    let appTraceId = appTraceFixture.traceId;
    const appDirectory = process.env.TEST_SPACICAL_APP_DIR;
    if (appDirectory) {
      const demoApp = await start(t, {
        file: "node_modules/next/dist/bin/next", args: ["start", "--hostname", "127.0.0.1"],
        cwd: pathToFileURL(appDirectory.replace(/\/$/, "") + "/"), port: 18804, endpoint: "/",
        env: { NEXT_TELEMETRY_DISABLED: "1", SIGNALDECK_TRACING_ENABLED: "true",
          SIGNALDECK_TRACE_RECEIVER: appIngest.origin, SIGNALDECK_TRACE_KEY: appIngestKey,
          SIGNALDECK_TRACE_SAMPLE_RATE: "1", SIGNALDECK_TRACE_TEST_LOOPBACK: "true" },
      });
      const traceId = randomBytes(16).toString("hex");
      const spanId = randomBytes(8).toString("hex");
      const response = await fetch(demoApp.origin + "/", {
        headers: { traceparent: `00-${traceId}-${spanId}-01` }, signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Spacical Interiors/);
      for (let attempt = 0; attempt < 45; attempt++) {
        const { rows } = await db.query(`
          SELECT s.span_id FROM public.telemetry_events s JOIN public.telemetry_events p
          ON p.span_id = s.parent_span_id AND p.trace_id = s.trace_id AND p.workspace_id = s.workspace_id
          WHERE s.workspace_id = 'spacical-production' AND s.trace_id = $1 LIMIT 1
        `, [traceId]);
        if (rows.length) {
          appTraceId = traceId;
          break;
        }
        await wait(100);
      }
      assert.equal(appTraceId, traceId, "the real Spacical request exported parent-child spans under its incoming trace ID");
      console.log("The real Spacical homepage returned 200 and its parent-child spans were stored under the incoming trace ID.");
      await demoApp.stop();
    }

    async function postTrace(fixture) {
      const response = await fetch(ingest.origin + "/v1/traces", {
        method: "POST", headers: { Authorization: "Bearer " + ingestKey, "Content-Type": "application/json" },
        body: JSON.stringify(fixture.body), signal: AbortSignal.timeout(10000),
      });
      assert.equal(response.status, 202);
      assert.equal((await response.json()).accepted, fixture.count);
    }

    // Loopback metadata and gateway exercise the dashboard's two auth headers without cloud credentials.
    const token = jsonToken();
    const tokenAudiences = new Set();
    const metadata = await serve(t, (request, response) => {
      response.setHeader("Metadata-Flavor", "Google");
      const { pathname, searchParams } = new URL(request.url, "http://localhost");
      if (pathname.endsWith("/identity")) tokenAudiences.add(searchParams.get("audience"));
      if (pathname.endsWith("/token")) {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ access_token: "cloud-run-fixture-token", expires_in: 3600, token_type: "Bearer" }));
        return;
      }
      response.end(pathname.endsWith("/identity") ? token : "local-fixture");
    });
    let failAlertFeed = false;
    let alertFeedReads = 0;
    let failProjectSpans = false;
    let failKubernetesFeed = false;
    const gateway = await serve(t, async (request, response) => {
      const pathname = new URL(request.url, reader.origin).pathname;
      const isAlertFeed = pathname === "/v1/alert-feed";
      const isProjectSpans = pathname === "/v1/project-spans";
      const isKubernetesFeed = pathname === "/v1/project-kubernetes";
      const isAppSpans = pathname === "/v1/app-project-spans";
      const isProjectArchive = pathname === "/v1/project-incidents" || pathname === "/v1/project-availability" ||
        pathname.startsWith("/v1/project-investigations");
      const requiredKey = isKubernetesFeed ? kubernetesKey : isAlertFeed ? alertFeedKey : isProjectSpans ? projectSpansKey : isAppSpans ? appSpansKey :
        isProjectArchive ? projectArchiveKey : readKey;
      if (request.headers.authorization !== "Bearer " + requiredKey ||
          request.headers["x-serverless-authorization"] !== "Bearer " + token) {
        response.writeHead(401).end();
        return;
      }
      if (isAlertFeed) {
        alertFeedReads++;
        if (failAlertFeed) { response.writeHead(503).end(); return; }
      }
      if (isProjectSpans && failProjectSpans) { response.writeHead(503).end(); return; }
      if (isKubernetesFeed && failKubernetesFeed) { response.writeHead(503).end(); return; }
      try {
        const target = new URL(reader.origin);
        const requested = new URL(request.url, reader.origin);
        target.pathname = requested.pathname;
        target.search = requested.search;
        const upstream = await fetch(target, { headers: { Authorization: request.headers.authorization },
          signal: AbortSignal.timeout(5000) });
        response.writeHead(upstream.status, { "Content-Type": "application/json" });
        response.end(Buffer.from(await upstream.arrayBuffer()));
      } catch {
        response.writeHead(502).end();
      }
    });
    await cp(new URL(".next/static/", root), new URL(".next/static/", standalone), { recursive: true });
    const dashboard = () => start(t, {
      file: "server.js", cwd: standalone, port: 18801, endpoint: "/api/health",
      env: { NO_PROXY: "127.0.0.1", GCE_METADATA_HOST: new URL(metadata).host,
        SIGNALDECK_READ_API_URL: gateway, SIGNALDECK_READ_API_KEY: readKey,
        SIGNALDECK_WORKSPACE_ID: "default", SIGNALDECK_INCIDENT_DB_HOST: database.hostname,
        SIGNALDECK_INCIDENT_DB_PORT: databaseEnv.PGPORT, SIGNALDECK_INCIDENT_DB_NAME: databaseEnv.PGDATABASE,
        SIGNALDECK_INCIDENT_DB_PASSWORD: writerPassword },
    });
    const app = await dashboard();
    const failure = traceFixture(500, true);
    await postTrace(failure);
    const { rows: [observedDependency] } = await db.query(`
      INSERT INTO public.telemetry_events
        (workspace_id,signal_type,service_name,environment,message,trace_id,span_id,parent_span_id,duration_ms,status_code,attributes)
      VALUES ('default','trace','inventory','lab','private fixture operation',$1,$2,$3,7,200,
        '{"http.request.method":"GET","db.statement":"private fixture payload"}')
      RETURNING id
    `, [failure.traceId, randomBytes(8).toString("hex"), failure.body.resourceSpans[0].scopeSpans[0].spans[1].spanId]);
    await db.query(`
      INSERT INTO public.telemetry_events
        (workspace_id,signal_type,service_name,environment,message,trace_id,span_id,duration_ms)
      VALUES ('other','trace','hidden-workload','other','private cross-workspace span',$1,$2,8)
    `, [failure.traceId, randomBytes(8).toString("hex")]);
    const { rows: [archive] } = await db.query(`
      SELECT id FROM public.investigations WHERE workspace_id='default' AND impacted_service='checkout'
    `);
    assert.ok(archive);
    const requestFeed = (path, key, method = "GET") => fetch(reader.origin + path, {
      method, headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(5000),
    });
    for (const path of ["/v1/telemetry", "/v1/investigations", "/v1/investigations/" + archive.id]) {
      assert.equal((await requestFeed(path, alertFeedKey)).status, 401);
    }
    assert.equal((await requestFeed("/v1/alert-feed", readKey)).status, 401);
    assert.equal((await requestFeed("/v1/alert-feed", alertFeedKey, "POST")).status, 405);
    const catalog = await requestFeed("/v1/alert-feed?workspace=other", alertFeedKey);
    assert.equal(catalog.status, 200);
    const feed = await catalog.json();
    assert.equal(feed.workspace_id, "default");
    assert.deepEqual(feed.alerts.map(alert => alert.id), [archive.id]);
    assert.deepEqual(Object.keys(feed.alerts[0]).sort(), ["created_at", "environment", "id", "impacted_service"]);
    for (const key of [readKey, alertFeedKey]) {
      assert.equal((await requestFeed("/v1/project-spans", key)).status, 401);
    }
    for (const path of ["/v1/telemetry", "/v1/alert-feed", "/v1/investigations/" + archive.id]) {
      assert.equal((await requestFeed(path, projectSpansKey)).status, 401);
    }
    assert.equal((await requestFeed("/v1/project-spans", projectSpansKey, "POST")).status, 405);
    assert.equal((await requestFeed("/v1/project-spans?minutes=1", projectSpansKey)).status, 400);
    const appSpansPath = "/v1/app-project-spans?workspace=spacical-production";
    assert.equal((await requestFeed(appSpansPath, projectSpansKey)).status, 401);
    assert.equal((await requestFeed("/v1/project-spans", appSpansKey)).status, 401);
    assert.equal((await requestFeed("/v1/app-project-spans?workspace=default", appSpansKey)).status, 404);
    assert.equal((await requestFeed(appSpansPath + "&workspace=default", appSpansKey)).status, 404);
    assert.equal((await requestFeed(appSpansPath + "&trace=invalid", appSpansKey)).status, 400);
    assert.equal((await requestFeed(appSpansPath + "&from=2026-01-01T00:00:00Z", appSpansKey)).status, 400);
    const appTraceFeed = await (await requestFeed(appSpansPath, appSpansKey)).json();
    assert.equal(appTraceFeed.workspace_id, "spacical-production");
    assert.ok(appTraceFeed.spans.some(span => span.trace_id === appTraceId));
    assert.ok(appTraceFeed.spans.every(span => span.service_name === "spacical-interiors"));
    assert.doesNotMatch(JSON.stringify(appTraceFeed), /http.route|server.address|checkout|inventory/);
    const projected = await requestFeed("/v1/project-spans?minutes=60&workspace=other", projectSpansKey);
    assert.equal(projected.status, 200);
    const spanFeed = await projected.json();
    assert.equal(spanFeed.workspace_id, "default");
    assert.equal(spanFeed.spans.length, 3);
    assert.ok(spanFeed.spans.every(span => span.trace_id === failure.traceId));
    assert.ok(spanFeed.spans.some(span => span.id === observedDependency.id && span.method === "GET"));
    assert.doesNotMatch(JSON.stringify(spanFeed), /private fixture|hidden-workload|db.statement|http.route/);


    const historyPath = "/v1/project-incidents?workspace=spacical-production";
    assert.equal((await requestFeed(historyPath, alertFeedKey)).status, 401);
    assert.equal((await requestFeed("/v1/telemetry", projectArchiveKey)).status, 401);
    assert.equal((await requestFeed("/v1/project-investigations?workspace=other", projectArchiveKey)).status, 404);
    assert.equal((await requestFeed("/v1/project-investigations?workspace=default&workspace=spacical-production", projectArchiveKey)).status, 404);
    assert.equal((await requestFeed(`/v1/project-investigations/${archive.id}?workspace=spacical-production`, projectArchiveKey)).status, 404);
    const history = await requestFeed(historyPath, projectArchiveKey);
    assert.equal(history.status, 200);
    const savedIncidents = await history.json();
    assert.deepEqual(savedIncidents.incidents.map(i => i.investigation_id).sort(), capturedInvestigations.map(i => i.id).sort());
    assert.ok(savedIncidents.incidents.every(i => i.status === "detected"));
    const detail = await requestFeed(`/v1/project-investigations/${savedSpacical.id}?workspace=spacical-production`, projectArchiveKey);
    assert.equal(detail.status, 200);
    const cloudArchive = await detail.json();
    assert.equal(cloudArchive.evidence.length, 2);
    assert.ok(cloudArchive.evidence.some(e => e.payload.provider_insert_id === "provider-startup" && e.source_type === "cloud_run_request"));
    assert.doesNotMatch(JSON.stringify(cloudArchive), /private fixture payload|raw-url|remoteIp|unknown application detail/);

    const productionDashboard = () => start(t, {
      file: "server.js", cwd: standalone, port: 18802, endpoint: "/api/health",
      env: {
        GCE_METADATA_HOST: new URL(metadata).host,
        GCE_METADATA_IP: new URL(metadata).host,
        NODE_OPTIONS: "--import=" + new URL("scripts/fixtures/cloud-run-alert-logging.mjs", root).href,
        TEST_CLOUD_RUN_TRACE_ID: appTraceFixture.traceId,
        TEST_CLOUD_RUN_SPAN_ID: appTraceFixture.body.resourceSpans[0].scopeSpans[0].spans[1].spanId,
        SIGNALDECK_WORKSPACE_ID: "spacical-production",
        SIGNALDECK_ALERT_FEED_API_URL: gateway, SIGNALDECK_ALERT_FEED_API_AUDIENCE: reader.origin,
        SIGNALDECK_ALERT_FEED_KEY: alertFeedKey, SIGNALDECK_PROJECT_SPANS_KEY: projectSpansKey, SIGNALDECK_PROJECT_ARCHIVE_KEY: projectArchiveKey,
        SIGNALDECK_PROJECT_KUBERNETES_KEY: kubernetesKey,
        SIGNALDECK_ALERT_FEED_WORKSPACE: "default", SIGNALDECK_ALERT_FEED_DASHBOARD_URL: app.origin,
        SIGNALDECK_PROJECT_ENDPOINTS_ENABLED: "true", SIGNALDECK_APP_SPANS_KEY: appSpansKey,
        SIGNALDECK_APP_SPANS_WORKSPACE: "spacical-production",
        SIGNALDECK_CLOUD_RUN_MONITOR_WORKSPACE: "spacical-production",
        SIGNALDECK_CLOUD_RUN_MONITOR_TARGETS: JSON.stringify([
          { service: "spacical-interiors", app: "Spacical Interiors", project: "fixture-project", archiveWorkspace: "spacical-production" },
          { service: "spacical-admin", app: "Spacical Interiors", project: "fixture-project" },
          { service: "status-portal", app: "Status Portal", project: "status-project" },
        ].map(({ service, app, project, archiveWorkspace }) => ({
          id: service, app, project, archiveWorkspace, region: "us-central1", service,
          logView: `projects/${project}/locations/global/buckets/requests/views/${service}`,
          ...(service === "spacical-interiors" ? {
            containerLogView: `projects/${project}/locations/global/buckets/requests/views/${service}-container`,
          } : {}),
        }))),
      },
    });
    const production = await productionDashboard();
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      await page.setViewportSize({ width: 390, height: 844 });
      await db.query(`
        INSERT INTO public.telemetry_events (workspace_id,signal_type,service_name,environment,message,attributes,observed_at)
        SELECT workspace, 'k8s_event', name, 'lab', 'private fixture kube message',
          jsonb_build_object('k8s.kind', kind, 'k8s.object.name', name, 'k8s.cluster.name', cluster,
            'k8s.namespace.name', namespace, 'k8s.pod.phase', 'Running', 'k8s.pod.ready', ready::text,
            'k8s.pod.restart_count', '0', 'k8s.pod.ip', '10.123.42.99',
            'k8s.deployment.ready_replicas', '2', 'k8s.deployment.replicas', '2', 'k8s.service.type', 'ClusterIP',
            'k8s.watch.type', watch_type),
          now() - age * interval '1 second'
        FROM (VALUES
          ('default','checkout-abc','Pod','fixture-lab','signaldeck-lab',12,false,'MODIFIED'),
          ('default','checkout-abc','Pod','fixture-lab','signaldeck-lab',2,true,'MODIFIED'),
          ('default','checkout','Deployment','fixture-lab','signaldeck-lab',2,true,'MODIFIED'),
          ('default','inventory','Service','fixture-lab','signaldeck-lab',2,true,'MODIFIED'),
          ('default','stale-pod','Pod','fixture-lab','signaldeck-lab',110,true,'MODIFIED'),
          ('default','deleted-pod','Pod','fixture-lab','signaldeck-lab',10,true,'MODIFIED'),
          ('default','deleted-pod','Pod','fixture-lab','signaldeck-lab',1,true,'DELETED'),
          ('default','hidden-cluster','Pod','other-cluster','signaldeck-lab',1,true,'MODIFIED'),
          ('default','hidden-namespace','Pod','fixture-lab','other-namespace',1,true,'MODIFIED'),
          ('other','hidden-workspace','Pod','fixture-lab','signaldeck-lab',1,true,'MODIFIED')
        ) AS fixtures(workspace,name,kind,cluster,namespace,age,ready,watch_type)
      `);
      const kubernetesPath = "/v1/project-kubernetes";
      assert.equal((await requestFeed(kubernetesPath, projectSpansKey)).status, 401);
      assert.equal((await requestFeed("/v1/telemetry", kubernetesKey)).status, 401);
      assert.equal((await requestFeed(kubernetesPath + "?workspace=other", kubernetesKey)).status, 400);
      assert.equal((await requestFeed(kubernetesPath, kubernetesKey, "POST")).status, 405);
      const inventoryResponse = await requestFeed(kubernetesPath, kubernetesKey);
      assert.equal(inventoryResponse.status, 200);
      const scopedInventory = await inventoryResponse.json();
      assert.equal(scopedInventory.workspace_id, "default");
      assert.deepEqual(scopedInventory.resources.map(resource => resource.name).sort(), ["checkout", "checkout-abc", "inventory"]);
      assert.equal(scopedInventory.resources.find(resource => resource.name === "checkout-abc").ready, true);
      assert.doesNotMatch(JSON.stringify(scopedInventory), /private fixture|10\.123\.42\.99/);
      // First navigation starts a cold dashboard. Check HTTP status and actual
      // inventory readiness independently of unrelated asset load events.
      const inventoryStart = performance.now();
      const inventoryPage = await page.goto(production.origin + "/kubernetes", {
        waitUntil: "domcontentloaded", timeout: 20_000,
      });
      assert.equal(inventoryPage?.status(), 200);
      t.diagnostic(`Kubernetes first navigation ${Math.round(performance.now() - inventoryStart)}ms to DOMContentLoaded`);
      await page.getByRole("heading", { name: "fixture-lab", exact: true }).waitFor();
      await page.getByText("Receiving inventory", { exact: true }).waitFor();
      await page.getByText("checkout-abc", { exact: true }).waitFor();
      await page.getByText("2/2 ready", { exact: true }).waitFor();
      await page.getByText("ClusterIP", { exact: true }).waitFor();
      t.diagnostic(`Kubernetes visible inventory ${Math.round(performance.now() - inventoryStart)}ms from navigation`);
      failKubernetesFeed = true;
      await page.reload();
      await page.getByText("Inventory feed unavailable", { exact: true }).waitFor();
      assert.equal(await page.getByText("checkout-abc", { exact: true }).count(), 0);
      failKubernetesFeed = false;
      const labKubernetes = page.getByRole("link", { name: "Open Lab Kubernetes" });
      assert.equal(await labKubernetes.getAttribute("href"), app.origin + "/kubernetes");
      assert.equal(await page.getByText("No cluster connected", { exact: true }).count(), 0);
      await labKubernetes.click();
      await page.getByRole("heading", { name: "Connected cluster", exact: true }).waitFor();
      assert.equal(new URL(page.url()).origin, app.origin);
      await page.goto(production.origin + "/");
      await page.getByRole("link", { name: "View project alerts" }).click();
      const picker = page.getByRole("button", { name: /^Filter projects,/ });
      const filter = page.getByRole("form", { name: "Project filter" });
      const alerts = page.getByRole("region", { name: "Recent alerts" });
      const labEvidence = alerts.getByRole("link", { name: "Review evidence" });
      await labEvidence.waitFor();
      assert.ok(tokenAudiences.has(reader.origin));
      await alerts.getByText("HTTP 503", { exact: true }).waitFor();
      await alerts.getByText("HTTP 504", { exact: true }).waitFor();
      await alerts.getByText("HTTP 500", { exact: true }).waitFor();
      assert.equal(await labEvidence.getAttribute("href"), app.origin + "/investigations/" + archive.id);
      assert.equal(await alerts.getByText(/HTTP (200|502)/).count(), 0);
      assert.equal(await picker.getAttribute("aria-label"), "Filter projects, All projects");
      const readsFromAll = alertFeedReads;

      await picker.click();
      const search = filter.getByRole("searchbox", { name: "Search projects" });
      const spacical = filter.getByRole("checkbox", { name: /Spacical Interiors/ });
      await search.waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      assert.equal(await filter.getByRole("checkbox").count(), 3);
      await search.fill("spacical-admin");
      assert.equal(await filter.getByRole("checkbox").count(), 1);
      await spacical.check();
      await search.press("Escape");
      assert.equal(await picker.getAttribute("aria-expanded"), "false");
      assert.ok(await picker.evaluate(element => document.activeElement === element));
      assert.equal(new URL(page.url()).search, "");

      await picker.click();
      await search.fill("fixture-project");
      assert.equal(await spacical.isChecked(), false);
      await spacical.check();
      await filter.getByRole("button", { name: "Apply" }).click();
      await page.waitForURL(/project=gcp-fixture-project/);
      await alerts.getByText("HTTP 503", { exact: true }).waitFor();
      await alerts.getByText("HTTP 504", { exact: true }).waitFor();
      assert.equal(await alerts.getByText("HTTP 500", { exact: true }).count(), 0);
      assert.equal(alertFeedReads, readsFromAll);
      assert.equal(await labEvidence.count(), 0);

      await picker.click();
      await search.fill("GKE lab");
      await filter.getByRole("checkbox", { name: /SignalDeck Lab/ }).check();
      await filter.getByRole("button", { name: "Apply" }).click();
      await page.waitForURL(url => url.searchParams.getAll("project").length === 2);
      assert.deepEqual(new URL(page.url()).searchParams.getAll("project"), ["lab", "gcp-fixture-project"]);
      await labEvidence.waitFor();
      await alerts.getByText("HTTP 503", { exact: true }).waitFor();
      await alerts.getByText("HTTP 504", { exact: true }).waitFor();
      assert.equal(await alerts.getByText("HTTP 500", { exact: true }).count(), 0);
      assert.equal(await picker.getAttribute("aria-label"), "Filter projects, 2 projects");

      await picker.click();
      await filter.getByRole("button", { name: "All projects" }).click();
      await filter.getByRole("button", { name: "Apply" }).click();
      await page.waitForURL(url => url.pathname === "/alerts" && !url.search);
      await alerts.getByText("HTTP 500", { exact: true }).waitFor();

      await page.goto(production.origin + "/alerts?project=cloud-run-spacical-interiors");
      await alerts.getByText("HTTP 504", { exact: true }).waitFor();
      assert.equal(await picker.getAttribute("aria-label"), "Filter projects, Spacical Interiors");
      await alerts.getByRole("listitem").filter({ hasText: "HTTP 503" }).getByRole("link", { name: "View request errors" }).click();
      await page.getByRole("heading", { name: "Recent server errors" }).waitFor();
      assert.match(page.url(), /errors=1/);

      const unknown = await page.goto(production.origin + "/alerts?project=unknown");
      assert.equal(unknown.status(), 404);
      assert.equal((await page.goto(production.origin + "/alerts?project=lab&project=unknown")).status(), 404);
      failAlertFeed = true;
      await page.goto(production.origin + "/alerts");
      await alerts.getByText("Alerts unavailable for SignalDeck Lab.").waitFor();
      await alerts.getByText("HTTP 503", { exact: true }).waitFor();
      failAlertFeed = false;

      const labSection = page.getByRole("region", { name: "SignalDeck Lab", exact: true });
      const mainNav = page.getByRole("navigation", { name: "Main navigation" });
      await page.goto(production.origin + "/");
      await labSection.getByRole("heading", { name: "Lab trace activity" }).waitFor();
      await page.getByRole("heading", { name: "Cloud Run request activity" }).first().waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await picker.click();
      await filter.getByRole("searchbox", { name: "Search projects" }).waitFor();
      assert.equal(await filter.evaluate(element => getComputedStyle(element).position), "absolute");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await filter.getByRole("searchbox", { name: "Search projects" }).press("Escape");

      await page.goto(production.origin + "/?project=gcp-fixture-project");
      await page.getByRole("heading", { name: "Cloud Run request activity" }).first().waitFor();
      assert.equal(await labSection.count(), 0);
      const fixtureCoverage = page.locator("#coverage-cloud-run-spacical-interiors").locator("..");
      await fixtureCoverage.getByText("Sampled traces").waitFor();
      await fixtureCoverage.getByText("Latest sample").waitFor();
      assert.ok(await fixtureCoverage.locator("time").count() >= 2);
      const requestCharts = page.getByRole("article", { name: "Cloud Run request activity" });
      const sampleChart = requestCharts.filter({ hasText: "Earlier requests may exist" });
      await sampleChart.waitFor();
      assert.equal(await sampleChart.locator(".activity-column--recorded").count(), 2);
      await requestCharts.filter({ hasText: "Past 24 hours" }).waitFor();
      await sampleChart.getByRole("link", { name: "View requests" }).click();
      const detailsChart = page.getByRole("article", { name: "Request activity", exact: true });
      await detailsChart.getByText(/Earlier requests may exist/).waitFor();
      assert.equal(await detailsChart.locator(".activity-column--recorded").count(), 2);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await page.goto(production.origin + "/?project=gcp-fixture-project");
      await mainNav.getByRole("link", { name: "Incidents", exact: true }).click();
      await page.waitForURL(url => url.pathname === "/incidents" && url.searchParams.get("project") === "gcp-fixture-project");
      await page.getByRole("heading", { name: "Server errors by revision" }).first().waitFor();
      assert.equal(await labSection.count(), 0);
      await page.goto(production.origin + "/incidents");
      await labSection.getByRole("link", { name: "Review saved evidence" }).waitFor();
      await page.getByRole("heading", { name: "Server errors by revision" }).first().waitFor();

      await page.goto(production.origin + "/correlation?project=lab&project=gcp-fixture-project");
      await page.getByRole("link", { name: "Review VM failover evidence" }).click();
      await page.waitForURL(url => url.pathname === "/correlation/vm-failover");
      assert.deepEqual(new URL(page.url()).searchParams.getAll("project"), ["lab", "gcp-fixture-project"]);
      await page.getByRole("link", { name: "Back to Correlation" }).click();
      await page.waitForURL(url => url.pathname === "/correlation");
      assert.deepEqual(new URL(page.url()).searchParams.getAll("project"), ["lab", "gcp-fixture-project"]);
      await labSection.getByRole("heading", { name: "Observed failed paths" }).waitFor();
      await labSection.locator(".project-path").filter({ hasText: "inventory" }).waitFor();
      const map = labSection.getByRole("figure", { name: "Application flow", exact: true });
      const inventory = map.getByRole("button", { name: /Service · lab inventory/ });
      await inventory.focus();
      await inventory.press("Enter");
      assert.equal(await inventory.getAttribute("aria-pressed"), "true");
      const connection = map.getByRole("region", { name: "Selected component evidence" });
      const spanLink = connection.getByRole("link", { name: "Open supporting trace" });
      await spanLink.waitFor();
      const mappedTrace = new URL(await spanLink.getAttribute("href"), production.origin);
      assert.equal(mappedTrace.searchParams.get("trace"), failure.traceId);
      assert.ok(mappedTrace.searchParams.has("at"));
      const cloudMap = page.locator("#project-source-cloud-run-spacical-interiors").locator("xpath=ancestor::section")
        .getByRole("figure", { name: "Application flow", exact: true });
      await cloudMap.getByRole("button", { name: /Revision.*spacical-interiors-fixture/ }).waitFor();
      await cloudMap.getByRole("button", { name: /Unidentified dependency/ }).waitFor();
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.getByRole("heading", { name: "Server errors by revision" }).first().waitFor();
      await labSection.getByRole("link", { name: "Open trace" }).click();
      await page.waitForURL(url => url.pathname === "/traces" && url.searchParams.get("trace") === failure.traceId);
      await labSection.locator(".waterfall-row").first().waitFor();
      assert.equal(await labSection.locator(".waterfall-row").count(), 3);
      assert.equal(new URL(page.url()).searchParams.getAll("project").length, 2);
      await labSection.getByRole("heading", { name: "Lab trace outcomes" }).waitFor();
      await page.getByText("This connection supplies request logs.", { exact: false }).first().waitFor();
      const spacicalRequests = page.getByRole("region", { name: "Spacical Interiors", exact: true }).first();
      await spacicalRequests.locator("code").filter({ hasText: appTraceFixture.traceId }).waitFor();
      const nativeTrace = spacicalRequests.getByRole("link", { name: "Open Trace Explorer" });
      assert.match(await nativeTrace.getAttribute("href"), /console\.cloud\.google\.com.*project=fixture-project/);
      assert.equal(await labSection.getByText(/private fixture/).count(), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

      await page.goto(production.origin + "/traces?project=gcp-fixture-project&trace=" + appTraceId);
      const appSpanView = page.locator("#project-source-cloud-run-spacical-interiors").locator("xpath=ancestor::section");
      await appSpanView.getByRole("heading", { name: "Spacical Interiors trace outcomes" }).waitFor();
      await appSpanView.locator(".waterfall-row").first().waitFor();
      assert.ok(await appSpanView.locator(".waterfall-row").count() >= 2);
      assert.equal(await labSection.count(), 0);
      const exactTraceQuery = new URLSearchParams({ project: "gcp-fixture-project", service: "spacical-interiors",
        at: new Date().toISOString(), trace: appTraceId });
      await page.goto(production.origin + "/traces?" + exactTraceQuery);
      await page.getByRole("navigation", { name: "Incident time range" }).getByText(/spacical-interiors/).waitFor();
      await appSpanView.locator(".waterfall-row").first().waitFor();
      assert.equal(await appSpanView.locator(".trace-link").count(), 1);
      assert.equal(await page.locator("#project-source-cloud-run-spacical-admin").count(), 0);
      const logPivot = new URL(await mainNav.getByRole("link", { name: "Logs", exact: true }).getAttribute("href"), production.origin);
      assert.equal(logPivot.searchParams.get("at"), exactTraceQuery.get("at"));
      assert.equal(logPivot.searchParams.get("service"), "spacical-interiors");

      await page.goto(production.origin + "/logs?project=gcp-fixture-project");
      const requestLogs = page.locator("#project-source-cloud-run-spacical-interiors").locator("xpath=ancestor::section");
      await requestLogs.getByText("HTTP 503", { exact: true }).waitFor();
      await requestLogs.getByText("GET request", { exact: true }).first().waitFor();
      assert.equal(await requestLogs.getByText("HTTP 502", { exact: true }).count(), 0);
      await requestLogs.getByText("stderr", { exact: true }).waitFor();
      assert.equal(await requestLogs.getByText("stderr", { exact: true }).count(), 1);
      assert.equal(await requestLogs.getByText(/private fixture container body/).count(), 0);
      await requestLogs.getByText(/Matched GET request.*HTTP 503/).waitFor();
      await requestLogs.getByText(/Matched span/).waitFor();
      await requestLogs.getByText("stderr-event", { exact: true }).waitFor();
      await requestLogs.getByRole("link", { name: "Open matched trace" }).click();
      await page.waitForURL(url => url.pathname === "/traces" && url.searchParams.get("trace") === appTraceFixture.traceId);
      await appSpanView.locator(".waterfall-row").first().waitFor();
      assert.equal(await appSpanView.locator(".trace-link").count(), 1);
      assert.equal(await page.locator("#project-source-cloud-run-spacical-admin").count(), 0);
      assert.equal(await labSection.count(), 0);

      const olderTrace = randomBytes(16).toString("hex");
      await db.query(`
        INSERT INTO public.telemetry_events
          (workspace_id, signal_type, service_name, environment, message, trace_id, span_id,
           duration_ms, status_code, attributes, observed_at)
        SELECT 'default', 'trace', 'trace-picker-fixture', 'lab', 'POST',
          CASE WHEN i = 0 THEN $1 ELSE md5($1 || i::text) END, left(md5(i::text), 16),
          17, 200, '{"http.request.method":"POST","otel.span.kind":2}',
          CASE WHEN i = 0 THEN now() - interval '30 minutes' ELSE now() - i * interval '2 seconds' END
        FROM generate_series(0, 51) AS i
      `, [olderTrace]);
      await page.goto(production.origin + "/traces?project=lab&minutes=60");
      const labTraceLinks = labSection.locator(".trace-link");
      const waterfall = labSection.locator(".project-trace-layout article");
      await labTraceLinks.first().waitFor();
      assert.equal(await labTraceLinks.count(), 50);
      const firstTraceHref = await labTraceLinks.first().getAttribute("href");
      const secondTraceHref = await labTraceLinks.nth(1).getAttribute("href");
      const firstTraceId = new URL(firstTraceHref, production.origin).searchParams.get("trace");
      const secondTraceId = new URL(secondTraceHref, production.origin).searchParams.get("trace");
      assert.notEqual(firstTraceId, secondTraceId);
      await waterfall.getByText(firstTraceId, { exact: true }).waitFor();
      await labTraceLinks.nth(1).getByText("POST · HTTP 200", { exact: true }).waitFor();
      assert.equal(await labTraceLinks.nth(1).locator("time").count(), 1);
      await labTraceLinks.nth(1).click();
      await waterfall.getByText(secondTraceId, { exact: true }).waitFor();
      assert.equal(await waterfall.getByText(firstTraceId, { exact: true }).count(), 0);
      await page.goto(production.origin + "/traces?project=lab&minutes=60&trace=" + olderTrace);
      await waterfall.getByText(olderTrace, { exact: true }).waitFor();
      assert.equal(await labTraceLinks.count(), 51);
      assert.equal(await labTraceLinks.first().getAttribute("aria-current"), "page");
      await page.getByRole("link", { name: "15 min", exact: true }).click();
      await labSection.getByText("The selected trace is unavailable for Lab in this time range.").waitFor();
      assert.equal(await waterfall.count(), 0);
      assert.equal(await labTraceLinks.count(), 50);
      await page.getByRole("link", { name: "1 hour", exact: true }).click();
      await waterfall.getByText(olderTrace, { exact: true }).waitFor();
      await db.query("DELETE FROM public.telemetry_events WHERE workspace_id = 'default' AND service_name = 'trace-picker-fixture'");

      failProjectSpans = true;
      await page.goto(production.origin + "/traces");
      await labSection.getByText("The Lab span feed is unavailable.").waitFor();
      await page.getByRole("heading", { name: "Cloud Run request activity" }).first().waitFor();
      failProjectSpans = false;
      await db.query("DELETE FROM public.telemetry_events WHERE id = $1", [observedDependency.id]);

      await page.goto(production.origin + "/incidents?project=gcp-fixture-project");
      await page.getByRole("link", { name: "Incident history", exact: true }).click();
      await page.waitForURL(url => url.pathname === "/incidents/history" && url.searchParams.get("project") === "gcp-fixture-project");
      const runArchive = page.getByRole("region", { name: "Spacical Interiors", exact: true });
      const rca = runArchive.locator(`a[href$="/${savedSpacical.id}?workspace=spacical-production"]`);
      await rca.click();
      await page.getByText(/Cloud Run attributed an affected request to an instance that failed to start/).waitFor();
      await page.getByRole("heading", { name: "Preserved evidence timeline" }).waitFor();
      await page.locator(".evidence-record summary").filter({ hasText: "HTTP 500" }).click();
      await page.getByText(/provider-startup/).waitFor();
      await page.getByText("Technical findings", { exact: true }).click();
      await page.locator(".investigation-technical").getByText("Unverified", { exact: true }).waitFor();
      const file = await page.getByRole("link", { name: "Download draft postmortem" }).getAttribute("href");
      const download = await page.request.get(production.origin + file);
      assert.equal(download.status(), 200);
      assert.match(await download.text(), /failed to start/);
      await production.stop();
      const restartedProduction = await productionDashboard();
      await page.goto(restartedProduction.origin + "/investigations?project=gcp-fixture-project");
      await runArchive.getByText("Mechanism verified").waitFor();
      await runArchive.getByText("Evidence captured").waitFor();
      assert.equal(await page.getByRole("region", { name: "SignalDeck Lab", exact: true }).count(), 0);

      const probeTarget = endpointTarget({
        SIGNALDECK_WORKSPACE_ID: "spacical-production", SIGNALDECK_ENDPOINT_SERVICE: "spacical-interiors",
        SIGNALDECK_ENDPOINT_URL: "https://fixture.example/", SIGNALDECK_ENDPOINT_EXPECTED_TEXT: "Expected homepage",
      });
      let failureMode = "iap";
      const fixture = await serve(t, (req, res) => {
        if (failureMode === "iap" && req.url === "/public") {
          res.writeHead(502, { "X-Goog-IAP-Generated-Response": "true" });
          res.end("<p>Empty Google Account OAuth client ID(s)/secret(s).</p>private fixture body");
        } else if (failureMode === "generic" && req.url === "/public") {
          res.writeHead(503).end("generic edge failure");
        } else {
          res.writeHead(200).end("Expected homepage");
        }
      });
      const probeUrl = new URL(dbUrl);
      probeUrl.username = "signaldeck_endpoint_probe";
      probeUrl.password = probePassword;
      const probeClient = new pg.Client({ connectionString: probeUrl.href });
      await probeClient.connect();
      t.after(() => probeClient.end());
      const probeStart = Math.floor(Date.now() / 60_000) * 60_000 - 5 * 60_000;
      const sample = async offset => {
        const result = await observeEndpoint(probeTarget, {
          fetcher: (url, options) => {
            assert.equal(url.href, probeTarget.url.href);
            return fetch(fixture + "/public", options);
          },
        });
        return { ...result, observedAt: new Date(probeStart + offset * 60_000).toISOString() };
      };
      assert.equal((await fetch(fixture + "/backend")).status, 200);
      const alertUrl = restartedProduction.origin + "/alerts?project=gcp-fixture-project";
      await page.goto(alertUrl);
      const endpointAlerts = page.getByRole("region", { name: "Public endpoint alerts · Spacical Interiors" });
      await endpointAlerts.getByText("No public endpoint incidents recorded.").waitFor();
      for (const scope of ["other", "default", "spacical-production&workspace=other"]) {
        const excluded = await page.request.get(restartedProduction.origin + "/api/project-endpoint-alerts?workspace=" + scope);
        assert.equal(excluded.status(), 404);
      }
      for (const scope of ["other", "spacical-production&workspace=other"]) {
        const excluded = await page.request.get(restartedProduction.origin + "/api/project-incidents?workspace=" + scope);
        assert.equal(excluded.status(), 404);
      }
      const incidentViews = await Promise.all([
        ["/", "Latest incidents"], ["/incidents", "Saved incidents"],
      ].map(async ([path, title]) => {
        const tab = await browser.newPage();
        const url = restartedProduction.origin + path + "?project=gcp-fixture-project";
        await tab.clock.install();
        await tab.goto(url, { waitUntil: "networkidle" });
        const section = tab.getByRole("region", { name: `${title} · Spacical Interiors` });
        await section.getByRole("link", { name: "Review saved RCA" }).first().waitFor();
        const row = section.getByRole("listitem").filter({ hasText: "Public endpoint failure · spacical-interiors" });
        assert.equal(await row.count(), 0);
        return { tab, url, row };
      }));
      const failureSample = await sample(0);
      await assert.rejects(probeClient.query("SELECT * FROM public.endpoint_monitors"), error => error.code === "42501");
      await assert.rejects(persistEndpointObservation(probeClient, { ...probeTarget, workspace: "other" }, failureSample),
        error => error.code === "42501");
      assert.equal(await persistEndpointObservation(probeClient, probeTarget, failureSample), "opened");
      assert.equal(await persistEndpointObservation(probeClient, probeTarget, failureSample), "duplicate");

      const auditTarget = endpointAuditTarget(probeTarget, {
        SIGNALDECK_GCP_PROJECT_ID: "fixture-project",
        SIGNALDECK_CLOUD_RUN_REGION: "us-central1",
        SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW: "projects/fixture-project/locations/global/buckets/fixture/views/endpoint-audit",
      });
      const auditTimestamp = new Date(probeStart - 86_000).toISOString();
      const auditOptions = {
        token: "fixture",
        fetcher: async () => Response.json({ entries: [{
          insertId: "fixture-iap-update",
          timestamp: auditTimestamp,
          logName: "projects/fixture-project/logs/cloudaudit.googleapis.com%2Factivity",
          resource: { type: "cloud_run_revision", labels: {
            project_id: "fixture-project", location: "us-central1", service_name: "spacical-interiors",
          } },
          protoPayload: { private: "private fixture audit field" },
        }] }),
      };
      await assert.rejects(probeClient.query("SELECT * FROM public.endpoint_audit_targets"), error => error.code === "42501");
      for (const mismatch of [
        { workspace: "other" }, { region: "us-west1" }, { service: "unrelated-service" }, { project: "other-project" },
      ]) {
        await assert.rejects(captureEndpointAudit(probeClient, { ...auditTarget, ...mismatch }, auditOptions),
          error => error.code === "42501");
      }
      assert.equal(await captureEndpointAudit(probeClient, auditTarget, {
        token: "fixture", fetcher: async () => Response.json({}),
      }), false);

      const concurrentProbeClient = new pg.Client({ connectionString: probeUrl.href });
      await concurrentProbeClient.connect();
      try {
        const results = await Promise.all([
          captureEndpointAudit(probeClient, auditTarget, auditOptions),
          captureEndpointAudit(concurrentProbeClient, auditTarget, auditOptions),
        ]);
        assert.deepEqual(results.sort(), [false, true]);
      } finally {
        await concurrentProbeClient.end();
      }
      const { rows: [auditFinding] } = await db.query(`
        SELECT i.initiating_change, i.initiating_actor, e.payload
        FROM public.investigations i
        JOIN public.investigation_evidence e ON i.id = e.investigation_id AND i.workspace_id = e.workspace_id
        WHERE e.source_event_id = 'cloud-run-audit:fixture-iap-update'
      `);
      assert.equal(auditFinding.initiating_change, null);
      assert.equal(auditFinding.initiating_actor, null);
      assert.deepEqual(auditFinding.payload, {
        provider: "cloud_run_audit", project: "fixture-project", region: "us-central1",
        service: "spacical-interiors", provider_insert_id: "fixture-iap-update",
        method: "google.cloud.run.v1.Services.ReplaceService", iap_enabled: true,
      });

      const availabilityPath = "/v1/project-availability?workspace=spacical-production";
      assert.equal((await requestFeed(availabilityPath, alertFeedKey)).status, 401);
      assert.equal((await requestFeed("/v1/project-availability?workspace=other", projectArchiveKey)).status, 404);
      const failedStats = (await (await requestFeed(availabilityPath, projectArchiveKey)).json()).endpoints[0];
      assert.equal(failedStats.samples, 1);
      assert.equal(failedStats.healthy, 0);
      assert.equal(failedStats.incidents, 1);
      assert.ok(Number.isFinite(failedStats.mttd_seconds));
      assert.equal(failedStats.mttr_seconds, null);

      await endpointAlerts.getByText(/because OAuth client credentials were unavailable/).waitFor({ timeout: 25_000 });
      assert.equal(page.url(), alertUrl);
      assert.equal(await endpointAlerts.getByRole("link", { name: "Review endpoint RCA" }).count(), 1);
      const detectedRca = await endpointAlerts.getByRole("link", { name: "Review endpoint RCA" }).getAttribute("href");
      for (const { tab, url, row } of incidentViews) {
        await tab.bringToFront();
        await tab.clock.fastForward(15_100);
        await row.getByText("detected", { exact: true }).waitFor();
        assert.equal(await row.getByRole("link", { name: "Review saved RCA" }).getAttribute("href"), detectedRca);
        assert.equal(tab.url(), url);
        await tab.close();
      }
      await page.goto(restartedProduction.origin + "/incidents?project=gcp-fixture-project");
      const savedSection = page.getByRole("region", { name: "Saved incidents · Spacical Interiors" });
      const detectedRow = savedSection.getByRole("listitem").filter({ hasText: "Public endpoint failure · spacical-interiors" });
      const incidentRca = detectedRow.getByRole("link", { name: "Review saved RCA" });
      assert.equal(await incidentRca.getAttribute("href"), detectedRca);
      await incidentRca.click();
      const changeStep = page.getByRole("button", { name: /Change Change records available/ });
      await changeStep.click();
      const changeDrawer = page.getByRole("dialog", { name: "Change records available" });
      await changeDrawer.getByText("Causal link unverified", { exact: true }).waitFor();
      await changeDrawer.getByRole("button", { name: /Cloud Run audit recorded a service update enabling IAP/ }).click();
      await changeDrawer.waitFor({ state: "hidden" });
      const openRecord = page.locator("#preserved-evidence .evidence-record[open]");
      await openRecord.getByText("cloud-run-audit:fixture-iap-update", { exact: true }).waitFor();
      assert.equal(await page.getByText(/private fixture audit field/).count(), 0);
      const failureStep = page.getByRole("button", { name: /Failure Mechanism identified/ });
      await failureStep.click();
      const drawer = page.getByRole("dialog", { name: "Mechanism identified" });
      await drawer.getByText(/OAuth client credentials were unavailable/).waitFor();
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden" });
      assert.ok(await failureStep.evaluate(element => element === document.activeElement));
      await failureStep.click();
      await drawer.getByRole("button", { name: /Public endpoint check failed/ }).click();
      await drawer.waitFor({ state: "hidden" });
      await page.getByText(/iap_oauth_credentials_missing/).waitFor();
      const failureRecord = page.locator(".evidence-record[open] summary").filter({ hasText: "Public endpoint check failed" });
      assert.ok(await failureRecord.evaluate(element => element === document.activeElement));
      assert.equal(await page.getByText(/private fixture body/).count(), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await page.getByRole("link", { name: "Application flow around failure" }).click();
      await page.getByRole("navigation", { name: "Incident time range" }).getByText(/spacical-interiors/).waitFor();
      await page.getByRole("figure", { name: "Application flow", exact: true }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("at"), failureSample.observedAt);
      assert.equal(await page.locator("#project-source-cloud-run-spacical-admin").count(), 0);
      await page.goto(restartedProduction.origin + detectedRca);
      await page.getByRole("link", { name: "Request logs around failure" }).click();
      await page.getByRole("navigation", { name: "Incident time range" }).getByText(/spacical-interiors/).waitFor();
      await page.getByRole("heading", { name: "Request logs" }).waitFor();
      assert.equal(new URL(page.url()).searchParams.get("at"), failureSample.observedAt);
      assert.equal(await page.locator("#project-source-cloud-run-spacical-admin").count(), 0);
      await page.goto(restartedProduction.origin + detectedRca);

      failureMode = "healthy";
      assert.equal(await persistEndpointObservation(probeClient, probeTarget, await sample(1)), "recorded");
      assert.equal(await persistEndpointObservation(probeClient, probeTarget, await sample(2)), "resolved");
      await page.reload();
      await page.getByRole("button", { name: /Recovery Recovery confirmed/ }).click();
      await page.getByRole("dialog", { name: "Recovery confirmed" }).getByRole("button", { name: /Public endpoint recovered/ }).waitFor();
      await page.goto(restartedProduction.origin + "/incidents/history?project=gcp-fixture-project");
      await page.getByText(/Observed availability.*66.67%.*SLA target.*99.9%/).waitFor();
      const recoveredStats = (await (await requestFeed(availabilityPath, projectArchiveKey)).json()).endpoints[0];
      assert.equal(recoveredStats.healthy, 2);
      assert.equal(recoveredStats.samples, 3);
      assert.equal(recoveredStats.incidents, 1);
      assert.equal(recoveredStats.resolved_incidents, 1);
      assert.equal(recoveredStats.mttr_seconds, 120);

      failureMode = "generic";
      assert.equal(await persistEndpointObservation(probeClient, probeTarget, await sample(3)), "recorded");
      assert.equal(await persistEndpointObservation(probeClient, probeTarget, await sample(4)), "opened");
      const feedPath = "/v1/project-investigations?workspace=spacical-production&origin=endpoint";
      const endpointFeed = await (await requestFeed(feedPath, projectArchiveKey)).json();
      assert.equal(endpointFeed.investigations.length, 2);
      assert.equal(endpointFeed.investigations[0].has_verified_mechanism, false);
      assert.equal(endpointFeed.investigations[0].finding, null);
      const genericPath = `/v1/project-investigations/${endpointFeed.investigations[0].id}?workspace=spacical-production`;
      const genericIncident = await (await requestFeed(genericPath, projectArchiveKey)).json();
      assert.deepEqual(genericIncident.evidence.map(item => item.payload.diagnostic),
        ["unexpected_status", "unexpected_status"]);

      const noTraces = await page.goto(app.origin + "/traces?service=missing-fixture");
      assert.equal(noTraces.status(), 200);
      await page.getByRole("heading", { name: "No matching traces" }).waitFor();
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(app.origin + "/");
      const navigation = page.getByRole("navigation", { name: "Main navigation" });
      assert.equal(await navigation.getByRole("link", { name: "Overview" }).getAttribute("aria-current"), "page");
      await page.getByRole("heading", { name: "Trace activity" }).waitFor();
      const recordedBucket = page.getByRole("img", { name: /2 spans, 2 failed/ });
      await recordedBucket.focus();
      await recordedBucket.locator(".activity-tooltip").waitFor();
      const motion = () => recordedBucket.locator(".activity-stack").evaluate(bar => getComputedStyle(bar).animationName);
      await page.emulateMedia({ reducedMotion: "no-preference" });
      assert.equal(await motion(), "signaldeck-grow-height");
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await motion(), "none");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
      await navigation.getByRole("link", { name: "Incidents" }).click();
      await page.setViewportSize({ width: 1280, height: 720 });
      const active = page.locator("a[href^='/incidents/']").filter({ hasText: /checkout ·/ });
      const detailPath = await active.getAttribute("href");
      assert.match(detailPath, /^\/incidents\/[a-f0-9-]{36}$/);
      await active.click();
      await page.waitForURL(url => url.pathname === detailPath);
      await page.getByRole("region", { name: "Linked investigations" }).waitFor();
      await page.waitForLoadState("networkidle");
      const lifecycle = page.locator(".lifecycle-card");
      await lifecycle.getByPlaceholder("Assign incident commander").fill("Fixture responder");
      const assign = page.waitForResponse(response => response.request().method() === "PATCH");
      await lifecycle.getByRole("button", { name: "Assign" }).click();
      const assignment = await assign;
      assert.equal(assignment.status(), 200);
      assert.equal((await assignment.json()).incident.owner, "Fixture responder");
      await lifecycle.getByRole("button", { name: "mitigated" }).click();
      await lifecycle.locator(".lifecycle-mitigated").waitFor();
      const note = "Mitigated the controlled checkout failure";
      await lifecycle.getByPlaceholder("Add an investigation update, decision, or mitigation note...").fill(note);
      await lifecycle.getByRole("button", { name: "Add timeline note" }).click();
      await page.getByRole("region", { name: "Responder notes" }).getByText(note).waitFor();

      const linked = page.getByRole("region", { name: "Linked investigations" });
      async function attach(id) {
        await linked.getByLabel("Saved investigation ID").fill(id);
        await linked.getByRole("button", { name: "Link investigation" }).click();
      }
      await attach(foreignArchive.id);
      await linked.getByText("Enter a saved investigation ID for this service and environment.").waitFor();
      await attach(archive.id);
      await linked.getByText("Investigation linked.", { exact: true }).waitFor();
      await linked.getByRole("link", { name: "Saved investigation " + archive.id }).click();
      await page.getByText(/Check serving health and recent changes for inventory/).waitFor();
      await page.getByRole("link", { name: "Open incident response" }).click();

      const successful = traceFixture(200);
      await postTrace(successful);
      await linked.getByLabel("Successful trace ID from the last hour").fill(successful.traceId);
      await linked.getByRole("button", { name: "Verify recovery" }).click();
      await linked.getByText("Recovery check saved to responder notes.").waitFor();
      const notes = page.getByRole("region", { name: "Responder notes" });
      await notes.getByText(new RegExp(successful.traceId)).waitFor();
      await linked.getByLabel("Successful trace ID from the last hour").fill(successful.traceId);
      await linked.getByRole("button", { name: "Verify recovery" }).click();
      await linked.getByText("The check was already saved or the incident status changed.").waitFor();
      await lifecycle.getByRole("button", { name: "resolved" }).click();
      await lifecycle.locator(".lifecycle-resolved").waitFor();

      await app.stop();
      const restarted = await dashboard();
      await postTrace(failure);
      await page.goto(restarted.origin + "/incidents");
      await page.getByRole("heading", { name: "No active incident", exact: true }).waitFor();
      const { rows } = await db.query(`
        SELECT id,status,owner,resolved_at,notes FROM public.incidents
        WHERE workspace_id='default' AND service_name='checkout'
      `);
      assert.equal(rows.length, 1);
      const [closed] = rows;
      assert.equal(detailPath, "/incidents/" + closed.id);
      assert.equal(closed.status, "resolved");
      assert.equal(closed.owner, "Fixture responder");
      assert.ok(closed.resolved_at);
      assert.ok(closed.notes.some(entry => entry.message === note));
      const checks = closed.notes.flatMap(entry => entry.recovery_validation ? [entry.recovery_validation] : []);
      assert.equal(checks.length, 1);
      const { rows: evidence } = await db.query(`
        SELECT source_event_id,payload FROM public.investigation_evidence
        WHERE workspace_id='default' AND investigation_id=$1
      `, [archive.id]);
      assert.equal(evidence.length, 2);
      const failedServer = evidence.find(item => item.payload.span_kind === "2");
      const { rows: [probe] } = await db.query("SELECT id FROM public.telemetry_events WHERE trace_id=$1", [successful.traceId]);
      assert.equal(checks[0].failed_source_id, failedServer.source_event_id);
      assert.equal(checks[0].telemetry_source_id, probe.id);

      await db.query("UPDATE public.telemetry_events SET created_at=now()-interval '8 days' WHERE workspace_id='default'");
      await db.query("CALL public.cleanup_old_telemetry(7)");
      await page.goto(restarted.origin + detailPath);
      await lifecycle.locator(".lifecycle-resolved").waitFor();
      await notes.getByText(new RegExp(successful.traceId)).waitFor();
      await linked.getByRole("link", { name: "Saved investigation " + archive.id }).click();
      await page.getByText(new RegExp(failedServer.source_event_id)).first().waitFor();

      // A simulated firewall drops the Pod source while the same Pod succeeds with the node source.
      const egress = gkeEgressFixture();
      assert.equal(egress.simulated.failureAccepted, false);
      assert.equal(egress.simulated.controlAccepted, true);
      await postTrace({ body: egress.traces, count: 4 });
      const correlation = app.origin + "/correlation?minutes=15";
      const panel = page.locator("article.panel").filter({
        has: page.getByRole("heading", { name: /Root-cause investigation/ }),
      });
      await page.goto(correlation);
      await panel.getByText("Cause unverified", { exact: true }).waitFor();

      const [snapshot, deniedProbe, deny, acceptedProbe, allow] = egress.logs.resourceLogs[0].scopeLogs[0].logRecords;
      async function sendObservations(observations, path = "/v1/network-evidence", key = networkKey, status = 202) {
        const resource = egress.logs.resourceLogs[0].resource;
        const origin = path === "/v1/network-evidence" ? networkReceiver.origin : ingest.origin;
        const response = await fetch(origin + path, {
          method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
          body: JSON.stringify({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: observations }] }] }),
        });
        assert.equal(response.status, status);
        if (status === 202) assert.equal((await response.json()).accepted, observations.length);
      }
      const fabricated = [snapshot, deniedProbe, deny, acceptedProbe, allow].map((event, index) => {
        const copy = structuredClone(event);
        copy.attributes.push({ key: "signaldeck.network.verified_origin", value: {
          stringValue: ["gke_policy_read", "instrumented_probe", "gcp_firewall_log", "instrumented_probe", "gcp_firewall_log"][index],
        } });
        return copy;
      });
      await sendObservations(fabricated, "/v1/network-evidence", ingestKey, 401);
      await sendObservations(fabricated, "/v1/logs", ingestKey);
      await page.reload();
      await panel.getByText("Cause unverified", { exact: true }).waitFor();

      const unrelatedDeny = structuredClone(deny);
      unrelatedDeny.attributes.find(item => item.key === "source.port").value.intValue = "42600";
      await sendObservations([deniedProbe, unrelatedDeny, acceptedProbe, allow]);
      await page.reload();
      await panel.getByText("Cause unverified", { exact: true }).waitFor();

      const otherNodeSnapshot = structuredClone(snapshot);
      otherNodeSnapshot.attributes.find(item => item.key === "k8s.node.name").value.stringValue = "unrelated-node";
      await sendObservations([deny, otherNodeSnapshot]);
      await page.reload();
      await panel.getByRole("heading", { name: "checkout could not reach payments" }).waitFor();
      await panel.getByText("We confirmed the firewall block. The GKE setting behind it is still unknown.").waitFor();
      assert.equal(await panel.getByText("GKE Pod traffic lacked IP masquerading", { exact: true }).count(), 0);

      await sendObservations([snapshot]);
      await page.reload();
      await panel.getByRole("heading", { name: "checkout could not reach payments" }).waitFor();
      await panel.getByText("The GKE network settings kept the Pod’s own IP address on traffic to this destination.").waitFor();
      await panel.getByText("The firewall accepted the node’s IP address, and the same application request succeeded.").waitFor();
      await panel.getByText(/The change that led to the failure is still unknown/).waitFor();
      assert.equal(await panel.locator("details").getAttribute("open"), null);
      const diagram = panel.getByRole("figure", { name: "Traffic diagram" });
      await diagram.getByRole("heading", { name: "Traffic diagram" }).waitFor();
      await panel.getByRole("link", { name: "View traffic diagram" }).click();
      assert.equal(new URL(page.url()).hash, "#traffic-diagram");
      assert.equal(await panel.locator("details").getAttribute("open"), null);
      assert.equal(await page.getByRole("heading", { name: "Causal model" }).isVisible(), false);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
      const evidenceDisclosure = panel.getByText("Open technical RCA", { exact: true });
      await evidenceDisclosure.focus();
      await page.keyboard.press("Enter");
      await panel.getByRole("heading", { name: "GKE Pod traffic lacked IP masquerading" }).waitFor();
      await panel.getByText(/firewall with Pod source 10\.52\.4\.17, outside 10\.10\.0\.0\/24/).waitFor();
      await panel.getByText(/while preserving the approved firewall source range/).waitFor();
      await panel.getByRole("heading", { name: "Evidence chain" }).waitFor();
      const failedPath = diagram.locator(".rca-path-denied");
      const controlPath = diagram.locator(".rca-path-allowed");
      await failedPath.getByText("10.52.4.17:41501", { exact: true }).waitFor();
      await failedPath.getByText("HTTP 500", { exact: true }).waitFor();
      await controlPath.getByText("10.10.0.14:41502", { exact: true }).waitFor();
      await controlPath.getByText("HTTP 200", { exact: true }).waitFor();
      assert.ok(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1));
      await page.setViewportSize({ width: 1280, height: 720 });
      const { rows: policy } = await db.query(`
        SELECT id FROM public.telemetry_events WHERE workspace_id='default'
          AND attributes->>'event.name'='signaldeck.gke.snat_snapshot'
          AND attributes->>'k8s.node.name'='fixture-node'
          AND attributes->>'signaldeck.network.verified_origin'='gke_policy_read'
      `);
      assert.equal(policy.length, 1);
      const displayed = await panel.locator("small").allTextContents();
      assert.equal(displayed.filter(value => value.includes("Source ID:")).length, 8);
      assert.ok(displayed.includes("Source ID: " + policy[0].id));
      // In Autopilot the cause can be a NoSNAT destination policy even with the managed agent present.
      await db.query("DELETE FROM public.telemetry_events WHERE workspace_id='default'");
      const autopilot = sharedVpcEgressFixture();
      autopilot.attempts.receiver.vpc = autopilot.vpc;
      await postTrace({ body: autopilot.traces, count: 4 });
      const { control, ...passiveAttempts } = autopilot.attempts;
      const denial = buildEgressEvidence(passiveAttempts, autopilot.entries, autopilot.snapshot);
      assert.equal(denial.status, "firewall_denied");
      const denialLogs = denial.payload.resourceLogs[0].scopeLogs[0].logRecords;
      await sendObservations(denialLogs);
      await page.reload();
      await panel.getByText("Node-source connectivity and application recovery are unverified.").waitFor();
      await panel.getByText("Shared VPC path", { exact: true }).waitFor();
      await panel.getByText("fixture-workload", { exact: true }).waitFor();
      await panel.getByText("fixture-network-host/shared-services", { exact: true }).waitFor();
      await panel.getByText("fixture-data", { exact: true }).waitFor();
      await panel.getByText("Open technical RCA", { exact: true }).click();
      await panel.getByText("Firewall denial confirmed", { exact: true }).waitFor();
      await panel.getByText("Original record: gcp-firewall:fixture-network-host:fixture-firewall-deny", { exact: true }).waitFor();
      assert.equal(await panel.getByRole("figure", { name: "Traffic diagram" }).count(), 0);
      // A late control can corroborate the already stored passive denial.

      const unrelatedPolicy = structuredClone(autopilot.snapshot);
      unrelatedPolicy.policies[0].spec.destinations[0].cidr = "203.0.113.0/24";
      const partial = buildEgressEvidence(autopilot.attempts, autopilot.entries, unrelatedPolicy);
      assert.equal(partial.status, "firewall_pair_only");
      await sendObservations(partial.payload.resourceLogs[0].scopeLogs[0].logRecords);
      await page.reload();
      await panel.getByText("We confirmed the firewall block. The GKE setting behind it is still unknown.").waitFor();
      await panel.getByText("Open technical RCA", { exact: true }).click();
      await panel.getByText("GKE setting remains unverified", { exact: true }).waitFor();
      assert.equal(await panel.getByRole("link", { name: "GKE configuration record" }).count(), 0);
      const complete = buildEgressEvidence(autopilot.attempts, autopilot.entries, autopilot.snapshot);
      assert.equal(complete.status, "policy_observed");
      const normalized = complete.payload.resourceLogs[0].scopeLogs[0].logRecords;
      await sendObservations([normalized.at(-1)]);
      await page.reload();
      await panel.getByRole("heading", { name: "checkout could not reach payments" }).waitFor();
      await panel.getByText("Open technical RCA", { exact: true }).click();
      await panel.getByRole("heading", { name: "GKE Pod traffic lacked IP masquerading" }).waitFor();
      await panel.getByText(/GKE Autopilot NoSNAT policy preserved the Pod source for this destination/).first().waitFor();
      await panel.getByText("Original record: k8s:fixture-nat-policy:42", { exact: true }).waitFor();
      await panel.getByText("Original record: gcp-firewall:fixture-network-host:fixture-firewall-deny", { exact: true }).waitFor();
      await panel.getByText("198.51.100.23/32", { exact: true }).waitFor();
      await panel.getByRole("link", { name: "GKE configuration record", exact: true }).click();
      const targeted = panel.locator(".rca-source-list li:target");
      await targeted.getByText("Original record: k8s:fixture-nat-policy:42", { exact: true }).waitFor();
      console.log("The RCA identified the GKE Standard and Autopilot fixture mechanisms from their observations. The visible traffic diagram worked while the technical RCA was closed, and the evidence chain linked to original records.");
    } finally {
      await browser.close();
    }
  });
