# RC1 operations, validation and rollback

**Traffic promotion held.** See the [December 20 staging record](staging.md) for actual revisions, direct test access and remaining gates. This is a review procedure. No step below authorizes publication, IAM changes, shared SQL, a live revision, traffic movement, a test outage or cleanup. Check the [inventory](release-inventory.json) before each action. The account and database matrix is in the [security review](security-review.md).

## Reproduce from reviewed input

Use a clean checkout with Node 22, Python 3.12, Docker Buildx, PostgreSQL 16 and the pinned locks. The application build input is `9767d3c98369d911e85dbd09f969862be80f1158`. Later review files and tests are outside the runtime. Review any diff to that tree. The [validation workflow](../../.github/workflows/product-validation.yml) gives commands, loopback database names, prerequisites and job separation. Each test database must be a new disposable cluster with no cloud proxy. Never copy a production environment file. Use synthetic inputs.

1. Install with `npm ci` at root and under each Cloud Run service. Run `npm audit` in each project, `npx tsc --noEmit`, service syntax checks, unit suites, `npm run build`, browser and integration jobs. Install Lab requirements with `python -m pip install --require-hashes -r incident-lab/requirements.txt` in an isolated environment and audit the locked dependencies. Regenerate hashes only after explicitly reviewing changes.
2. Run `bash scripts/test-release-collector.sh` and then `bash scripts/test-release-restore.sh`. It starts a pinned offline container with temporary storage and no published port, applies the chain to synthetic data, dumps to a second database, compares ordered catalog output, checks denial boundaries and reads the joined evidence as the reader. It stops only its own container. It shares cluster roles between the two databases. Recovery of cloud identities, grants outside the database and encryption keys requires a separate exercise.
3. Build outside the checkout. The example builds local images without publishing. The operator should use approved registries and restrict access to saved images and reports.

```bash
set -euo pipefail
source_commit=9767d3c98369d911e85dbd09f969862be80f1158
rev=$(git rev-parse --short=7 "$source_commit")
out=$(mktemp -d)
mkdir "$out/src"
git archive "$source_commit" | tar -xf - -C "$out/src"
for name in checkout inventory dashboard cloud-run-ingest cloud-run-read-api cloud-run-investigator
do
  case "$name" in
    checkout|inventory) context=incident-lab ;;
    dashboard) context=. ;;
    *) context="$name" ;;
  esac
  image="signaldeck-rc-local/$name:$rev"
  docker buildx build --platform linux/amd64 --provenance=false --load \
    --metadata-file "$out/$name.metadata.json" --build-arg SERVICE="$name" \
    -t "$image" "$out/src/$context"
  docker image save "$image" -o "$out/$name.tar"
done
bash scripts/test-release-images.sh "$rev"
```

4. Use the inventory scanner digest, refresh its vulnerability database in an approved environment, then scan each tar with `trivy image --offline-scan --skip-db-update --disable-telemetry --scanners vuln,secret --input FILE.tar --format json`. Verify detected OS, package coverage, scanner age, findings and exceptions. Check source, base and dependencies separately. A local smoke build has no signed provenance. Alpine package updates and build metadata can change digests. Promote only an explicitly reviewed, scanned and signed manifest. Require SBOM, build provenance and an immutable registry reference. Revalidate a rebuilt or repackaged artifact. The later [publication record](security-inventory.json) identifies the four core digests.

## Configuration and preflight

Record revision, image digest, traffic including tags, ingress, IAP, invoker policy, caller audiences, runtime account, request limits, CPU/memory, scaling, concurrency, Cloud SQL connection, secret **version references**, nonsecret environment and scheduler settings in the restricted change record. Never log values or unfiltered service descriptions. Compare with the December 17 snapshot. If any baseline differs, re-plan rollback before proceeding.

| Target | Candidate image | Settings to preserve or verify |
|---|---|---|
| `signaldeck-read-api` | cloud-run-read-api | PG connection, workspace, private invoker, distinct read, alert, span, archive, application and Kubernetes keys. Match project cluster and namespace |
| `signaldeck-production` and `signaldeck-dashboard` | dashboard | Keep their distinct project configuration, read audiences, keys and IAP. Only Lab has the observed incident writer configuration. Leave direct raw GET disabled unless a separate `SIGNALDECK_TELEMETRY_READ_KEY` is required |
| `signaldeck-ingest` | cloud-run-ingest | Lab workspace, archive flag, restricted DB and ingestion key. Never use the dashboard memory fallback as a durable path |
| `signaldeck-spacical-traces` | cloud-run-ingest | Private invoker, explicit `SIGNALDECK_INGEST_MODE=project-traces`, registered workspace, service, environment and dedicated credential. Archive and network mode off |
| Dedicated GKE network receiver | cloud-run-ingest | Absent. Requires separate approval, authenticated caller, insert-only login, explicit workspace, scoped network key and cluster/namespace/service/environment. No general key or archive. Never reuse the public ingest credential |
| Capture, probe, investigator | cloud-run-investigator | Preserve the **three different** commands, job identities, scoped Logging views, registered targets, timeouts, retries and schedules in the inventory. `SIGNALDECK_AI_ENABLED=false`. Never replace all jobs with the default command |
| Lab checkout and inventory | checkout and inventory | Separate rollout approval, retain replicas and OTLP destination. Review exporter TLS, credential reference, queue, retries, memory limiter and 1 MiB receiver limit. Pin collector digest and verify compatibility before changing its manifest |

