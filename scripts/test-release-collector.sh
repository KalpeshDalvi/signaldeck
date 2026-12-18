#!/usr/bin/env bash
# Validate both full collector configs with no credentials, cluster access or network.
set -euo pipefail
cd "$(dirname "$0")/.."
image=$(awk '$1=="image:" {print $2;exit}' incident-lab/k8s/collector.yaml)
[[ "$image" =~ ^otel/opentelemetry-collector-contrib:[0-9.]+@sha256:[0-9a-f]{64}$ ]]
for manifest in incident-lab/k8s/collector.yaml deploy/gke/signaldeck-otel-collector.yaml; do
  grep -Fq "image: $image" "$manifest"
  grep -Fq 'endpoint: ${env:SIGNALDECK_OTLP_ENDPOINT}' "$manifest"
  grep -Fq 'key: otlp-endpoint' "$manifest"
  grep -Fq 'send_batch_max_size: 500' "$manifest"
  if grep -Eq 'vercel[.]app|compression: gzip' "$manifest"; then exit 1; fi
  awk '/^  collector.yaml: \|/{emit=1;next} /^---/{emit=0} emit{sub(/^    /,"");print}' "$manifest" |
    docker run --rm --platform linux/amd64 --network none --cap-drop ALL --read-only -i \
      -e SIGNALDECK_OTLP_ENDPOINT=https://fixture.invalid -e SIGNALDECK_INGESTION_KEY=fixture \
      "$image" validate --config=file:/dev/stdin
  echo "$manifest validated"
done

# Exercise the real batch processor and exporter over loopback, omitting only the Kubernetes API receiver.
# Supply Python 3.12 via the same locked Lab base. Neither container can reach an external network.
python_image=$(awk 'NR==1 {print $2}' incident-lab/Dockerfile)
[[ "$python_image" =~ ^python:3.12-alpine@sha256:[0-9a-f]{64}$ ]]
config=$(awk '/^  collector.yaml: \|/{emit=1;next} /^---/{emit=0} emit{sub(/^    /,"");print}' incident-lab/k8s/collector.yaml |
  sed '/^  k8sobjects:/,/^processors:/{ /^processors:/!d; };s/\[otlp, k8sobjects\]/[otlp]/')
cid=$(docker run --rm -d --platform linux/amd64 --network none --cap-drop ALL --read-only \
  -e SIGNALDECK_OTLP_ENDPOINT=http://127.0.0.1:18080 -e SIGNALDECK_INGESTION_KEY=fixture \
  -e "FIXTURE_CONFIG=$config" "$image" --config=env:FIXTURE_CONFIG)
trap 'docker stop "$cid" >/dev/null || true' EXIT
docker run --rm -i --platform linux/amd64 --network "container:$cid" --cap-drop ALL --read-only "$python_image" python - <<'PY'
import json, time, urllib.request, http.server, threading, collections
attempts = []
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        spans = [span["name"] for row in body["resourceSpans"] for scope in row["scopeSpans"] for span in scope["spans"]]
        assert self.path == "/v1/traces" and self.headers["Authorization"] == "Bearer fixture"
        assert self.headers.get_content_type() == "application/json" and 0 < len(spans) <= 500
        attempts.append(spans)
        self.send_response(503 if len(attempts) == 1 else 200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b"{}")
server = http.server.HTTPServer(("127.0.0.1",18080), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
for i in range(100):
    try:
        with urllib.request.urlopen("http://127.0.0.1:13133/",timeout=1) as r:
            if r.status == 200: break
    except OSError:
        time.sleep(.1)
else:
    raise RuntimeError("No collector readiness")
names = ["fixture-" + str(i) for i in range(501)]
spans = [dict(traceId=f"{i:032x}",spanId=f"{i:016x}",name=name) for i,name in enumerate(names,1)]
body = json.dumps(dict(resourceSpans=[dict(scopeSpans=[dict(spans=spans)])])).encode()
req = urllib.request.Request("http://127.0.0.1:4318/v1/traces", body, {"Content-Type":"application/json"})
with urllib.request.urlopen(req, timeout=5) as response:
    assert response.status == 200
for i in range(300):
    if sum(map(len,attempts[1:])) >= 501: break
    time.sleep(.1)
server.shutdown()
assert len(attempts) >= 3 and attempts[0] in attempts[1:], "503 was not retried"
assert collections.Counter(n for batch in attempts[1:] for n in batch) == collections.Counter(names)
print("501 spans accounted for across bounded JSON batches after one HTTP 503")
PY
