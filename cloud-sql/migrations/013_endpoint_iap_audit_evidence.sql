-- Apply after review. Register approved endpoints and their source scope separately.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.endpoint_audit_targets (
  workspace_id text NOT NULL,
  endpoint_url text NOT NULL,
  project_id text NOT NULL CHECK (project_id ~ '^[a-z][a-z0-9-]{0,62}$'),
  region text NOT NULL CHECK (region ~ '^[a-z][a-z0-9-]{0,62}$'),
  PRIMARY KEY (workspace_id, endpoint_url),
  FOREIGN KEY (workspace_id, endpoint_url) REFERENCES public.endpoint_monitors(workspace_id, endpoint_url)
);
REVOKE ALL ON public.endpoint_audit_targets FROM PUBLIC;

CREATE FUNCTION public.pending_endpoint_iap_audit(
  p_workspace text, p_url text, p_service text, p_project text, p_region text
)
RETURNS TABLE (investigation_id uuid, failed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $pending$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.endpoint_audit_targets a
    JOIN public.endpoint_monitors m USING (workspace_id, endpoint_url)
    WHERE a.workspace_id = p_workspace AND a.endpoint_url = p_url AND m.service_name = p_service
      AND a.project_id = p_project AND a.region = p_region AND m.probe_role = session_user
  ) THEN
    RAISE EXCEPTION 'Endpoint audit scope is not authorized' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT i.id, e.source_event_at
  FROM public.investigations i
  JOIN public.investigation_evidence e ON e.investigation_id = i.id AND e.workspace_id = i.workspace_id
  WHERE i.workspace_id = p_workspace AND i.impacted_service = p_service
    AND i.incident_key LIKE 'endpoint:' || encode(sha256(convert_to(p_url, 'UTF8')), 'hex') || ':%'
    AND i.incident_at >= statement_timestamp() - INTERVAL '25 minutes'
    AND e.source_type = 'metric' AND e.resource_name = p_url
    AND e.source_event_at >= statement_timestamp() - INTERVAL '20 minutes'
    AND e.payload->>'provider' = 'endpoint_probe' AND e.payload->>'diagnostic' = 'iap_oauth_credentials_missing'
    AND e.payload->>'status_code' = '502'
    AND NOT EXISTS (
      SELECT 1 FROM public.investigation_evidence existing
      WHERE existing.investigation_id = i.id AND existing.workspace_id = i.workspace_id
        AND existing.source_type = 'deployment_change' AND existing.payload->>'provider' = 'cloud_run_audit'
    )
  ORDER BY e.source_event_at DESC, i.id LIMIT 1;
END
$pending$;

CREATE FUNCTION public.archive_endpoint_iap_audit(
  p_workspace text, p_url text, p_service text, p_project text, p_region text,
  p_investigation uuid, p_insert_id text, p_observed timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $archive$
DECLARE
  v_failed_at timestamptz;
BEGIN
  -- Serialize writes on the audit registration without blocking the monitor's detection updates.
  PERFORM 1 FROM public.endpoint_audit_targets
  WHERE workspace_id = p_workspace AND endpoint_url = p_url AND project_id = p_project AND region = p_region
    AND EXISTS (
      SELECT 1 FROM public.endpoint_monitors m WHERE m.workspace_id = p_workspace AND m.endpoint_url = p_url
        AND m.service_name = p_service AND m.probe_role = session_user
    )
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Endpoint audit scope is not authorized' USING ERRCODE = '42501';
  END IF;

  SELECT failed_at INTO v_failed_at
  FROM public.pending_endpoint_iap_audit(p_workspace, p_url, p_service, p_project, p_region)
  WHERE investigation_id = p_investigation;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_insert_id IS NULL OR p_insert_id !~ '^[A-Za-z0-9_.:-]{1,100}$' OR p_observed IS NULL
    OR p_observed >= v_failed_at OR p_observed < v_failed_at - INTERVAL '15 minutes'
  THEN
    RAISE EXCEPTION 'Invalid endpoint audit evidence' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.investigation_evidence (
    workspace_id, investigation_id, source_type, source_event_id, source_event_at, resource_name, summary, payload
  ) VALUES (
    p_workspace, p_investigation, 'deployment_change', 'cloud-run-audit:' || p_insert_id, p_observed,
    p_service, 'Cloud Run audit recorded a service update enabling IAP',
    jsonb_build_object('provider', 'cloud_run_audit', 'project', p_project, 'region', p_region, 'service', p_service,
      'provider_insert_id', p_insert_id, 'method', 'google.cloud.run.v1.Services.ReplaceService', 'iap_enabled', true)
  )
  ON CONFLICT (investigation_id, source_type, source_event_id) DO NOTHING;
  RETURN FOUND;
END
$archive$;

REVOKE ALL ON FUNCTION public.pending_endpoint_iap_audit(text,text,text,text,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.archive_endpoint_iap_audit(text,text,text,text,text,uuid,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.pending_endpoint_iap_audit(text,text,text,text,text) TO signaldeck_endpoint_probe;
GRANT EXECUTE ON FUNCTION public.archive_endpoint_iap_audit(text,text,text,text,text,uuid,text,timestamptz) TO signaldeck_endpoint_probe;
COMMIT;
