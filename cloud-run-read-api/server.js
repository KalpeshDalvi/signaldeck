import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import pg from "pg";

const required = ["PGHOST", "PGDATABASE", "PGUSER", "PGPASSWORD", "SIGNALDECK_READ_KEY", "SIGNALDECK_WORKSPACE_ID"];
for (const name of required) if (!process.env[name]) throw new Error(`Missing ${name}`);
const port = Number(process.env.PORT || 8080);
const workspace = process.env.SIGNALDECK_WORKSPACE_ID;
const key = process.env.SIGNALDECK_READ_KEY;
const alertFeedKey = process.env.SIGNALDECK_ALERT_FEED_KEY;
const projectSpansKey = process.env.SIGNALDECK_PROJECT_SPANS_KEY;
if (alertFeedKey && alertFeedKey === key) throw new Error("Alert feed requires a distinct read key");
if (projectSpansKey && (projectSpansKey === key || projectSpansKey === alertFeedKey)) {
  throw new Error("Project spans require a distinct read key");
}
const projectArchiveKey = process.env.SIGNALDECK_PROJECT_ARCHIVE_KEY;
const appSpansKey = process.env.SIGNALDECK_APP_SPANS_KEY;
const kubernetesKey = process.env.SIGNALDECK_PROJECT_KUBERNETES_KEY;
const kubernetesCluster = process.env.SIGNALDECK_PROJECT_KUBERNETES_CLUSTER;
const kubernetesNamespace = process.env.SIGNALDECK_PROJECT_KUBERNETES_NAMESPACE;
const kubeLabel = value => typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
if (kubernetesKey && ([key, alertFeedKey, projectSpansKey, projectArchiveKey, appSpansKey].includes(kubernetesKey) ||
    !kubeLabel(kubernetesCluster) || !kubeLabel(kubernetesNamespace))) {
  throw new Error("Project Kubernetes requires a distinct key, a cluster and a namespace");
}
const appSpansWorkspace = process.env.SIGNALDECK_APP_SPANS_WORKSPACE;
if (appSpansKey && ([key, alertFeedKey, projectSpansKey, projectArchiveKey].includes(appSpansKey) ||
    !appSpansWorkspace || appSpansWorkspace === "default" || appSpansWorkspace === workspace ||
    !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(appSpansWorkspace))) {
  throw new Error("Application spans require a distinct key and a dedicated workspace");
}
const archiveWorkspaces = new Set((process.env.SIGNALDECK_PROJECT_ARCHIVE_WORKSPACES ?? "")
  .split(",").map(value => value.trim()).filter(Boolean));
