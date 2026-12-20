const methods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE"]);
const slug = /^[a-z][a-z0-9-]{0,62}$/;
const million = 1_000_000n;
const maximumSpans = 500;
const traceId = /^[0-9a-f]{32}$/i;
const spanId = /^[0-9a-f]{16}$/i;

export function configuredTraceSource(env, workspace) {
  if (env.SIGNALDECK_INGEST_MODE === undefined && env.SIGNALDECK_TRACE_SERVICE === undefined &&
      env.SIGNALDECK_TRACE_ENVIRONMENT === undefined) return null;
  if (env.SIGNALDECK_INGEST_MODE !== "project-traces") throw new Error("Invalid dedicated project trace mode");
  const service = env.SIGNALDECK_TRACE_SERVICE ?? "";
  const environment = env.SIGNALDECK_TRACE_ENVIRONMENT ?? "";
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(workspace) || workspace === "default" ||
      !slug.test(service) || !slug.test(environment) || env.SIGNALDECK_ARCHIVE_ENABLED === "true" ||
      env.SIGNALDECK_NETWORK_EVIDENCE_KEY) throw new Error("Invalid dedicated project trace configuration");
  return { workspace, service, environment };
}

function validId(value, pattern) {
  return typeof value === "string" && pattern.test(value) && !/^0+$/.test(value);
}

function attribute(span, names, type) {
  if (!Array.isArray(span.attributes)) return undefined;
  return span.attributes.find(entry => names.includes(entry?.key))?.value?.[type];
}

function invalid(status = 400) {
  return Object.assign(new Error("invalid_project_trace_batch"), { status });
}

export function readProjectTraceBatch(payload, now = Date.now()) {
  if (!Array.isArray(payload?.resourceSpans) || payload.resourceLogs || payload.resourceMetrics) throw invalid();
  const spans = new Map();
  let received = 0;
  for (const resource of payload.resourceSpans) {
    if (!Array.isArray(resource?.scopeSpans)) throw invalid();
    for (const scope of resource.scopeSpans) {
      if (!Array.isArray(scope?.spans)) throw invalid();
      for (const span of scope.spans) {
        if (++received > maximumSpans) throw invalid(413);
        if (!validId(span?.traceId, traceId) || !validId(span?.spanId, spanId) ||
            (span.parentSpanId && !validId(span.parentSpanId, spanId)) ||
            !/^\d{1,20}$/.test(span.startTimeUnixNano ?? "") ||
            !/^\d{1,20}$/.test(span.endTimeUnixNano ?? "")) throw invalid();
        const start = BigInt(span.startTimeUnixNano);
        const end = BigInt(span.endTimeUnixNano);
        const time = Number(start / million);
        const duration = Number(end - start) / Number(million);
        if (time < now - 23 * 60 * 60_000 || time > now + 4 * 60_000 ||
            duration < 0 || duration > 3_600_000 ||
            (span.parentSpanId && span.parentSpanId.toLowerCase() === span.spanId.toLowerCase())) throw invalid();
        const kind = Number(span.kind ?? 0);
        const method = attribute(span, ["http.request.method", "http.method"], "stringValue");
        const status = Number(attribute(span, ["http.response.status_code", "http.status_code"], "intValue"));
        const record = {
          trace_id: span.traceId.toLowerCase(), span_id: span.spanId.toLowerCase(),
          parent_span_id: span.parentSpanId ? span.parentSpanId.toLowerCase() : null,
          method: methods.has(method) ? method : null,
          kind: Number.isInteger(kind) && kind >= 0 && kind <= 5 ? kind : 0,
          status_code: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
          failed: [2, "2", "STATUS_CODE_ERROR"].includes(span.status?.code),
          duration_ms: duration, observed_at: new Date(time).toISOString(),
        };
        const id = record.trace_id + ":" + record.span_id;
        if (!spans.has(id)) spans.set(id, record);
      }
    }
  }
  return [...spans.values()];
}

export async function saveProjectTraces(pool, source, records) {
  await pool.query("SELECT public.ingest_project_traces($1,$2,$3,$4::jsonb)",
    [source.workspace, source.service, source.environment, JSON.stringify(records)]);
}
