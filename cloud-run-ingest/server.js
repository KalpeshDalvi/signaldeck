import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import pg from "pg";
import { archiveBatch } from "./investigation-archive.js";
import { configuredTraceSource, readProjectTraceBatch, saveProjectTraces } from "./project-traces.js";

const PORT = Number(process.env.PORT || 8080);
const DATABASE_URL = process.env.DATABASE_URL;
const PGHOST = process.env.PGHOST;
const PGDATABASE = process.env.PGDATABASE;
const PGUSER = process.env.PGUSER;
const PGPASSWORD = process.env.PGPASSWORD;
const WORKSPACE_ID = process.env.SIGNALDECK_WORKSPACE_ID || "default";
const projectTraceSource = configuredTraceSource(process.env, WORKSPACE_ID);
const dbConfig = DATABASE_URL ? {connectionString:DATABASE_URL} : {host:PGHOST, database:PGDATABASE, user:PGUSER, password:PGPASSWORD};
const pool = new pg.Pool({...dbConfig, max:3, idleTimeoutMillis:30000, connectionTimeoutMillis:5000, statement_timeout:10000});
const INGESTION_KEY = process.env.SIGNALDECK_INGESTION_KEY;
const NETWORK_EVIDENCE_KEY = process.env.SIGNALDECK_NETWORK_EVIDENCE_KEY;
const NETWORK_EVIDENCE_ENABLED = Boolean(NETWORK_EVIDENCE_KEY) && NETWORK_EVIDENCE_KEY !== INGESTION_KEY;
const networkScope = configuredNetworkScope(process.env.SIGNALDECK_NETWORK_EVIDENCE_SCOPE);
const NETWORK_ROUTE = "/v1/network-evidence";
const NETWORK_PROVENANCE = "signaldeck.network.verified_origin";
const networkEvents = new Map([
  ["signaldeck.network.egress_probe", "instrumented_probe"],
  ["signaldeck.network.firewall_decision", "gcp_firewall_log"],
  ["signaldeck.gke.snat_snapshot", "gke_policy_read"],
]);
// Enable only after 003_durable_investigations.sql is applied and verified.
const ARCHIVE_ENABLED = process.env.SIGNALDECK_ARCHIVE_ENABLED === "true";

if (networkScope && (!process.env.SIGNALDECK_WORKSPACE_ID || !NETWORK_EVIDENCE_ENABLED || INGESTION_KEY ||
    projectTraceSource || ARCHIVE_ENABLED)) {
  console.error("The scoped network receiver requires its own workspace setting and evidence key");
  process.exit(1);
}
if (!(DATABASE_URL || (PGHOST && PGDATABASE && PGUSER && PGPASSWORD)) || (!networkScope && !INGESTION_KEY)) {
  console.error("Missing database connection settings or ingestion credential");
  process.exit(1);
}

function configuredNetworkScope(raw) {
  if (raw === undefined) return null;
  try {
    const scope = JSON.parse(raw);
    if (scope && Object.keys(scope).length === 4 && ["cluster", "namespace", "service", "environment"].every(key =>
      typeof scope[key] === "string" && /^[A-Za-z0-9_.:/@-]{1,180}$/.test(scope[key]))) return scope;
  } catch {}
  console.error("Invalid SIGNALDECK_NETWORK_EVIDENCE_SCOPE");
  process.exit(1);
}

function json(res, status, body) {
  res.writeHead(status, {"content-type":"application/json"});
  res.end(JSON.stringify(body));
}

function anyValue(value) {
  if (!value) return undefined;
  if ("stringValue" in value) return value.stringValue;
  if ("intValue" in value) return value.intValue;
  if ("doubleValue" in value) return value.doubleValue;
  if ("boolValue" in value) return value.boolValue;
  if ("bytesValue" in value) return value.bytesValue;
  if (value.arrayValue?.values) return value.arrayValue.values.map(anyValue);
  if (value.kvlistValue?.values) return Object.fromEntries(value.kvlistValue.values.map((e) => [e.key, anyValue(e.value)]));
}