Do not provision an extra network. Preserve the direct GitHub Actions WIF path. No changes to the monitored Spacical app or its IAP. Use the approved metadata-only database connection for [preflight.sql](preflight.sql) with `psql -X -v ON_ERROR_STOP=1 -f docs/enterprise-rc1/preflight.sql`. Expect all listed objects, validated same-workspace key, valid indexes, no elevated runtime role, no mutable evidence, only reader raw SELECT and ingest raw INSERT among listed roles, only writer direct lifecycle mutation, no public procedure execution. Check procedure owners, search paths, grants, network login and registrations separately. Catalog presence alone cannot prove migration checksums. Reconcile reviewed SQL with the owner's ledger.

**Migration order** is in the inventory. Provision dedicated logins and minimum raw grants separately. Run 003 durable before 003 archive grants. Use database `signaldeck` for guarded grants. Run 008 concurrently outside a wrapping transaction. Test for invalid indexes afterwards. Migration 013 is reported applied in issue #7. Never replay it on that basis. Require a fresh successful backup, restore rehearsal and separate authorization for any missing shared change.

## Promotion and rollback after approvals

1. Release owner verifies final product CI, review, merge authorization, exact tree and artifact signatures. Stage in an approved isolated environment first. Record current permissions and baseline digests again. Confirm spare SQL connections, error thresholds, schedule alarms, rollout window, named operator and stop authority.
2. Use the existing authenticated service definitions. Change only the approved digest at zero traffic, without altering IAM or adding public routes. Verify private access to the candidate through an approved route. Do not bypass IAP for a smoke test. Validate reader first, then writers and projections, then dashboards. Check backward compatibility of old and new readers during transition. Gate jobs independently using the correct entrypoint in an isolated environment. Cloud Run jobs have no traffic split. Never run duplicate production schedules.
3. Run the acceptance checks below. If authorized, progress through limited traffic and full cutover with one explicitly recorded owner per component. Verify ready revisions and actual allocation, routine records over two schedule intervals, duplicate counts, queue, SQL pool, evidence freshness and negative access. Do not alter other tags, collectors or customer workloads.
4. **Abort** on unexpected data disclosure, authentication bypass, lost evidence, duplicate incidents, failed recovery, wrong scope, sustained new errors, failed jobs or stale telemetry. Restore each affected service to its rechecked original revision and split in `observed_baseline_to_recheck.revisions_at_100_percent`. Preserve pre-existing tags. Restore job image, command and configuration from its own entry and reconcile last successful window before approved replay. Restore previous workload and collector digests/configuration only if changed. Recheck tenant denials, ingestion and original investigation IDs. Keep the evidence and incident log.
5. Prefer compatible application rollback with additive schema retained. For data loss, stop competing writes under incident authority, preserve timestamps, archive and audit records, and restore a verified backup to an **isolated new target**. Validate catalog, grants, workspace joins, source counts, notes and lifecycle, compare deltas, reconcile missed data and obtain approval before connection cutover. Keep original protected. No automatic rollback SQL, drop, in-place restore or assumed point-in-time recovery. Record measured RPO and RTO.

## Controlled acceptance card

Use generated, non-sensitive IDs and Central display time with UTC source timestamps. Record build digest, workspace, operator, source IDs, first symptom, capture, visibility, acknowledgment, successful recovery check and closure. Store sanitized results in the restricted change record and update issue #7 with status only.

| Scenario | Evidence required for a pass |
|---|---|
| Identity and resilience | Anonymous and wrong-project requests denied. Valid responder sees only authorized records. Simulated reader, log-view and DB failures remain visible as missing or partial evidence. No error response leaks payloads. Recovered collectors replay safely |
| Lab dependency | After explicit drill approval, one isolated checkout request with dependency failure, unchanged replicas. Observe original spans, application log, error mapping, incident/alert/archive links, and supported dependency finding. Assign, acknowledge, add a note, replay, recover, resolve, restart and verify same IDs and postmortem. No claims about initiating deployment without independent change evidence |
| External edge and Cloud Run | Use a dedicated approved fixture. Verify external failure despite successful origin, incident visibility across all views, exact scoped change enrichment, late replay, successful recovery and missing-change fallback. Never toggle production IAP to generate evidence |
| GKE and Shared VPC | Verify fresh inventory and stale-source indication. Match source project, cluster UID, time, destination, tuple, host network and firewall disposition. Exercise negative case for unrelated host and missing policy. No inferred masquerade decision from a timeout. Needs an authorized existing topology |
| VM failover | Review signed local report with East unavailable, exact client-path deny and subsequent Central upstream success. Distinguish missing NGINX logs from proof of packet loss. Verify refusal to attribute a different flow. No automatic production persistence |
| Recovery and operations | Exercise rollback and isolated managed restore with independently provisioned identities. Check retention holds, budget, error rate, SQL saturation and deduplication. Require owner-signed thresholds for detection and recovery before the pilot |

During operation, compare expected probe and capture windows with the latest successful **observation**, missed or overlapping executions, timeout rates, collector drops, archive omissions, API denial rates and wrong-scope attempts. Investigate stale observations separately from inactive traffic. On suspected leakage, contain the source under approved incident authority, restrict affected stores and exports, preserve access evidence, notify the authorized response team, rotate affected credentials and verify containment before resuming. No remediation is automatic.

Retention owner must approve workspace, cutoff, batch count, audit path and hold exclusions before using the scoped raw cleanup function. Validate a bounded sample, row counts, other workspaces and preserved independent investigations after each run. Raw deletion does not purge archives, operational logs, exports or backups. Their owners must define separate expiry, access, legal hold and deletion-verification procedures.