if (projectArchiveKey && ([key, alertFeedKey, projectSpansKey].includes(projectArchiveKey) ||
    !archiveWorkspaces.size || archiveWorkspaces.size > 30 ||
    [...archiveWorkspaces].some(value => !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(value)))) {
  throw new Error("Project archive requires a distinct key and an explicit workspace allowlist");
}
const pool = new pg.Pool({
  host: process.env.PGHOST, database: process.env.PGDATABASE,
  user: process.env.PGUSER, password: process.env.PGPASSWORD,
  max: 3, connectionTimeoutMillis: 5000, statement_timeout: 8000,
  idleTimeoutMillis: 30000
});
function send(res, status, value) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(value));
}
function authorized(header, expectedKey = key) {
  if (!header?.startsWith("Bearer ")) return false;
  const actual = Buffer.from(header.slice(7));
  const expected = Buffer.from(expectedKey);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
const columns = "id,workspace_id,signal_type,service_name,environment,severity,message,trace_id,span_id,parent_span_id,duration_ms,status_code,attributes,observed_at,created_at";
const types = new Set(["log", "trace", "metric", "k8s_event"]);

function projectKubernetesRow({ kind, name, observed_at, attributes }) {
  const count = value => {
    const number = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : value;
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
  };
  let state = {};
  if (kind === "Pod") {
    const phase = attributes["k8s.pod.phase"];
    const ready = attributes["k8s.pod.ready"];
    state = {
      phase: ["Pending", "Running", "Succeeded", "Failed", "Unknown"].includes(phase) ? phase : "Unknown",
      ready: ready === true || ready === "true" ? true : ready === false || ready === "false" ? false : null,
      restarts: count(attributes["k8s.pod.restart_count"]),
    };
  } else if (kind === "Deployment") {
    state = { desired: count(attributes["k8s.deployment.replicas"]), ready: count(attributes["k8s.deployment.ready_replicas"]) };
  } else {
    const type = attributes["k8s.service.type"];
    state = { type: ["ClusterIP", "NodePort", "LoadBalancer", "ExternalName"].includes(type) ? type : "Unknown" };
  }
  return { kind, name, observed_at, ...state };
}

// Historical queries are bounded to 2h and 90d to protect latency and data scope.
function queryWindow(url, minutes) {
  const fromRaw = url.searchParams.get("from");
  const toRaw = url.searchParams.get("to");
  const now = Date.now();
  if (fromRaw !== null || toRaw !== null) {
    const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
    if (!fromRaw || !toRaw || !isoUtc.test(fromRaw) || !isoUtc.test(toRaw)) return null;
    const from = Date.parse(fromRaw), to = Date.parse(toRaw);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to ||
        to - from > 2 * 60 * 60_000 || to > now + 60_000 ||
        from < now - 90 * 24 * 60 * 60_000) return null;
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  }
  return { from: new Date(now - minutes * 60_000).toISOString(), to: new Date(now).toISOString() };
}