function attrs(list = []) { return Object.fromEntries(list.map((a) => [a.key, anyValue(a.value)])); }
function val(list, key) { return anyValue(list?.find((a) => a.key === key)?.value); }
function nanosToIso(v) { const n = Number(v); return Number.isFinite(n) && n > 0 ? new Date(n / 1_000_000).toISOString() : new Date().toISOString(); }
function ctx(resource) {
  const a = resource?.attributes || [];
  return {service:String(val(a,"service.name") ?? "unknown-service"), environment:String(val(a,"deployment.environment") ?? "unknown"), workspace:WORKSPACE_ID, resourceAttributes:attrs(a)};
}
function httpStatus(a) { const raw = a["http.response.status_code"] ?? a["http.status_code"]; const n = Number(raw); return Number.isFinite(n) ? n : undefined; }

function k8sEvidence(body, context, log, scopeName) {
  if (!body || typeof body !== "object") return null;
  const envelope = body.object && typeof body.object === "object" ? body : undefined;
  const object = envelope?.object ?? body;
  if (!object?.kind || !object?.metadata) return null;
  const kind = String(object.kind), metadata = object.metadata || {}, namespace = String(metadata.namespace ?? "cluster"), name = String(metadata.name ?? "unknown");
  const attributes = {...context.resourceAttributes, ...attrs(log.attributes), scope:scopeName, "k8s.kind":kind, "k8s.object.name":name, "k8s.namespace.name":namespace, "k8s.uid":metadata.uid, "k8s.resource_version":metadata.resourceVersion};
  if (envelope?.type) attributes["k8s.watch.type"] = String(envelope.type);
  let message = `${kind} ${namespace}/${name} changed`, severity = "INFO", serviceName = name;
  if (kind === "Event") {
    const reason = object.reason ?? "Kubernetes event", note = object.note ?? object.message ?? "", regarding = object.regarding ?? object.involvedObject ?? {};
    serviceName = String(regarding.name ?? name); message = `${reason}${note ? `: ${note}` : ""}`; severity = String(object.type ?? "Normal").toLowerCase() === "warning" ? "ERROR" : "INFO";
    attributes["k8s.event.reason"] = reason; attributes["k8s.event.type"] = object.type ?? "Normal"; attributes["k8s.object.kind"] = regarding.kind; attributes["k8s.object.name"] = regarding.name ?? name;
  } else if (kind === "Pod") {
    const statuses = object.status?.containerStatuses ?? []; const restarts = statuses.reduce((s,x)=>s+Number(x.restartCount??0),0); const waiting = statuses.map(x=>x.state?.waiting?.reason).find(Boolean); const terminated = statuses.map(x=>x.lastState?.terminated?.reason ?? x.state?.terminated?.reason).find(Boolean); const reason = waiting ?? terminated ?? object.status?.reason; const phase = object.status?.phase ?? "Unknown";
    message = `Pod ${name} is ${phase}${reason ? ` (${reason})` : ""}`; severity = phase === "Failed" || waiting === "CrashLoopBackOff" || terminated === "OOMKilled" ? "ERROR" : "INFO";
    const readyCondition = object.status?.conditions?.find(c => c.type === "Ready");
    const containersReady = statuses.length > 0 && statuses.every(s => s.ready === true);
    if (typeof readyCondition?.status === "string") attributes["k8s.pod.ready"] = readyCondition.status === "True";
    else if (statuses.length > 0) attributes["k8s.pod.ready"] = containersReady;
    attributes["k8s.pod.container_count"] = statuses.length;
    attributes["k8s.pod.containers_ready"] = statuses.filter(s => s.ready === true).length;
    if (waiting) attributes["k8s.container.waiting.reason"] = waiting;
    attributes["k8s.pod.name"] = name; attributes["k8s.pod.phase"] = phase; attributes["k8s.pod.restart_count"] = restarts; attributes["k8s.pod.reason"] = reason; attributes["k8s.node.name"] = object.spec?.nodeName; attributes["k8s.pod.ip"] = object.status?.podIP; attributes["k8s.workload.name"] = metadata.labels?.["app.kubernetes.io/name"] ?? metadata.labels?.app;
  } else if (kind === "Deployment") {
    serviceName = String(metadata.labels?.["app.kubernetes.io/name"] ?? metadata.labels?.app ?? name); const desired = object.spec?.replicas ?? 1, ready = object.status?.readyReplicas ?? 0; message = `Deployment ${name} observed: ${ready}/${desired} ready`; severity = Number(ready) < Number(desired) ? "WARN" : "INFO";
    attributes["k8s.deployment.name"] = name; attributes["k8s.deployment.replicas"] = desired; attributes["k8s.deployment.ready_replicas"] = ready; attributes["k8s.deployment.updated_replicas"] = object.status?.updatedReplicas ?? 0; attributes["k8s.container.images"] = (object.spec?.template?.spec?.containers ?? []).map(c=>c.image).filter(Boolean);
  } else if (kind === "Service") {
    const type = String(object.spec?.type ?? "ClusterIP"), clusterIp = object.spec?.clusterIP ?? object.spec?.clusterIp; serviceName = name; message = `Service ${namespace}/${name} observed: ${type}${clusterIp ? ` ${clusterIp}` : ""}`;
    attributes["k8s.service.name"] = name; attributes["k8s.service.type"] = type; attributes["k8s.service.cluster_ip"] = clusterIp; attributes["k8s.service.selector"] = object.spec?.selector ?? {};
  }
  return {workspace_id:context.workspace, signal_type:"k8s_event", service_name:serviceName, environment:context.environment, severity, message, attributes, observed_at:nanosToIso(log.timeUnixNano ?? log.observedTimeUnixNano)};
}

