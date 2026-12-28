#!/usr/bin/env bash
# Run only with a locally built investigator image. Both containers share a
# disposable loopback network with no external interfaces or published ports.
set -euo pipefail
cd "$(dirname "$0")/.."
image=${1:?Pass the local investigator image ID}
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 2
pg=postgres:16@sha256:a58e0deb74f7f4e9241cabc21dc18b9ba9d1e6d311fe099edbfd52fc8692c811
cid=$(docker run -d --rm --network none -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=signaldeck \
  -e PGDATA=/disposable/data --tmpfs /disposable:rw,size=512m "$pg" -c listen_addresses=127.0.0.1)
trap 'docker stop "$cid" >/dev/null' EXIT
for ((attempt=1; attempt<=45; attempt++)); do
  if docker exec "$cid" pg_isready -q -h 127.0.0.1 -U postgres -d signaldeck; then break; fi
  if (( attempt == 45 )); then echo "Offline database failed to start" >&2; exit 1; fi
  sleep 1
done
fixture_sql() { docker exec -i "$cid" psql -X -v ON_ERROR_STOP=1 -q -U postgres -d signaldeck; }
fixture_sql <<'SQL'
CREATE ROLE signaldeck_reader LOGIN;
CREATE ROLE signaldeck_ingest LOGIN;
SQL
for f in cloud-sql/migrations/{001*,002*,003_d*,003_a*,004*,005*,006*,007*,008*,009*,010*,011*,012*,013*}; do
  fixture_sql <"$f" >/dev/null
done
fixture_sql <<'SQL'
INSERT INTO workspaces(id,name) VALUES ('alpha','Alpha'),('beta','Beta');
INSERT INTO cloud_run_capture_targets VALUES ('alpha','fixture','us-central1','api','signaldeck_cloud_run_capture');
INSERT INTO endpoint_monitors(workspace_id,endpoint_url,service_name,probe_role)
  VALUES ('alpha','https://fixture.example.com/','api','signaldeck_endpoint_probe');
SQL
docker run --rm --pull=never --network "container:$cid" --cap-drop ALL --read-only --cpus=1 --memory=512m \
  -v "$PWD/scripts/check-fixtures:/app/check-fixtures:ro" --entrypoint node "$image" check-fixtures/replay.mjs
