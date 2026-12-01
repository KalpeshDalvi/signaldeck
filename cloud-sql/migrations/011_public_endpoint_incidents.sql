-- Apply only after a reviewed 010 rollout. Register approved endpoints separately.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';

DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'signaldeck_endpoint_probe') THEN
    CREATE ROLE signaldeck_endpoint_probe LOGIN;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO signaldeck_endpoint_probe', current_database());
END
$role$;

CREATE TABLE public.endpoint_monitors (
  workspace_id text NOT NULL REFERENCES public.workspaces(id) CHECK (workspace_id <> 'default'),
  endpoint_url text NOT NULL CHECK (endpoint_url ~ '^https://[a-z0-9.-]{1,253}/[^?#]*$' AND length(endpoint_url) <= 512),
  service_name text NOT NULL CHECK (service_name ~ '^[a-z][a-z0-9-]{0,62}$'),
  probe_role name NOT NULL,
  availability_target numeric(5,2) CHECK (availability_target > 0 AND availability_target <= 100),
  last_probe_at timestamptz,
  last_diagnostic text,
  first_failure_at timestamptz,
  consecutive_healthy integer NOT NULL DEFAULT 0,
  active_incident_id uuid,
  active_investigation_id uuid,
  PRIMARY KEY (workspace_id, endpoint_url),
  FOREIGN KEY (active_investigation_id, workspace_id) REFERENCES public.investigations(id, workspace_id),
  FOREIGN KEY (active_incident_id, workspace_id) REFERENCES public.incidents(id, workspace_id)
);
REVOKE ALL ON public.endpoint_monitors FROM PUBLIC;

CREATE TABLE public.endpoint_daily_samples (
  workspace_id text NOT NULL,
  endpoint_url text NOT NULL,
  day date NOT NULL,
  samples integer NOT NULL,
  healthy integer NOT NULL,
  PRIMARY KEY (workspace_id, endpoint_url, day),
  FOREIGN KEY (workspace_id, endpoint_url) REFERENCES public.endpoint_monitors(workspace_id, endpoint_url)
);
REVOKE ALL ON public.endpoint_daily_samples FROM PUBLIC;

