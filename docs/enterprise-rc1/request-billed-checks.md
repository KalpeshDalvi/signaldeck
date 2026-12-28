# Cost control for scheduled monitoring

This is an opt-in pilot change. The default image command, both running jobs, all schedules and database procedures are unchanged. Do not pause the monitor or turn off project billing to enforce a cost target.

## Cost model

Cloud Run Jobs bill at least one minute per instance. Two schedules at one and five minutes produce 51,840 starts over 30 days without retries. At 1 vCPU and 512 MiB per task, the job compute floor is 51,840 × 60 × (0.000018 + 0.5 × 0.000002) = $59.10 at [us-central1 list prices](https://cloud.google.com/run/pricing). Request billing at the same size would cost approximately 51,840 × (seconds × 0.00002525 + 0.0000004). Average billable durations of 2, 5 and 10 seconds give $2.64, $6.57 and $13.11. Break-even is approximately 45 seconds. Include startup, shutdown, billing rounding, CPU boost and retries in measurements. These scenarios exclude credits, discounts, network, scheduler and storage. Wall-clock job status duration is not a measurement of request CPU time.

## Deployment gates

1. Preserve the one-minute endpoint cadence. Migration 011 starts new failure and recovery streaks after a gap of more than one minute slot. Keep the five-minute capture cadence and rolling fifteen-minute query. Keep the monitored application's CPU policy unchanged while it needs background trace delivery.
2. After review and approval, build the investigator context as a new signed image. Deploy two separate **private** Cloud Run services with command `node` and arguments `scheduled-check.js,probe` or `scheduled-check.js,capture`. Retain the corresponding job's runtime identity, secret references, Cloud SQL attachment, restricted role and target. Never combine credentials. No public access, fixed historical window or client-supplied target. Use request billing, zero minimum instances, one maximum instance, concurrency one, one CPU, 512 MiB and timeouts above the worker limits of 40 and 110 seconds. Verify peak memory before activation.
3. Require Cloud Run IAM invocation. Grant each approved scheduler identity only the invoker role on its specific service after explicit IAM approval. Set SIGNALDECK_SCHEDULER_CALLER to its exact service-account email, SIGNALDECK_SCHEDULER_AUDIENCE to the unique canonical HTTPS service origin without trailing slash and SIGNALDECK_SCHEDULER_JOB to the full scheduler job resource name. Configure a [Scheduler OIDC target](https://docs.cloud.google.com/scheduler/docs/http-target-auth) with this audience, POST /run, empty body and no automatic retries. Keep the existing job definitions for rollback.
4. Use an isolated workspace and separate test schedule first. Confirm that authenticated calls pass a verifiable Google token and the expected Scheduler headers through Cloud Run. Require wrong audience, caller and job failures, valid calls returning 204 only after successful completion, and alarms on missed slots, audit warnings, stale source data, failures and duplicate evidence. A per-instance replay guard cannot replace database deduplication. Validate a restart and a same-slot retry. Confirm recovery across two adjacent healthy slots and compare previous and new incident timestamps and source IDs.
5. Compare actual request-billed seconds, latency and collector health over a representative day. Require the same detection coverage and a lower projected bill before cutover. Capture original scheduler target, auth, retry policy, timeout, schedule and timezone in a restricted record. Change one existing schedule at a time after a completed run, starting with capture. Never run a parallel writer on the live workspace. Check successful persistence and recent observations across at least two intervals per schedule. Preserve original job invoker permissions through the rollback window.
6. On errors, overlap, missed slots, high latency or missing evidence, restore the previous target, OAuth settings and deadline on that schedule and verify the next two successful executions. Keep data intact. Do not disable billing, remove IAM grants or delete resources automatically.

## Reproduce the offline gate

From a clean checkout, run the following commands. The replay creates a PostgreSQL 16 cluster on tmpfs, applies the migrations there and stops the test container on exit. The handler runs the real CLI workers with their separate database roles. The test substitutes only the identity verifier, clock and external data sources. The test sources are outside the image build context.

```sh
npm ci --prefix cloud-run-investigator --omit=dev --no-audit --no-fund
npm test --prefix cloud-run-investigator
docker build -t signaldeck-checks:offline cloud-run-investigator
bash scripts/test-scheduled-checks.sh "$(docker image inspect --format '{{.Id}}' signaldeck-checks:offline)"
```

Require no rows from either preview or an unauthorized workspace. One simulated IAP failure must open an incident, a replay must leave the count unchanged, and two consecutive healthy observations must resolve it. Replaying a Cloud Run error must preserve exactly one application evidence record. Two generic failure lines are expected for the authorization denials. Local milliseconds exclude Google identity, Cloud Logging, network, Cloud SQL latency and platform startup.

## Read-only trial before any writer

Use the separate startup arguments `scheduled-check.js,probe-preview` and `scheduled-check.js,capture-preview`. Use the approved endpoint or restricted log view and a dedicated trial workspace identifier. Omit all database settings, secrets and SQL attachments. Supply an absolute UTC `SIGNALDECK_PREVIEW_UNTIL` no more than 24 hours ahead. Use separate date-limited Scheduler triggers, then pause them. Expiry returns 410 and prevents worker execution. It does not stop Scheduler requests. A preview cannot write, and a writer refuses the preview expiry variable. The preview checks execution only. It does not validate database writes or audit enrichment. An HTTP 204 means the check executed, even when the website was down.

For each trial service, compare the Cloud Run billable instance time with its expected invocation count. Check the Scheduler attempts and 204 responses independently. Missing, failed or late calls invalidate the comparison. Include cold starts and separately account for production write and audit overhead. Stop rollout if the forecast including that overhead is above the original job floor or if one-minute slot coverage is uncertain.

## Verify coverage independently of HTTP responses

For an approved trial, inspect each revision separately. Choose aligned UTC boundaries inside the active trial, at most a day apart. Allow log ingestion time and query a few minutes beyond the last slot. The example uses environment variables for approved non-secret resource names and RFC3339 timestamps.

```sh
set -o pipefail
gcloud logging read "resource.type=\"cloud_run_revision\" AND resource.labels.revision_name=\"$REVISION\" AND timestamp>=\"$START\" AND timestamp<\"$LOG_END\" AND jsonPayload.scheduledCheck:*" \
  --project="$PROJECT" --limit=5000 --format='json(jsonPayload.scheduledCheck)' |
  node scripts/check-monitor-coverage.mjs "$TASK" "$START" "$END"
```

A nonzero exit blocks acceptance. Count distinct slots, exclude database duplicates and reject warnings, missed slots, late completion and malformed data. Compare the result with Scheduler attempts and service errors. Confirm stored observations and audit evidence separately during writer verification. The report contains only counters and completion latency. Never replace a missing observation with a scheduled timestamp.
