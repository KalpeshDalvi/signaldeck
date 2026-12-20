# RC1 staging record · December 20, 2026 Central

**Normal traffic remains on the original revisions.** Four revisions were created at zero percent in us-central1 between 12:17 and 12:22 AM CST. The three core service images match the [registry digest inventory](security-inventory.json). Review [main CI](https://github.com/KalpeshDalvi/signaldeck/actions/runs/50587855425) at 1bfefd4 and the [original digest inventory](release-inventory.json) separately. No automated traffic switch is pending from this work.

| Original serving revision at 100% and rollback target | Staged revision at 0% | Verification |
|---|---|---|
| signaldeck-read-api-kube-inventory-v2 | signaldeck-read-api-rc1-1bfefd4 | Private IAM-protected tag rc1-1bfefd4 tested by direct requests |
| signaldeck-ingest-grounding-v1 | signaldeck-ingest-rc1-1bfefd4 | Inactive, no tag. Isolated request test only |
| signaldeck-dashboard-interface-v1 | signaldeck-dashboard-rc1-1bfefd4 | Inactive, no tag. Isolated smoke test only |
| signaldeck-production-kube-inventory-v1 | signaldeck-production-rc1-1bfefd4 | Inactive, no tag. Same tested dashboard image |

The original traffic targets, 13 existing tags, IAM policies and container settings were checked again after staging. Only the private reader has an additional tag. Cloud Run reports the three untagged candidates as retired with no active route. Check the exact revision name and digest. Do not use latest to select a release or rollback. [Cloud Run revision states](https://docs.cloud.google.com/run/docs/managing/revisions)

## Evidence and limits

- The private reader rejected anonymous access to /ready with 403 and identity-only access with 401. Correct credentials returned 200. Wrong-purpose keys returned 401. A disallowed workspace and a mismatched application feed scope returned 404. Both original and tagged /healthz returned Google HTML 404. Use the protected readiness route. Preserve private invocation.
- The tagged reader returned nine Kubernetes objects, a trace and an investigation with two linked source records. Separate project reads returned seven incidents, seven investigations and one endpoint. Fifteen-minute queries returned 149 Lab spans and two application spans. All project response scopes matched. These are bounded service reads. Per-user tenant isolation and root-cause correctness still require separate acceptance.
- Offline, the exact ingestion and reader images ran on loopback in an isolated network with disposable PostgreSQL 16, migrations through 013 and separate runtime roles. A synthetic 503 span plus replay produced one investigation and one evidence row. The original trace ID survived, an unapproved attribute was excluded from the archive, wrong credentials failed and a second workspace could neither list nor retrieve the case. No live failure was injected.
- Around 10:06 AM CST, Cloud Logging returned no HTTP 5xx or error-severity entries for the four services since staging began. The original dashboards returned sign-in redirects, the original private reader denied anonymous requests and original ingest reported ready with archiving enabled. This is a bounded observation. It does not measure continuous availability or authenticated browser success.
- For executions starting after the first stage and before 10:07 AM CST, all 589 endpoint probe runs and 118 capture runs completed successfully with no failed tasks. The last probe was rechecked after completion.
- The collector was ready with zero restarts. The latest 200 ingestion POSTs returned 202. A five-minute read-only SQL sample found 689 traces, 135 metrics and 45 Kubernetes events. The newest trace was five seconds old. No ordinary application logs appeared in that sample. The same catalog checks passed again.
- Jobs retained their previous images. The investigator's latest observed execution was November 27. The Spacical application and dedicated trace receiver, IAM, WIF, shared database schema and schedules were untouched. No AI or remediation was enabled.

## Promotion hold and rollback

1. Require an approved signer and verifiable build provenance bound to each digest. GitHub attestation lookup was unavailable and the Container Analysis API was disabled. A local checksum and scan cannot establish that trust. If rebuilding, rescan, generate fresh SBOMs and revalidate the new digests before replacing this record.
2. Validate the inactive candidates through an approved isolated route, including authentication, ingestion, incident capture, IAP dashboard navigation, evidence and recovery. Do not expose a new public ingestion route. Validate job entrypoints separately without duplicating production schedules.
3. Recheck active allocations, direct tags, permissions, database headroom and the [release gates](operations.md). Only then consider a monitored canary with a designated rollback operator. No live rollback was exercised. No rollback is needed for normal traffic while the original allocation remains intact.
4. On an approved canary abort, restore 100% to the affected original revision listed above after checking its digest, preserving existing tags. Confirm ready status, actual allocation, negative access tests, fresh stored signals and successful jobs over two intervals. A traffic change does not revoke direct tag access. If necessary, separately retire only the new private test tag under change control. Never delete the original revisions or run rollback SQL as part of traffic recovery.
