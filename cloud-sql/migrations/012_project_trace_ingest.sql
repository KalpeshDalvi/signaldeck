-- Registers a procedure-only trace connection. Existing telemetry permissions stay in place.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signaldeck_project_trace_writer') THEN
    CREATE ROLE signaldeck_project_trace_writer LOGIN;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO signaldeck_project_trace_writer', current_database());
END
$role$;

CREATE TABLE public.project_trace_sources (
  workspace_id text NOT NULL REFERENCES public.workspaces(id) CHECK (workspace_id <> 'default'),
  service_name text NOT NULL CHECK (service_name ~ '^[a-z][a-z0-9-]{0,62}$'),
  environment text NOT NULL CHECK (environment ~ '^[a-z][a-z0-9-]{0,62}$'),
  ingest_role name NOT NULL,
  PRIMARY KEY (workspace_id, service_name, environment)
);
REVOKE ALL ON public.project_trace_sources FROM PUBLIC;

CREATE FUNCTION public.ingest_project_traces(p_workspace text, p_service text, p_environment text, p_spans jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $ingest$
DECLARE
  saved integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.project_trace_sources
    WHERE workspace_id = p_workspace AND service_name = p_service AND environment = p_environment
      AND ingest_role = session_user
  ) THEN RAISE EXCEPTION 'Trace source is not registered for this connection' USING ERRCODE = '42501'; END IF;

  IF jsonb_typeof(p_spans) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Trace batch must be an array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_spans) > 500 THEN RAISE EXCEPTION 'Trace batch limit exceeded' USING ERRCODE = '22023'; END IF;
  IF jsonb_array_length(p_spans) = 0 THEN RETURN 0; END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_spans) AS s(trace_id text, span_id text, parent_span_id text, method text,
      kind smallint, status_code integer, failed boolean, duration_ms double precision, observed_at timestamptz)
    WHERE trace_id IS NULL OR trace_id !~ '^[0-9a-f]{32}$' OR trace_id ~ '^0+$'
      OR span_id IS NULL OR span_id !~ '^[0-9a-f]{16}$' OR span_id ~ '^0+$'
      OR (parent_span_id IS NOT NULL AND (parent_span_id !~ '^[0-9a-f]{16}$' OR parent_span_id ~ '^0+$' OR parent_span_id = span_id))
      OR (method IS NOT NULL AND method NOT IN ('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS','CONNECT','TRACE'))
      OR kind IS NULL OR kind NOT BETWEEN 0 AND 5
      OR (status_code IS NOT NULL AND status_code NOT BETWEEN 100 AND 599)
      OR duration_ms IS NULL OR duration_ms NOT BETWEEN 0 AND 3600000
      OR observed_at IS NULL OR observed_at NOT BETWEEN statement_timestamp() - INTERVAL '24 hours'
        AND statement_timestamp() + INTERVAL '5 minutes'
  ) THEN RAISE EXCEPTION 'Invalid project trace evidence' USING ERRCODE = '22023'; END IF;

  -- Serialize replays per workspace so the existing trace lookup index can enforce idempotence
  -- without building a new unique index over the shared Lab telemetry table.
  PERFORM pg_advisory_xact_lock(hashtextextended('project-traces:' || p_workspace, 0));
  WITH candidate AS (
    SELECT DISTINCT ON (trace_id, span_id) *
    FROM jsonb_to_recordset(p_spans) AS s(trace_id text, span_id text, parent_span_id text, method text,
      kind smallint, status_code integer, failed boolean, duration_ms double precision, observed_at timestamptz)
    ORDER BY trace_id, span_id, observed_at
  )
  INSERT INTO public.telemetry_events (workspace_id, signal_type, service_name, environment, severity, message,
    trace_id, span_id, parent_span_id, duration_ms, status_code, attributes, observed_at)
  SELECT p_workspace, 'trace', p_service, p_environment,
    CASE WHEN s.failed OR s.status_code >= 500 THEN 'ERROR' ELSE 'INFO' END,
    CASE s.kind WHEN 2 THEN 'Server request' WHEN 3 THEN 'Dependency call' ELSE 'Application work' END,
    s.trace_id, s.span_id, s.parent_span_id, s.duration_ms, s.status_code,
    jsonb_strip_nulls(jsonb_build_object('otel.span.kind', s.kind, 'http.request.method', s.method)),
    s.observed_at
  FROM candidate s
  WHERE NOT EXISTS (
    SELECT 1 FROM public.telemetry_events e
    WHERE e.trace_id = s.trace_id AND e.span_id = s.span_id
      AND e.workspace_id = p_workspace AND e.signal_type = 'trace'
  );
  GET DIAGNOSTICS saved = ROW_COUNT;
  RETURN saved;
END
$ingest$;

REVOKE ALL ON FUNCTION public.ingest_project_traces(text,text,text,jsonb) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO signaldeck_project_trace_writer;
GRANT EXECUTE ON FUNCTION public.ingest_project_traces(text,text,text,jsonb) TO signaldeck_project_trace_writer;
COMMIT;