CREATE FUNCTION public.record_endpoint_probe(
  p_workspace text, p_service text, p_url text, p_observed timestamptz, p_status integer,
  p_diagnostic text, p_duration integer
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $probe$
DECLARE
  monitor public.endpoint_monitors%ROWTYPE;
  v_slot bigint;
  v_gap boolean;
  v_healthy boolean;
  v_first_failure timestamptz;
  v_recovery_count integer;
  v_investigation uuid;
  v_incident uuid;
  v_key text;
  v_mechanism text;
  v_outcome text := 'recorded';
BEGIN
  SELECT * INTO monitor FROM public.endpoint_monitors
  WHERE workspace_id = p_workspace AND service_name = p_service AND endpoint_url = p_url
    AND probe_role = session_user
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Endpoint monitor is not authorized' USING ERRCODE = '42501'; END IF;
  IF p_observed IS NULL OR p_observed < statement_timestamp() - INTERVAL '30 minutes'
    OR p_observed > statement_timestamp() + INTERVAL '10 seconds'
    OR p_duration IS NULL OR p_duration NOT BETWEEN 0 AND 10000
    OR (p_status IS NOT NULL AND p_status NOT BETWEEN 100 AND 599)
    OR p_diagnostic IS NULL OR p_diagnostic NOT IN (
      'healthy','iap_oauth_credentials_missing','unexpected_status','content_mismatch',
      'timeout','dns_resolution_failed','tls_verification_failed','network_error'
    ) OR (p_diagnostic IN ('healthy','content_mismatch') AND p_status IS DISTINCT FROM 200)
    OR (p_diagnostic = 'iap_oauth_credentials_missing' AND p_status IS DISTINCT FROM 502)
  THEN
    RAISE EXCEPTION 'Invalid endpoint observation' USING ERRCODE = '22023';
  END IF;

  v_slot := floor(extract(epoch FROM p_observed) / 60)::bigint;
  IF v_slot <= floor(extract(epoch FROM monitor.last_probe_at) / 60)::bigint THEN RETURN 'duplicate'; END IF;
  v_healthy := p_diagnostic = 'healthy';
  v_gap := monitor.last_probe_at IS NULL OR v_slot > floor(extract(epoch FROM monitor.last_probe_at) / 60)::bigint + 1;
  v_investigation := monitor.active_investigation_id;
  v_incident := monitor.active_incident_id;
  v_first_failure := CASE WHEN v_healthy THEN NULL
    WHEN v_gap THEN p_observed ELSE COALESCE(monitor.first_failure_at, p_observed) END;
  v_recovery_count := CASE WHEN v_healthy
    THEN CASE WHEN v_gap THEN 1 ELSE LEAST(monitor.consecutive_healthy + 1, 2) END ELSE 0 END;

  INSERT INTO public.endpoint_daily_samples (workspace_id, endpoint_url, day, samples, healthy)
  VALUES (p_workspace, p_url, (p_observed AT TIME ZONE 'America/Chicago')::date, 1, v_healthy::integer)
  ON CONFLICT (workspace_id, endpoint_url, day) DO UPDATE SET
    samples = public.endpoint_daily_samples.samples + 1,
    healthy = public.endpoint_daily_samples.healthy + EXCLUDED.healthy;

  v_mechanism := CASE p_diagnostic
    WHEN 'iap_oauth_credentials_missing' THEN 'Google Identity-Aware Proxy returned HTTP 502 because OAuth client credentials were unavailable.'
    WHEN 'dns_resolution_failed' THEN 'The public probe could not resolve the endpoint hostname.'
    WHEN 'tls_verification_failed' THEN 'The probe could not verify the TLS connection to the public endpoint.'
  END;
  IF NOT v_healthy AND v_incident IS NULL AND
    (p_diagnostic = 'iap_oauth_credentials_missing' OR v_first_failure < p_observed) THEN
    v_key := 'endpoint:' || encode(sha256(convert_to(p_url, 'UTF8')), 'hex') || ':' || v_slot::text;
    INSERT INTO public.investigations (
      workspace_id, incident_key, incident_at, environment, impacted_service, hypothesis, verified_mechanism,
      immediate_recovery, recurrence_prevention, verification_plan, limitations
    ) VALUES (
      p_workspace, v_key, v_first_failure, 'production', p_service,
      'A public endpoint check failed.', v_mechanism,
      CASE p_diagnostic
        WHEN 'iap_oauth_credentials_missing' THEN 'Review the endpoint IAP OAuth configuration and restore the approved client credentials or authorized prior configuration.'
        WHEN 'dns_resolution_failed' THEN 'Check the hostname and its authoritative DNS records from a second resolver.'
        WHEN 'tls_verification_failed' THEN 'Check the certificate, hostname and trust chain presented by the public endpoint.'
        ELSE 'Check the public edge and trace the failure through the load balancer and application.'
      END, 'Monitor the public endpoint and review related edge and application changes before rollout.',
      'Verify the expected homepage on consecutive external probes.',
      'Impact is measured from the probe location. The underlying change and customer-visible onset require additional evidence.'
    ) RETURNING id INTO v_investigation;
    INSERT INTO public.incidents (workspace_id, title, service_name, environment, severity, status, summary, started_at)
    VALUES (p_workspace, 'Public endpoint failure · ' || p_service, p_service, 'production', 'SEV-2',
      'detected', 'The configured public response failed verification.', v_first_failure)
    RETURNING id INTO v_incident;
    INSERT INTO public.incident_investigation_links (workspace_id, investigation_id, incident_id)
    VALUES (p_workspace, v_investigation, v_incident);
    v_outcome := 'opened';
  ELSIF v_incident IS NOT NULL AND NOT v_healthy AND v_mechanism IS NOT NULL THEN
    UPDATE public.investigations SET verified_mechanism = v_mechanism, updated_at = statement_timestamp(),
      immediate_recovery = CASE WHEN p_diagnostic = 'iap_oauth_credentials_missing'
        THEN 'Review the endpoint IAP OAuth configuration and restore the approved client credentials or authorized prior configuration.'
        ELSE immediate_recovery END
    WHERE id = v_investigation AND workspace_id = p_workspace AND verified_mechanism IS NULL;
    IF FOUND THEN v_outcome := 'finding_added'; END IF;
  ELSIF v_incident IS NOT NULL AND v_recovery_count = 2 THEN
    UPDATE public.incidents SET status = 'resolved', resolved_at = p_observed, updated_at = statement_timestamp()
    WHERE id = v_incident AND workspace_id = p_workspace;
    UPDATE public.investigations SET status = 'resolved', updated_at = statement_timestamp()
    WHERE id = v_investigation AND workspace_id = p_workspace;
    v_outcome := 'resolved';
  END IF;

  IF (v_outcome = 'opened' AND v_first_failure < p_observed) OR v_outcome = 'resolved' THEN
    INSERT INTO public.investigation_evidence (
      workspace_id, investigation_id, source_type, source_event_id, source_event_at, resource_name, summary, payload
    ) VALUES (
      p_workspace, v_investigation, 'metric', 'endpoint-probe:' ||
        floor(extract(epoch FROM monitor.last_probe_at) / 60)::bigint::text, monitor.last_probe_at,
      p_url, CASE WHEN v_outcome = 'resolved' THEN 'First successful recovery check' ELSE 'First failed endpoint check' END,
      jsonb_build_object('provider', 'endpoint_probe', 'diagnostic', monitor.last_diagnostic)
    );
  END IF;

  IF v_outcome IN ('opened','finding_added','resolved') THEN
    INSERT INTO public.investigation_evidence (
      workspace_id, investigation_id, source_type, source_event_id, source_event_at, resource_name, summary, payload
    ) VALUES (
      p_workspace, v_investigation, 'metric', 'endpoint-probe:' || v_slot::text,
      p_observed, p_url, CASE WHEN v_healthy THEN 'Public endpoint recovered' ELSE 'Public endpoint check failed' END,
      jsonb_strip_nulls(jsonb_build_object('provider', 'endpoint_probe', 'status_code', p_status,
        'diagnostic', p_diagnostic, 'duration_ms', p_duration))
    );
  END IF;

  UPDATE public.endpoint_monitors SET last_probe_at = p_observed, last_diagnostic = p_diagnostic,
    first_failure_at = v_first_failure, consecutive_healthy = v_recovery_count,
    active_incident_id = CASE WHEN v_outcome = 'resolved' THEN NULL ELSE v_incident END,
    active_investigation_id = CASE WHEN v_outcome = 'resolved' THEN NULL ELSE v_investigation END
  WHERE workspace_id = p_workspace AND endpoint_url = p_url;
  RETURN v_outcome;
END
$probe$;

REVOKE ALL ON FUNCTION public.record_endpoint_probe(text,text,text,timestamptz,integer,text,integer) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO signaldeck_endpoint_probe;
GRANT EXECUTE ON FUNCTION public.record_endpoint_probe(text,text,text,timestamptz,integer,text,integer)
  TO signaldeck_endpoint_probe;
GRANT SELECT (workspace_id, endpoint_url, service_name, availability_target, last_probe_at, last_diagnostic)
  ON public.endpoint_monitors TO signaldeck_reader;
GRANT SELECT ON public.endpoint_daily_samples TO signaldeck_reader;
COMMIT;