function logSeverity(log) {
  const number = Number(log.severityNumber);
  if (number >= 21 && number <= 24) return "FATAL";
  if (number >= 17 && number <= 20) return "ERROR";
  return log.severityText || "INFO";
}

function normalizeLogs(payload) {
  const out=[]; for (const rl of payload.resourceLogs ?? []) { const c=ctx(rl.resource); for (const sl of rl.scopeLogs ?? []) for (const log of sl.logRecords ?? []) { const body=anyValue(log.body); const k=k8sEvidence(body,c,log,sl.scope?.name); if (k) out.push(k); else out.push({workspace_id:c.workspace,signal_type:"log",service_name:c.service,environment:c.environment,severity:logSeverity(log),message:typeof body==="string"?body:JSON.stringify(body??""),trace_id:log.traceId,span_id:log.spanId,attributes:{...c.resourceAttributes,...attrs(log.attributes),scope:sl.scope?.name},observed_at:nanosToIso(log.timeUnixNano??log.observedTimeUnixNano)}); } } return out;
}
function normalizeTraces(payload) {
  const out=[]; for (const rs of payload.resourceSpans ?? []) { const c=ctx(rs.resource); for (const ss of rs.scopeSpans ?? []) for (const span of ss.spans ?? []) { const a=attrs(span.attributes), status=httpStatus(a), start=Number(span.startTimeUnixNano??0), end=Number(span.endTimeUnixNano??start); out.push({workspace_id:c.workspace,signal_type:"trace",service_name:c.service,environment:c.environment,severity:[2, "2", "STATUS_CODE_ERROR"].includes(span.status?.code) || status>=500?"ERROR":"INFO",message:span.name??"unnamed span",trace_id:span.traceId,span_id:span.spanId,parent_span_id:span.parentSpanId||undefined,duration_ms:Math.max(0,(end-start)/1_000_000),status_code:status,attributes:{...c.resourceAttributes,...a,scope:ss.scope?.name,"otel.span.kind":span.kind,"otel.status.code":span.status?.code},observed_at:nanosToIso(span.startTimeUnixNano)}); } } return out;
}
function normalizeMetrics(payload) {
  const out=[]; for (const rm of payload.resourceMetrics ?? []) { const c=ctx(rm.resource); for (const sm of rm.scopeMetrics ?? []) for (const metric of sm.metrics ?? []) { const points=metric.gauge?.dataPoints ?? metric.sum?.dataPoints ?? metric.histogram?.dataPoints ?? []; for (const p of points) out.push({workspace_id:c.workspace,signal_type:"metric",service_name:c.service,environment:c.environment,message:metric.name??"unnamed metric",attributes:{...c.resourceAttributes,...attrs(p.attributes),unit:metric.unit,value:p.asDouble??p.asInt??p.sum??p.count},observed_at:nanosToIso(p.timeUnixNano)}); } } return out;
}

