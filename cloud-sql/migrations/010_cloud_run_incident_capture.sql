-- Proposed rollout. Apply after 003_archive_runtime_grants and 007_incident_investigation_links.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signaldeck_cloud_run_capture') THEN
    CREATE ROLE signaldeck_cloud_run_capture LOGIN;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO signaldeck_cloud_run_capture', current_database());
END
$role$;

CREATE TABLE IF NOT EXISTS public.cloud_run_capture_targets (
  workspace_id text NOT NULL REFERENCES public.workspaces(id),
  project_id text NOT NULL,
  region text NOT NULL,
  service_name text NOT NULL,
  capture_role name NOT NULL,
  PRIMARY KEY (project_id, region, service_name),
  CHECK (workspace_id <> 'default' AND workspace_id ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  CHECK (project_id ~ '^[a-z][a-z0-9-]{0,62}$' AND region ~ '^[a-z][a-z0-9-]{0,62}$'
    AND service_name ~ '^[a-z][a-z0-9-]{0,62}$')
);
REVOKE ALL ON public.cloud_run_capture_targets FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.capture_cloud_run_failure(
  p_workspace text, p_project text, p_region text, p_service text, p_revision text,
  p_insert_id text, p_at timestamptz, p_status integer, p_diagnostic text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $capture$
DECLARE
  v_key text;
  v_source_id text;
  v_investigation uuid;
  v_incident uuid;
  v_inserted integer;
  v_mechanism text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.cloud_run_capture_targets
    WHERE workspace_id = p_workspace AND project_id = p_project AND region = p_region
      AND service_name = p_service AND capture_role = session_user
  ) THEN
    RAISE EXCEPTION 'Cloud Run capture target is not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_at IS NULL OR p_at < statement_timestamp() - INTERVAL '7 days'
    OR p_at > statement_timestamp() + INTERVAL '1 minute'
    OR p_revision IS NULL OR p_revision !~ '^[a-z][a-z0-9-]{0,62}$'
    OR NOT starts_with(p_revision, p_service || '-')
    OR p_insert_id IS NULL OR p_insert_id !~ '^[A-Za-z0-9_.:-]{1,100}$'
    OR p_diagnostic IS NULL OR p_diagnostic NOT IN (
      'startup_failure', 'no_available_instance', 'invalid_or_interrupted_response', 'unattributed'
    ) OR p_status IS NULL OR NOT (p_status BETWEEN 500 AND 599 OR (p_status = 429 AND p_diagnostic = 'no_available_instance'))
  THEN
    RAISE EXCEPTION 'Invalid Cloud Run failure evidence' USING ERRCODE = '22023';
  END IF;

  -- A stable five-minute revision window groups request failures, including concurrent runs and late records.
  v_key := 'cloud-run:' || p_project || ':' || p_region || ':' || p_service || ':' ||
    p_revision || ':' || floor(extract(epoch FROM p_at) / 300)::bigint::text;
  v_source_id := encode(sha256(convert_to(jsonb_build_array(
    p_project, p_region, p_service, p_revision, extract(epoch FROM p_at), p_insert_id
  )::text, 'UTF8')), 'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(jsonb_build_array(
    'cloud-run-capture', p_workspace, p_project, p_region, p_service
  )::text, 0));

  -- Attribute only the request carrying the provider diagnostic. Leave the initiating cause unresolved.
  v_mechanism := CASE p_diagnostic
    WHEN 'startup_failure' THEN 'Cloud Run attributed an affected request to an instance that failed to start.'
    WHEN 'no_available_instance' THEN 'Cloud Run reported no available instance for an affected request.'
  END;
  INSERT INTO public.investigations (
    workspace_id, incident_key, incident_at, environment, impacted_service, hypothesis,
    verified_mechanism, immediate_recovery, recurrence_prevention, verification_plan, limitations
  ) VALUES (
    p_workspace, v_key, p_at, 'production', p_service,
    'Cloud Run request failures were observed on revision ' || p_revision || '.',
    v_mechanism,
    'Check revision readiness and error rate. If a healthy revision is available, review the impact before shifting traffic.',
    'Correlate deployment events, startup logs, and application traces to confirm the initiating failure before changing configuration.',
    'Confirm successful responses on the affected operation and a sustained return to baseline error rates.',
    'Request logs describe observed failures. Coverage depends on traffic and log delivery. The initiating cause and actor remain unverified.'
  ) ON CONFLICT (workspace_id, incident_key) DO NOTHING;

  SELECT id INTO STRICT v_investigation FROM public.investigations
  WHERE workspace_id = p_workspace AND incident_key = v_key;
  INSERT INTO public.investigation_evidence (
    workspace_id, investigation_id, source_type, source_event_id, source_event_at, resource_name, summary, payload
  ) VALUES (
    p_workspace, v_investigation, 'application_log', v_source_id, p_at, p_revision,
    'Cloud Run request returned HTTP ' || p_status::text,
    jsonb_build_object('provider', 'cloud_run', 'project', p_project, 'region', p_region,
      'service', p_service, 'revision', p_revision, 'provider_insert_id', p_insert_id,
      'log_name', 'projects/' || p_project || '/logs/run.googleapis.com%2Frequests',
      'status_code', p_status, 'diagnostic', p_diagnostic)
  ) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN RETURN false; END IF;

  UPDATE public.investigations
  SET incident_at = LEAST(incident_at, p_at),
      verified_mechanism = COALESCE(verified_mechanism, v_mechanism),
      updated_at = statement_timestamp()
  WHERE id = v_investigation AND workspace_id = p_workspace;

  SELECT incident_id INTO v_incident FROM public.incident_investigation_links
  WHERE workspace_id = p_workspace AND investigation_id = v_investigation;
  IF v_incident IS NULL THEN
    INSERT INTO public.incidents (workspace_id, title, service_name, environment, severity, status, summary, started_at)
    VALUES (p_workspace, 'Cloud Run request failures · ' || p_service, p_service, 'production', 'SEV-3',
      'detected', 'Failed requests were observed on Cloud Run revision ' || p_revision || '.', p_at)
    RETURNING id INTO v_incident;
    INSERT INTO public.incident_investigation_links (workspace_id, investigation_id, incident_id)
    VALUES (p_workspace, v_investigation, v_incident);
  ELSE
    UPDATE public.incidents SET started_at = LEAST(started_at, p_at)
    WHERE workspace_id = p_workspace AND id = v_incident;
  END IF;
  RETURN true;
END
$capture$;

REVOKE ALL ON FUNCTION public.capture_cloud_run_failure(text,text,text,text,text,text,timestamptz,integer,text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO signaldeck_cloud_run_capture;
GRANT EXECUTE ON FUNCTION public.capture_cloud_run_failure(text,text,text,text,text,text,timestamptz,integer,text)
  TO signaldeck_cloud_run_capture;
GRANT SELECT (id, workspace_id, title, service_name, environment, severity, status, owner, started_at, updated_at, resolved_at)
  ON public.incidents TO signaldeck_reader;
GRANT SELECT (workspace_id, investigation_id, incident_id)
  ON public.incident_investigation_links TO signaldeck_reader;

COMMIT;