const projectInvestigationPath = "/v1/project-investigations";
const projectIncidentPath = "/v1/project-incidents";
const projectAvailabilityPath = "/v1/project-availability";
async function readProjectArchive(url, req, res) {
  if (!projectArchiveKey) return send(res, 404, { error: "not_found" });
  if (!authorized(req.headers.authorization, projectArchiveKey)) return send(res, 401, { error: "unauthorized" });
  if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
  const selected = url.searchParams.getAll("workspace");
  if (selected.length !== 1 || !archiveWorkspaces.has(selected[0])) {
    return send(res, 404, { error: "not_found" });
  }
  const scope = selected[0];
  if (url.pathname === projectIncidentPath) {
    const results = await pool.query(
      `SELECT i.id, i.title, i.environment, i.severity, i.status, i.owner, i.updated_at, i.service_name, i.started_at,
              (SELECT l.investigation_id FROM public.incident_investigation_links l
               WHERE l.workspace_id = i.workspace_id AND l.incident_id = i.id
               ORDER BY l.investigation_id LIMIT 1) AS investigation_id
       FROM public.incidents i
       WHERE i.workspace_id = $1
       ORDER BY CASE WHEN $2 THEN i.status = 'resolved' ELSE false END,
                CASE WHEN $2 AND i.status <> 'resolved' THEN
                  CASE i.severity WHEN 'SEV-1' THEN 1 WHEN 'SEV-2' THEN 2 ELSE 3 END
                ELSE 0 END,
                i.updated_at DESC, i.id DESC LIMIT 30`, [scope, url.searchParams.get("prioritize") === "1"]
    );
    return send(res, 200, { workspace_id: scope, incidents: results.rows });
  }
  if (url.pathname === projectAvailabilityPath) {
    const result = await pool.query(
      `WITH samples AS (
         SELECT endpoint_url, sum(healthy)::int AS healthy, sum(samples)::int AS samples
         FROM public.endpoint_daily_samples WHERE workspace_id = $1
           AND day >= (statement_timestamp() AT TIME ZONE 'America/Chicago')::date - 29
         GROUP BY endpoint_url
       ), timing AS (
         SELECT split_part(i.incident_key, ':', 2) AS endpoint_id,
           count(*)::int AS incidents, count(e.resolved_at)::int AS resolved_incidents,
           avg(extract(epoch FROM (i.created_at - i.incident_at)))::float8 AS mttd_seconds,
           avg(extract(epoch FROM (e.resolved_at - i.incident_at)))::float8 AS mttr_seconds
         FROM public.investigations i
         JOIN public.incident_investigation_links l ON l.investigation_id = i.id AND l.workspace_id = i.workspace_id
         JOIN public.incidents e ON e.id = l.incident_id AND e.workspace_id = l.workspace_id
         WHERE i.workspace_id = $1 AND i.incident_key LIKE 'endpoint:%'
           AND i.incident_at >= ((((statement_timestamp() AT TIME ZONE 'America/Chicago')::date - 29)::timestamp) AT TIME ZONE 'America/Chicago')
         GROUP BY endpoint_id
       )
       SELECT m.endpoint_url, m.service_name, m.availability_target::float8, m.last_probe_at, m.last_diagnostic,
         COALESCE(s.healthy, 0) AS healthy, COALESCE(s.samples, 0) AS samples,
         COALESCE(t.incidents, 0) AS incidents, COALESCE(t.resolved_incidents, 0) AS resolved_incidents,
         t.mttd_seconds, t.mttr_seconds
       FROM public.endpoint_monitors m LEFT JOIN samples s ON m.endpoint_url = s.endpoint_url
       LEFT JOIN timing t ON t.endpoint_id = encode(sha256(convert_to(m.endpoint_url, 'UTF8')), 'hex')
       WHERE m.workspace_id = $1 ORDER BY m.endpoint_url LIMIT 30`, [scope]
    );
    return send(res, 200, { workspace_id: scope, endpoints: result.rows });
  }
  if (url.pathname === projectInvestigationPath) {
    const endpointsOnly = url.searchParams.get("origin") === "endpoint";
    const results = await pool.query(
      `SELECT id, incident_at, environment, impacted_service, status,
              verified_mechanism IS NOT NULL AS has_verified_mechanism,
              CASE WHEN $2 THEN verified_mechanism END AS finding
       FROM public.investigations
       WHERE workspace_id = $1 AND (NOT $2 OR incident_key LIKE 'endpoint:%')
       ORDER BY incident_at DESC, id DESC LIMIT 30`, [scope, endpointsOnly]
    );
    return send(res, 200, { workspace_id: scope, investigations: results.rows });
  }
  const id = url.pathname.slice(projectInvestigationPath.length + 1);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return send(res, 404, { error: "not_found" });

  const result = await pool.query(
    `SELECT id, incident_key, incident_at, environment, impacted_service, suspected_dependency,
            status, hypothesis, verified_mechanism, initiating_change, initiating_actor,
            immediate_recovery, recurrence_prevention, verification_plan, limitations, created_at, updated_at,
            CASE WHEN i.incident_key LIKE 'endpoint:%' THEN i.created_at END AS detected_at,
            CASE WHEN i.incident_key LIKE 'endpoint:%' THEN (
              SELECT e.resolved_at FROM public.incident_investigation_links l
              JOIN public.incidents e ON e.id = l.incident_id AND e.workspace_id = l.workspace_id
              WHERE l.investigation_id = i.id AND l.workspace_id = i.workspace_id
            ) END AS restored_at
     FROM public.investigations i WHERE workspace_id = $1 AND id = $2`, [scope, id]
  );
  if (!result.rowCount) return send(res, 404, { error: "not_found" });
  const evidence = await pool.query(
    `SELECT id, source_event_id, source_event_at, captured_at, resource_name,
            CASE WHEN payload->>'provider' = 'cloud_run' THEN 'cloud_run_request'
                 WHEN payload->>'provider' = 'endpoint_probe' THEN 'endpoint_probe'
                 WHEN source_type = 'deployment_change' AND payload->>'provider' = 'cloud_run_audit' THEN 'cloud_run_audit'
                 ELSE source_type END AS source_type,
            CASE WHEN payload->>'provider' = 'cloud_run'
                 THEN 'Cloud Run request returned HTTP ' || (payload->>'status_code')
                 WHEN payload->>'provider' = 'endpoint_probe' THEN summary
                 WHEN source_type = 'deployment_change' AND payload->>'provider' = 'cloud_run_audit'
                 THEN 'Cloud Run audit recorded a service update enabling IAP'
                 ELSE 'Preserved source record' END AS summary,
            CASE WHEN payload->>'provider' = 'cloud_run' THEN jsonb_strip_nulls(jsonb_build_object(
              'project', payload->'project', 'region', payload->'region', 'service', payload->'service',
              'revision', payload->'revision', 'provider_insert_id', payload->'provider_insert_id',
              'log_name', payload->'log_name', 'status_code', payload->'status_code', 'diagnostic', payload->'diagnostic'
            )) WHEN payload->>'provider' = 'endpoint_probe' THEN jsonb_strip_nulls(jsonb_build_object(
              'status_code', payload->'status_code', 'diagnostic', payload->'diagnostic',
              'duration_ms', payload->'duration_ms'
            )) WHEN source_type = 'deployment_change' AND payload->>'provider' = 'cloud_run_audit' THEN jsonb_strip_nulls(jsonb_build_object(
              'project', payload->'project', 'region', payload->'region', 'service', payload->'service',
              'provider_insert_id', payload->'provider_insert_id', 'method', payload->'method',
              'iap_enabled', payload->'iap_enabled'
            )) ELSE jsonb_strip_nulls(jsonb_build_object(
              'trace_id', payload->'trace_id', 'span_id', payload->'span_id', 'status_code', payload->'status_code',
              'desired_replicas', payload->'desired_replicas', 'ready_replicas', payload->'ready_replicas'
            )) END AS payload
     FROM public.investigation_evidence
     WHERE workspace_id = $1 AND investigation_id = $2
     ORDER BY source_event_at ASC NULLS LAST, id ASC LIMIT 201`, [scope, id]
  );
  return send(res, 200, { workspace_id: scope, investigation: result.rows[0], evidence: evidence.rows.slice(0, 200), evidence_truncated: evidence.rows.length > 200 });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { status: "ok" });
    if (url.pathname === "/v1/project-kubernetes") {
      if (!kubernetesKey) return send(res, 404, { error: "not_found" });
      if (!authorized(req.headers.authorization, kubernetesKey)) return send(res, 401, { error: "unauthorized" });
      if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
      if (url.search) return send(res, 400, { error: "invalid_query" });
      const result = await pool.query(
        `WITH latest AS (
           SELECT DISTINCT ON (attributes->>'k8s.kind', attributes->>'k8s.object.name')
                  attributes->>'k8s.kind' AS kind, attributes->>'k8s.object.name' AS name, observed_at, attributes
           FROM public.telemetry_events
           WHERE workspace_id = $1 AND signal_type = 'k8s_event'
             AND attributes->>'k8s.cluster.name' = $2 AND attributes->>'k8s.namespace.name' = $3
             AND attributes->>'k8s.kind' IN ('Pod', 'Deployment', 'Service')
             AND attributes->>'k8s.object.name' ~ '^[a-z0-9][a-z0-9.-]{0,252}$'
             AND observed_at BETWEEN now() - interval '90 seconds' AND now() + interval '5 seconds'
           ORDER BY attributes->>'k8s.kind', attributes->>'k8s.object.name', observed_at DESC, id DESC
         )
         SELECT * FROM latest WHERE attributes->>'k8s.watch.type' IS DISTINCT FROM 'DELETED'
         ORDER BY observed_at DESC, kind, name LIMIT 201`,
        [workspace, kubernetesCluster, kubernetesNamespace]
      );
      return send(res, 200, {
        workspace_id: workspace, cluster: kubernetesCluster, namespace: kubernetesNamespace,
        limited: result.rows.length > 200, resources: result.rows.slice(0, 200).map(projectKubernetesRow),
      });
    }
    if (url.pathname === "/v1/alert-feed") {
      if (!alertFeedKey) return send(res, 404, { error: "not_found" });
      if (!authorized(req.headers.authorization, alertFeedKey)) return send(res, 401, { error: "unauthorized" });
      if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
      const result = await pool.query(
        `SELECT id, created_at, environment, impacted_service
         FROM public.investigations WHERE workspace_id = $1
         ORDER BY incident_at DESC, id DESC LIMIT 30`,
        [workspace]
      );
      return send(res, 200, { workspace_id: workspace, alerts: result.rows });
    }
    if (url.pathname === "/v1/project-spans" || url.pathname === "/v1/app-project-spans") {
      const appFeed = url.pathname === "/v1/app-project-spans";
      const spanKey = appFeed ? appSpansKey : projectSpansKey;
      const spanWorkspace = appFeed ? appSpansWorkspace : workspace;
      if (!spanKey) return send(res, 404, { error: "not_found" });
      if (!authorized(req.headers.authorization, spanKey)) return send(res, 401, { error: "unauthorized" });
      if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
      const scopes = url.searchParams.getAll("workspace");
      if (appFeed && (scopes.length !== 1 || scopes[0] !== spanWorkspace)) {
        return send(res, 404, { error: "not_found" });
      }
      const minutes = Number(url.searchParams.get("minutes") ?? "1440");
      if (![15, 60, 360, 1440, 10080].includes(minutes)) return send(res, 400, { error: "invalid_time_range" });
      const spanWindow = queryWindow(url, minutes);
      if (!spanWindow) return send(res, 400, { error: "invalid_time_range" });
      const trace = url.searchParams.get("trace");
      if (trace !== null && (!/^[0-9a-f]{32}$/i.test(trace) || /^0+$/.test(trace))) {
        return send(res, 400, { error: "invalid_trace" });
      }
      // Projected span metadata preserves lineage without exposing logs, paths, arbitrary attributes or payloads.
      const result = await pool.query(
        `WITH recent AS MATERIALIZED (
           SELECT trace_id, observed_at
           FROM public.telemetry_events
           WHERE workspace_id = $1 AND signal_type = 'trace'
             AND observed_at BETWEEN $2::timestamptz AND $3::timestamptz
             AND ($4::text IS NULL OR trace_id = $4)
             AND trace_id ~ '^[0-9a-fA-F]{32}$' AND span_id ~ '^[0-9a-fA-F]{16}$'
             AND message !~* '(healthz|readyz|livez|/health)([/?[:space:]]|$)'
           ORDER BY observed_at DESC, id DESC LIMIT 750
         ), selected AS (
           SELECT trace_id, MAX(observed_at) AS latest FROM recent
           GROUP BY trace_id ORDER BY latest DESC, trace_id LIMIT 50
         )
         SELECT t.id, t.trace_id, t.span_id,
                CASE WHEN t.parent_span_id ~ '^[0-9a-fA-F]{16}$' THEN t.parent_span_id END AS parent_span_id,
                CASE WHEN t.service_name ~ '^[a-zA-Z0-9_.:-]{1,128}$' THEN t.service_name ELSE 'unknown' END AS service_name,
                CASE WHEN t.environment ~ '^[a-zA-Z0-9_.:-]{1,128}$' THEN t.environment ELSE 'unknown' END AS environment,
                t.observed_at, t.duration_ms, t.status_code,
                CASE WHEN (t.attributes->>'otel.span.kind') IN ('1','2','3','4','5')
                     THEN (t.attributes->>'otel.span.kind')::int END AS kind,
                COALESCE(t.status_code >= 500, false) OR upper(coalesce(t.severity,'')) = 'ERROR' AS failed,
                CASE WHEN COALESCE(t.attributes->>'http.request.method',t.attributes->>'http.method')
                     IN ('GET','POST','PUT','DELETE','PATCH','OPTIONS','HEAD','CONNECT','TRACE')
                     THEN COALESCE(t.attributes->>'http.request.method',t.attributes->>'http.method') END AS method
         FROM selected JOIN public.telemetry_events t ON t.trace_id = selected.trace_id
         WHERE t.workspace_id = $1 AND t.signal_type = 'trace'
           AND t.observed_at BETWEEN $2::timestamptz AND $3::timestamptz
           AND t.span_id ~ '^[0-9a-fA-F]{16}$'
         ORDER BY selected.latest DESC, t.observed_at ASC, t.id ASC LIMIT 500`,
        [spanWorkspace, spanWindow.from, spanWindow.to, trace?.toLowerCase() ?? null]
      );
      return send(res, 200, { workspace_id: spanWorkspace, spans: result.rows });
    }
    if (url.pathname === projectIncidentPath || url.pathname === projectAvailabilityPath ||
        url.pathname === projectInvestigationPath ||
        url.pathname.startsWith(projectInvestigationPath + "/")) return await readProjectArchive(url, req, res);
    if (!authorized(req.headers.authorization)) return send(res, 401, { error: "unauthorized" });
    if (req.method !== "GET") return send(res, 405, { error: "method_not_allowed" });
    if (url.pathname === "/ready") { await pool.query("SELECT 1"); return send(res, 200, { status: "ready" }); }
    if (url.pathname === "/v1/telemetry") {
      const rawLimit = url.searchParams.get("limit") ?? "100";
      if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) return send(res, 400, { error: "invalid_limit" });
      const limit = Math.min(Number(rawLimit), 500);
      const type = url.searchParams.get("type");
      if (type && !types.has(type)) return send(res, 400, { error: "invalid_type" });
      if (type === "trace" && url.searchParams.get("view") === "applications") {
        const allowedMinutes = new Set([15, 60, 360, 1440, 10080]);
        const minutes = Number(url.searchParams.get("minutes") ?? "60");
        if (!allowedMinutes.has(minutes)) return send(res, 400, { error: "invalid_time_range" });
        const window = queryWindow(url, minutes);
        if (!window) return send(res, 400, { error: "invalid_time_window" });
        const service = url.searchParams.get("service") || null;
        if (service && (service.length > 128 || !/^[a-zA-Z0-9_.-]+$/.test(service))) return send(res, 400, { error: "invalid_service" });
        const errorsOnly = url.searchParams.get("errors") === "1";
        // Select recent application trace IDs first, then retrieve their complete span groups.
        // This prevents frequent Kubernetes probes from consuming the 500-span window.
        const result = await pool.query(
          `WITH candidate_spans AS MATERIALIZED (
             SELECT trace_id, observed_at
             FROM public.telemetry_events
             WHERE workspace_id = $1 AND signal_type = 'trace'
               AND trace_id IS NOT NULL
               AND observed_at BETWEEN $3::timestamptz AND $6::timestamptz
               AND ($4::text IS NULL OR service_name = $4)
               AND (NOT $5::boolean OR status_code >= 500 OR upper(coalesce(severity,'')) = 'ERROR')
               AND message !~* '(healthz|readyz|livez|/health)([/?[:space:]]|$)'
             ORDER BY observed_at DESC
             LIMIT 1000
           ), selected_traces AS (
             SELECT trace_id, MAX(observed_at) AS latest
             FROM candidate_spans
             GROUP BY trace_id
             ORDER BY latest DESC
             LIMIT 100
           )
           SELECT ${columns.split(",").map((column) => "t." + column).join(",")}
           FROM public.telemetry_events t
           JOIN selected_traces s ON s.trace_id = t.trace_id
           WHERE t.workspace_id = $1 AND t.signal_type = 'trace'
             AND t.observed_at BETWEEN $3::timestamptz AND $6::timestamptz
           ORDER BY s.latest DESC, t.observed_at ASC
           LIMIT $2`,
          [workspace, limit, window.from, service, errorsOnly, window.to]
        );
        return send(res, 200, { records: result.rows, count: result.rowCount });
      }
      if ((type === "k8s_event" || type === "log") && ["investigation", "history"].includes(url.searchParams.get("view"))) {
        const allowedMinutes = new Set([15, 60, 360, 1440, 10080]);
        const minutes = Number(url.searchParams.get("minutes") ?? "60");
        if (!allowedMinutes.has(minutes)) return send(res, 400, { error: "invalid_time_range" });
        const window = queryWindow(url, minutes);
        if (!window) return send(res, 400, { error: "invalid_time_window" });
        // Retain historical anomalies even after the workload returns to normal.
        // Logs are fetched from the incident window, not mixed with Kubernetes snapshots.
        const result = await pool.query(
          `SELECT ${columns} FROM public.telemetry_events
           WHERE workspace_id = $1 AND signal_type = $2
             AND observed_at >= $3::timestamptz AND observed_at <= $5::timestamptz
             AND (
               $6::boolean = false
               OR $2::text = 'log'
               OR (attributes->>'k8s.kind' = 'Deployment'
                   AND attributes->>'k8s.deployment.replicas' = '0')
               OR (attributes->>'k8s.kind' = 'Event'
                   AND upper(coalesce(severity, '')) = 'ERROR')
             )
           ORDER BY observed_at DESC, created_at DESC LIMIT $4`,
          [workspace, type, window.from, limit, window.to, url.searchParams.get("view") === "investigation"]
        );
        return send(res, 200, { records: result.rows, count: result.rowCount });
      }
      const result = await pool.query(
        `SELECT ${columns} FROM public.telemetry_events
         WHERE workspace_id = $1 AND ($2::text IS NULL OR signal_type = $2)
         ORDER BY observed_at DESC, created_at DESC LIMIT $3`,
        [workspace, type || null, limit]
      );
      return send(res, 200, { records: result.rows, count: result.rowCount });
    }
    if (url.pathname === "/v1/coverage") {
      const window = queryWindow(url, 60);
      if (!window) return send(res, 400, { error: "invalid_time_window" });
      const kinds = ["trace", "log", "metric", "k8s_event"];
      // Catalog-only index check. Diagnostics must not issue a table-wide scan.
      const indexes = await pool.query(
        `SELECT idx.relname AS index_name, i.indisvalid AS valid,
                i.indisready AS ready, pg_get_indexdef(idx.oid) AS definition
         FROM pg_index i
         JOIN pg_class idx ON idx.oid = i.indexrelid
         JOIN pg_class tbl ON tbl.oid = i.indrelid
         JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
         WHERE ns.nspname = 'public' AND tbl.relname = 'telemetry_events'`
      );
      const hasIndex = indexes.rows.some(i =>
        i.valid && i.ready &&
        String(i.definition).toLowerCase().includes("(workspace_id, signal_type, observed_at")
      );
      if (!hasIndex) return send(res, 200, {
        from: window.from, to: window.to, status: "index_missing",
        index_ready: false,
        signals: kinds.map(signal_type => ({
          signal_type, probe_status: "not_checked", match_found: null,
          oldest_observed_at: null, newest_observed_at: null
        }))
      });
      const client = await pool.connect();
      const signals = [];
      try {
        // One read-only transaction per type; each has an independent
        // 1.2-second statement cap instead of the global 8-second timeout.
        for (const signal_type of kinds) {
          try {
            await client.query("BEGIN READ ONLY");
            await client.query("SET LOCAL statement_timeout = 1200");
            const probe = await client.query(
              `SELECT observed_at FROM public.telemetry_events
               WHERE workspace_id = $1 AND signal_type = $2
                 AND observed_at >= $3::timestamptz
                 AND observed_at <= $4::timestamptz
               ORDER BY observed_at DESC LIMIT 1`,
              [workspace, signal_type, window.from, window.to]
            );
            await client.query("COMMIT");
            const found = probe.rowCount > 0;
            signals.push({
              signal_type, probe_status: found ? "found" : "not_found",
              match_found: found, oldest_observed_at: null,
              newest_observed_at: null
            });
          } catch (error) {
            try { await client.query("ROLLBACK"); } catch {}
            console.error("coverage_probe_error", signal_type, error?.code ?? "unknown");
            signals.push({
              signal_type, probe_status: error?.code === "57014" ? "timed_out" : "unavailable",
              match_found: null, oldest_observed_at: null, newest_observed_at: null
            });
          }
        }
      } finally {
        client.release();
      }
      return send(res, 200, {
        from: window.from, to: window.to, index_ready: true,
        status: signals.every(s => s.match_found !== null) ? "complete" : "partial",
        signals
      });
    }
    if (url.pathname === "/v1/investigations") {
      const rawLimit = url.searchParams.get("limit") ?? "30";
      if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
        return send(res, 400, { error: "invalid_limit" });
      }
      const limit = Math.min(Number(rawLimit), 50);
      const result = await pool.query(
        `SELECT id,incident_key,incident_at,environment,impacted_service,
                suspected_dependency,status,hypothesis,verified_mechanism,
                initiating_change,initiating_actor,immediate_recovery,
                recurrence_prevention,verification_plan,limitations,
                created_at,updated_at
         FROM public.investigations
         WHERE workspace_id = $1
         ORDER BY incident_at DESC, id DESC LIMIT $2`,
        [workspace, limit]
      );
      return send(res, 200, { investigations: result.rows });
    }
    if (url.pathname.startsWith("/v1/investigations/")) {
      const id = url.pathname.slice("/v1/investigations/".length);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return send(res, 400, { error: "invalid_investigation_id" });
      }
      const found = await pool.query(
        `SELECT id,incident_key,incident_at,environment,impacted_service,
                suspected_dependency,status,hypothesis,verified_mechanism,
                initiating_change,initiating_actor,immediate_recovery,
                recurrence_prevention,verification_plan,limitations,
                created_at,updated_at
         FROM public.investigations
         WHERE workspace_id = $1 AND id = $2::uuid LIMIT 1`,
        [workspace, id]
      );
      if (!found.rowCount) return send(res, 404, { error: "investigation_not_found" });
      const evidence = await pool.query(
        `SELECT id,source_type,source_event_id,source_event_at,captured_at,
                resource_name,summary,payload
         FROM public.investigation_evidence
         WHERE workspace_id = $1 AND investigation_id = $2::uuid
         ORDER BY source_event_at ASC NULLS LAST, id ASC LIMIT 201`,
        [workspace, id]
      );
      return send(res, 200, { investigation: found.rows[0], evidence: evidence.rows.slice(0, 200), evidence_truncated: evidence.rows.length > 200 });
    }
    if (url.pathname === "/v1/summary") {
      const result = await pool.query(
        `SELECT signal_type, COUNT(*)::integer AS event_count,
                COUNT(DISTINCT service_name)::integer AS service_count,
                MAX(observed_at) AS latest_observed_at
         FROM public.telemetry_events
         WHERE workspace_id = $1 AND created_at >= NOW() - INTERVAL '30 minutes'
         GROUP BY signal_type ORDER BY signal_type`, [workspace]
      );
      return send(res, 200, { window_minutes: 30, signals: result.rows });
    }
    return send(res, 404, { error: "not_found" });
  } catch (error) {
    console.error("read_api_error", error?.code ?? error?.name);
    return send(res, 503, { error: "read_unavailable" });
  }
});
server.listen(port, () => console.log(`SignalDeck read API listening on ${port}`));