const MAX_BYTES = 1024 * 1024;
const MAX_RECORDS = 500;
const FIELDS = ["workspace_id","signal_type","service_name","environment","severity","message","trace_id","span_id","parent_span_id","duration_ms","status_code","attributes","observed_at"];
function authorized(header, key) {
  if (!key || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided=Buffer.from(header.slice(7)), expected=Buffer.from(key);
  return provided.length===expected.length && timingSafeEqual(provided,expected);
}
function markNetworkEvidence(records, trusted) {
  for (const record of records) {
    const attrs = record.attributes;
    delete attrs[NETWORK_PROVENANCE];
    if (!trusted) continue;
    const origin = networkEvents.get(attrs["event.name"]);
    const reference = attrs["signaldeck.network.source_ref"];
    if (record.signal_type !== "log" || !origin ||
        typeof reference !== "string" || !/^[A-Za-z0-9_:/.@-]{1,320}$/.test(reference)) return false;
    attrs[NETWORK_PROVENANCE] = origin;
    // Include the observation time, since a policy revision can be independently observed more than once.
    const identity = [record.workspace_id, record.service_name, record.environment, origin, reference,
      attrs["k8s.cluster.uid"], attrs["k8s.node.name"], record.observed_at,
      attrs["source.address"], attrs["source.port"], attrs["destination.address"], attrs["destination.port"]];
    const hex = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    record.id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
  }
  return true;
}

async function save(records, trustedNetwork) {
  if (!records.length) return;
  if (records.length > MAX_RECORDS) {const e=new Error("batch_limit_exceeded");e.status=413;throw e;}
  const fields = trustedNetwork ? ["id", ...FIELDS] : FIELDS;
  const params=[], tuples=[];
  records.forEach((r,i)=>{
    const row=fields.map(k=>k==="attributes"?JSON.stringify(r[k]??{}):(r[k]??null));
    const offset=i*fields.length;
    params.push(...row);
    tuples.push("("+row.map((_,j)=>"$"+(offset+j+1)).join(",")+")");
  });
  const sql="INSERT INTO telemetry_events ("+fields.join(",")+") VALUES "+tuples.join(",")+
    (trustedNetwork ? " ON CONFLICT DO NOTHING" : "");
  if (!ARCHIVE_ENABLED) {
    await pool.query(sql,params);
    return;
  }
  // Archive and raw telemetry must commit together: retry cannot report
  // successful ingestion while silently losing the evidence snapshot.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql, params);
    const archived = await archiveBatch(client, records, WORKSPACE_ID);
    if (archived.omitted > 0) {
      console.error("signaldeck_archive_batch_capped", archived.omitted);
      // Never acknowledge incomplete archive as successful ingestion.
      throw new Error("archive_evidence_limit_exceeded");
    }
    await client.query("COMMIT");
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}
async function readBody(req) {
  const chunks=[];let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if(size>MAX_BYTES){const e=new Error("payload_too_large");e.status=413;throw e;}
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = http.createServer(async (req,res)=>{
  try {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/healthz")) return json(res,200,{status:"ok"});
    if (req.method === "GET" && req.url === "/ready") {
      if (projectTraceSource) await saveProjectTraces(pool, projectTraceSource, []);
      else await pool.query("SELECT 1");
      if (ARCHIVE_ENABLED) {
        const tables = await pool.query(
          "SELECT to_regclass('public.investigations') AS investigations, " +
          "to_regclass('public.investigation_evidence') AS evidence"
        );
        if (!tables.rows[0]?.investigations || !tables.rows[0]?.evidence) {
          return json(res, 503, { status: "not_ready", reason: "archive_schema_missing" });
        }
        const permissions = await pool.query(
          "SELECT (has_table_privilege(current_user, 'public.investigations', 'SELECT') " +
          "AND has_table_privilege(current_user, 'public.investigations', 'INSERT') " +
          "AND has_table_privilege(current_user, 'public.investigations', 'UPDATE')) AS investigations_write, " +
          "has_table_privilege(current_user, 'public.investigation_evidence', 'INSERT') AS evidence_write"
        );
        if (!permissions.rows[0]?.investigations_write || !permissions.rows[0]?.evidence_write) {
          return json(res, 503, { status: "not_ready", reason: "archive_permission_missing" });
        }
      }
      return json(res, 200, {status: "ready", archive_enabled: ARCHIVE_ENABLED});
    }
    if (req.method !== "POST") return json(res,405,{error:"method_not_allowed"});
    if (projectTraceSource && req.url !== "/v1/traces") return json(res,404,{error:"not_found"});
    const trustedNetwork = req.url === NETWORK_ROUTE;
    if (networkScope && !trustedNetwork) return json(res,404,{error:"not_found"});
    if (trustedNetwork && !NETWORK_EVIDENCE_ENABLED) return json(res,401,{error:"unauthorized"});
    const key = trustedNetwork ? NETWORK_EVIDENCE_KEY : INGESTION_KEY;
    if (!authorized(req.headers.authorization, key)) return json(res,401,{error:"unauthorized"});
    if (projectTraceSource && (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json" ||
        (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity"))) {
      return json(res,415,{error:"expected_uncompressed_otlp_json"});
    }
    const bodyText = await readBody(req); const payload = bodyText ? JSON.parse(bodyText) : {};
    if (projectTraceSource) {
      const traces = readProjectTraceBatch(payload);
      await saveProjectTraces(pool, projectTraceSource, traces);
      return json(res,200,{});
    }
    let records;
    if (req.url === "/v1/traces" || req.url === "/api/otel/v1/traces") records = normalizeTraces(payload);
    else if (trustedNetwork || req.url === "/v1/logs" || req.url === "/api/otel/v1/logs") records = normalizeLogs(payload);
    else if (req.url === "/v1/metrics" || req.url === "/api/otel/v1/metrics") records = normalizeMetrics(payload);
    else return json(res,404,{error:"not_found"});
    if (!markNetworkEvidence(records, trustedNetwork) || (trustedNetwork && !records.length)) {
      return json(res, 400, {error:"invalid_network_evidence"});
    }
    if (networkScope && records.some(record => record.service_name !== networkScope.service ||
        record.environment !== networkScope.environment || record.attributes["k8s.cluster.uid"] !== networkScope.cluster ||
        record.attributes["k8s.namespace.name"] !== networkScope.namespace)) {
      return json(res,403,{error:"network_scope_mismatch"});
    }
    await save(records, trustedNetwork);
    return json(res,202,{backend:"postgresql",accepted:records.length});
  } catch (err) {
    if (projectTraceSource) {
      const status = err?.status ?? (err instanceof SyntaxError ? 400 : 503);
      if (status === 503) console.error("project_trace_ingest_unavailable", err?.code ?? err?.name);
      return json(res,status,{error:status === 413 ? "request_too_large" : status === 400 ? "invalid_trace_batch" : "ingest_unavailable"});
    }
    // Database details and JSON parse errors can contain telemetry or credentials.
    console.error(networkScope ? "network_evidence_ingest_error" : "ingest_error",
      err instanceof SyntaxError ? "invalid_json" : err?.code ?? err?.name);
    return json(res,err?.status??(err instanceof SyntaxError?400:503),{error:err?.status===413?"request_too_large":err instanceof SyntaxError?"invalid_json":"ingest_unavailable"});
  }
});
server.listen(PORT,()=>console.log(`SignalDeck ingest listening on ${PORT}`));
