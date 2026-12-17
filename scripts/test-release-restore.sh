#!/usr/bin/env bash
# No connection arguments. All SQL runs inside a new, offline test cluster.
set -euo pipefail
cd "$(dirname "$0")/.."
image=postgres:16@sha256:a58e0deb74f7f4e9241cabc21dc18b9ba9d1e6d311fe099edbfd52fc8692c811
cid=$(docker run -d --rm --network none -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=signaldeck -e PGDATA=/disposable/data --tmpfs /disposable:rw,size=512m "$image" -c listen_addresses='')
trap 'docker stop "$cid" >/dev/null' EXIT
for ((attempt=1; attempt<=45; attempt++)); do
  if docker exec "$cid" pg_isready -q -U postgres -d signaldeck && docker exec "$cid" sh -c 'test "$(cat /proc/1/comm)" = postgres'; then break; fi
  if (( attempt == 45 )); then echo "Disposable cluster failed to start" >&2; exit 1; fi
  sleep 1
done
fixture_sql() { docker exec -i "$cid" psql -X -v ON_ERROR_STOP=1 -q -U postgres -d "$1"; }
fixture_sql signaldeck <<'SQL'
CREATE ROLE signaldeck_reader LOGIN;
CREATE ROLE signaldeck_ingest LOGIN;
SQL
for f in cloud-sql/migrations/{001*,002*,003_d*,003_a*,004*,005*,006*,007*,008*,009*,010*,011*,012*,013*}; do fixture_sql signaldeck <"$f" >/dev/null; done
fixture_sql signaldeck <<'SQL'
GRANT SELECT ON telemetry_events TO signaldeck_reader;
GRANT INSERT ON telemetry_events TO signaldeck_ingest;
INSERT INTO workspaces(id,name) VALUES ('alpha','Fixture');
WITH i AS (INSERT INTO investigations(workspace_id,incident_key,incident_at,environment) VALUES ('alpha','test',now(),'lab') RETURNING id)
INSERT INTO investigation_evidence(workspace_id, investigation_id,source_type,source_event_id) SELECT 'alpha',id,'trace','fixture-only' FROM i;
SQL
before=$(fixture_sql signaldeck <docs/enterprise-rc1/preflight.sql)
docker exec "$cid" pg_dump -U postgres -Fc -d signaldeck -f /disposable/archive
docker exec "$cid" createdb -U postgres recovered
docker exec "$cid" pg_restore --exit-on-error -U postgres -d recovered /disposable/archive
after=$(fixture_sql recovered <docs/enterprise-rc1/preflight.sql)
diff -u <(printf "%s\n" "$before") <(printf "%s\n" "$after")
fixture_sql recovered <<'SQL'
DO $$ BEGIN
  IF has_any_column_privilege('signaldeck_reader','investigation_evidence','INSERT,UPDATE')
    OR has_table_privilege('signaldeck_ingest','investigation_evidence','SELECT,UPDATE,DELETE')
    OR has_any_column_privilege('signaldeck_cloud_run_capture','incidents','INSERT,UPDATE')
    OR has_function_privilege('signaldeck_reader','cleanup_workspace_telemetry(text,integer,integer)','EXECUTE')
    OR NOT has_table_privilege('signaldeck_ingest','telemetry_events','INSERT')
    OR NOT EXISTS (SELECT FROM pg_constraint WHERE conname='investigation_evidence_same_workspace' AND convalidated)
  THEN RAISE EXCEPTION 'Unsafe restored privileges or missing workspace constraint'; END IF;
END $$;
SET ROLE signaldeck_reader;
DO $$ BEGIN IF (SELECT count(*) FROM investigation_evidence e JOIN investigations i ON i.id=e.investigation_id AND i.workspace_id=e.workspace_id WHERE e.source_event_id='fixture-only') <> 1 THEN RAISE EXCEPTION 'Missing evidence'; END IF; END $$;
SQL
echo "Restore and catalog comparison passed"
