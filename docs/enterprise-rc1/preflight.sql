-- Read-only catalog inspection. No business rows, identities, passwords or telemetry.
-- Use a pre-authorized metadata connection. Missing/false results need review.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '1s';
SELECT current_setting('server_version_num')::int / 10000 AS postgres_major,
       current_setting('transaction_read_only') AS transaction_read_only;

SELECT object_name, to_regclass('public.' || object_name) IS NOT NULL AS present
FROM unnest(ARRAY['workspaces','telemetry_events','incidents','investigations',
  'investigation_evidence','investigation_acknowledgements','incident_investigation_links',
  'cloud_run_capture_targets','endpoint_monitors','endpoint_daily_samples',
  'project_trace_sources','endpoint_audit_targets']) AS objects(object_name) ORDER BY object_name;

SELECT idx, coalesce(i.indisvalid AND i.indisready, false) AS usable
FROM unnest(ARRAY['telemetry_workspace_type_time_idx','telemetry_trace_idx',
  'telemetry_workspace_ingested_idx','investigations_workspace_time_idx',
  'investigation_evidence_timeline_idx','investigation_evidence_workspace_idx',
  'incident_investigation_links_incident_idx']) AS indexes(idx)
LEFT JOIN pg_index i ON i.indexrelid = to_regclass('public.' || idx) ORDER BY idx;

SELECT EXISTS (SELECT FROM pg_constraint WHERE conname='investigation_evidence_same_workspace'
  AND convalidated AND conrelid=to_regclass('public.investigation_evidence')) AS archive_workspace_fk;

WITH roles(name) AS (VALUES ('signaldeck_ingest'),('signaldeck_reader'),('signaldeck_investigator'),
 ('signaldeck_incident_writer'),('signaldeck_endpoint_probe'),('signaldeck_project_trace_writer'),
 ('signaldeck_cloud_run_capture'))
SELECT name, r.oid IS NOT NULL AS present, r.rolcanlogin AS login,
  (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR
   has_schema_privilege(r.oid,'public','CREATE')) AS elevated,
  has_any_column_privilege(r.oid,to_regclass('public.telemetry_events'),'SELECT') AS raw_read,
  has_any_column_privilege(r.oid,to_regclass('public.telemetry_events'),'INSERT') AS raw_insert,
  has_any_column_privilege(r.oid,to_regclass('public.investigation_evidence'),'UPDATE')
    OR has_table_privilege(r.oid,to_regclass('public.investigation_evidence'),'DELETE,TRUNCATE') AS mutable_evidence,
  has_any_column_privilege(r.oid,to_regclass('public.incidents'),'INSERT,UPDATE') AS direct_incident_write
FROM roles LEFT JOIN pg_roles r ON r.rolname=roles.name ORDER BY name;

WITH routines(signature, caller) AS (VALUES
  ('capture_cloud_run_failure(text,text,text,text,text,text,timestamptz,integer,text)','signaldeck_cloud_run_capture'),
  ('record_endpoint_probe(text,text,text,timestamptz,integer,text,integer)','signaldeck_endpoint_probe'),
  ('pending_endpoint_iap_audit(text,text,text,text,text)','signaldeck_endpoint_probe'),
  ('archive_endpoint_iap_audit(text,text,text,text,text,uuid,text,timestamptz)','signaldeck_endpoint_probe'),
  ('ingest_project_traces(text,text,text,jsonb)','signaldeck_project_trace_writer'),
  ('cleanup_workspace_telemetry(text,integer,integer)',NULL))
SELECT signature, p.oid IS NOT NULL AS present, p.prosecdef AS security_definer,
  has_function_privilege(r.oid,p.oid,'EXECUTE') AS expected_caller_has_execute,
  EXISTS (SELECT FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
          WHERE acl.grantee=0 AND acl.privilege_type='EXECUTE') AS public_execute
FROM routines LEFT JOIN pg_proc p ON p.oid=to_regprocedure('public.' || signature)
LEFT JOIN pg_roles r ON r.rolname=caller ORDER BY signature;
ROLLBACK;
