#!/usr/bin/env bash
# Smoke-test local amd64 images only. No host ports, volumes, real credentials or outbound traffic.
set -euo pipefail
rev=${1:?Provide the reviewed git short SHA}
[[ "$rev" =~ ^[0-9a-f]{7,40}$ ]] || exit 2
for name in dashboard cloud-run-ingest cloud-run-read-api cloud-run-investigator; do
  docker run --rm --pull=never -i --network none --cap-drop ALL --platform linux/amd64 --entrypoint node "signaldeck-rc-local/$name:$rev" - "$name" <<'JS'
const {spawn}=require('child_process'),assert=require('assert/strict');
const name=process.argv[2],dashboard=name==='dashboard',job=name==='cloud-run-investigator';
assert.notEqual(process.getuid(),0);
const env={...process.env,HOSTNAME:"127.0.0.1",PGHOST:"127.0.0.1",PGDATABASE:"fixture",PGUSER:"fixture",PGPASSWORD:"fixture",SIGNALDECK_WORKSPACE_ID:"fixture",SIGNALDECK_GCP_PROJECT_ID:"fixture-project",SIGNALDECK_GKE_CLUSTER:"fixture"};
if(!dashboard) Object.assign(env,{SIGNALDECK_READ_KEY:"read-fixture",SIGNALDECK_INGESTION_KEY:"write-fixture"});
const c=spawn(process.execPath,job?["job.js","--analyze-incident","fixture"]:["server.js"],{env,stdio:["ignore","ignore","pipe"]});
let log=''; c.stderr.on('data',b=>log+=b);
(async()=>{if(job){await new Promise(r=>c.once('exit',r));assert.equal(c.exitCode,1);assert.match(log,/ai_analysis_disabled/);return;}
let res;
for(let i=0;i<100;i++){if(c.exitCode!==null)throw Error("server exited");try{res=await fetch("http://127.0.0.1:8080"+(dashboard?"/correlation/vm-failover":"/healthz"));break}catch{await new Promise(r=>setTimeout(r,120))}}
assert.equal(res?.status,200);
const [path,method]=dashboard?['/api/telemetry','GET']:name==='cloud-run-ingest'?['/v1/traces','POST']:['/v1/telemetry','GET'];
assert.equal((await fetch('http://127.0.0.1:8080'+path,{method})).status,401);
})().then(()=>console.log(name,"pass")).catch(e=>{console.error(name,e.name,e.message.slice(0,130));process.exitCode=1}).finally(()=>c.kill())
JS
done
for name in checkout inventory; do
  docker run --rm --pull=never -i --network none --cap-drop ALL --platform linux/amd64 --entrypoint python "signaldeck-rc-local/$name:$rev" - <<'PY'
import os, subprocess, time, urllib.request
import grpc
assert os.getuid() != 0
proc = subprocess.Popen(["opentelemetry-instrument", "gunicorn", "--bind", "127.0.0.1:8080",
                         "--workers", "2", "--threads", "4", "app:app"],
                        env={**os.environ, "OTEL_TRACES_EXPORTER": "none", "OTEL_METRICS_EXPORTER": "none",
                             "OTEL_LOGS_EXPORTER": "none"})
try:
    for _ in range(150):
        assert proc.poll() is None, "Lab runtime exited before health check"
        try:
            with urllib.request.urlopen("http://127.0.0.1:8080/healthz", timeout=1) as response:
                assert response.status == 200
                time.sleep(1)  # Let the second worker finish booting before TERM.
                break
        except OSError:
            time.sleep(.1)
    else:
        raise RuntimeError("Lab health timeout")
finally:
    if proc.poll() is None:
        proc.terminate()
    # Gunicorn allows workers 30 seconds for graceful shutdown, including late startup.
    assert proc.wait(timeout=40) == 0
print(os.environ["SERVICE"], "pass")
PY
done
