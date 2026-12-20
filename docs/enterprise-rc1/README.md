# SignalDeck Enterprise Release Candidate — Engineering Completion Report

**December 20, 2026 · Central time · RC1 · Customer acceptance on hold**

[Current security checkpoint](security-checkpoint.md) supersedes the historical build and rollout state below. PR #44 merged, the Lab collector was upgraded and the shared database catalog was checked read-only. The [current image inventory](security-inventory.json) lists the four published core digests and two updated local Lab builds. [Four Cloud Run revisions are staged at 0%](staging.md). The tagged reader passed scoped live checks. Normal traffic remains on the original revisions. Signed provenance and further acceptance are pending.

## December 17–18 pre-merge review

The integrated code is ready for architecture and security review in [draft PR #44](https://github.com/KalpeshDalvi/signaldeck/pull/44). The release has no deployment or client authorization. Engineering completion remains open pending the acceptance work below. No existing PR was merged or closed. No GCP resource, shared database, schedule, IAM, WIF or monitored workload changed during this review.

| Review artifact | Use |
|---|---|
| [Issue #7 status ledger](https://github.com/KalpeshDalvi/signaldeck/issues/7#issuecomment-7820854169) | Final head and CI status, feature-by-feature deployment and acceptance |
| [Architecture and security](security-review.md) | Logical and deployment diagrams, trust boundaries, service accounts, database grants, telemetry handling and PCI review decisions |
| [Operations and rollback](operations.md) | Rebuild, preflight, release controls, monitoring, recovery and live acceptance cards |
| [Immutable inventory](release-inventory.json) | Six local manifest digests and tar hashes, 14 ordered migration checksums, five active service revisions and three job baselines |
| [Read-only preflight](preflight.sql) | Schema, indexes, constraints, expected grant checks and routine access. Run only with authorized metadata access |

## Source reconciliation

Reviewed 47 remote heads including historical branches, the 13 open PRs preceding this candidate, issue #7 and product validation. [Main at review](https://github.com/KalpeshDalvi/signaldeck/commit/727f93e1a0ef6e9952c2b7af90c085de6ddc7bea) ended at #33 with [passing CI](https://github.com/KalpeshDalvi/signaldeck/actions/runs/46913117273). The original local lifecycle workspace had uncommitted edits. The release branch was built separately from reviewed GitHub sources, leaving those edits intact.

The #43 tip `42e4058` contains the dashboard stack through #38 and #41–43. [48942eb](https://github.com/KalpeshDalvi/signaldeck/commit/48942eb682b23dace8eab7208aa322c8b78160c2) integrates only the #38 to #40 network delta, resolving the browser suite and handoff overlap. [bc76903](https://github.com/KalpeshDalvi/signaldeck/commit/bc7690358ca7783d53ad3eb43d49be9a172dc7bb) adds hardening, performance and regression coverage. `7228ebb`, `6c42fc8` and `9767d3c` update runtime images and recovery verification. App image input is pinned to `9767d3c`. Later work changes tests, operational tooling and the separately pinned collector. The six application entrypoints, library code, dependency locks and Dockerfiles are unchanged. Deployment templates and build context files differ. Compare runtime paths before promotion. The five [combined product checks](https://github.com/KalpeshDalvi/signaldeck/actions/runs/50157312521) passed at bc76903. The [second run](https://github.com/KalpeshDalvi/signaldeck/actions/runs/50160627390) also passed all five checks at f35029a. A [later Chromium check](https://github.com/KalpeshDalvi/signaldeck/actions/runs/50236383728) timed out waiting for the full load event on first Kubernetes navigation. The drill now measures DOM readiness and visible inventory separately and asserts HTTP success. Check the final head and all branch protection requirements on #44. Historical Vercel failures are separate from GCP product validation.

Classification applies to the **feature** at the review date. Historical checks cannot certify a new digest. Classes are 1 verified in the stated scope, 2 integrated here awaiting merge, 3 awaiting deployment or new runtime evidence, 4 blocked by authorization or topology, 5 superseded. Do not merge stacked PRs independently.

| PR | Class | Decision and remaining evidence |
|---|---|---|
| #6 | 5 | Keep existing direct WIF. No replacement needed |
| #9 | 5 | Conflicting duplicate of #10 on main. Keep migration 004 and limited investigator access. Check effective grants before promotion |
| #24 | 5 | Older status documentation superseded by the release record |
| #34 | 3 | Equivalent implementation at 95bab60, with separate browser coverage. Migration 013 and probe rollout reported. Historical audit matched. Require a fresh automatic enrichment and recovery |
| #35 | 3 | Included through #36. Prior log/span join verified, fresh firewall ingestion depends on #39 |
| #36 | 1 | Interactive, incident-window application flow previously deployed and checked. Revalidate candidate |
| #37 | 2 | Both commits patch-equivalent in #39. Concurrent and repeated delivery covered locally |
| #38 | 1 | Common base c8c2631. Selection by trace ID verified previously |
| #39 | 4 | Real deny replayed locally. Dedicated private runtime, login and producer authorization missing |
| #40 | 4 | Three-project replay verified. Requires an approved existing Shared VPC host and service projects |
| #41 | 5 | Standalone navigation replaced by #42. Lab fallback retained |
| #42 | 1 | Previously verified production inventory using b67d00c and 2ff9926. Confirm current freshness on the candidate |
| #43 | 3 | Temporary VM drill and browser review verified separately. Local CLI and browser import only. No automated production VM feed or saved production incident |

[PR list](https://github.com/KalpeshDalvi/signaldeck/pulls) · [Prior issue evidence](https://github.com/KalpeshDalvi/signaldeck/issues/7). Pilot owner acceptance of RC1 is outstanding for all retained capabilities.

## Release changes and validation

- **Evidence and UI.** Integrated exact log, trace and dependency joins, click-through flow, stable trace selection, scoped Lab inventory, network attribution and VM report review. The archive reader checks for a 201st record and exposes truncation at 200 in the UI and postmortem. Older readers cannot prove full coverage. Unknown initiators and missing sources remain explicit.
- **Security.** Dashboard raw reads require a separate bearer credential, fail closed when missing or shared with ingestion, and validate workspace on returned records. Reject mixed-workspace submissions and malformed dedicated receiver modes. Reduce diagnostic disclosure. Lock dependencies and pin runtime bases. Run as non-root without unused Node package managers or Lab pip.
- **Reliability.** Bound collector batches at 500 records, preserve the receiver's independent byte limit and retain scoped replay deduplication. Cloud Run capture batches 100 failure records per SQL call in one transaction. Empty windows skip the connection and report database health as unchecked. Check DB health independently.
- **Local automated evidence.** Node 22.24, PostgreSQL 16.16 and Python 3.12.16. 49 JavaScript, 21 TypeScript/script, five database, two Chromium and two Python tests passed. Syntax checks, typecheck and production build passed. No live credentials or payment data required for tests. The CI workflow separates Node, PostgreSQL integration, release migrations, browser and Lab validation.
- **Incident drill.** Real disposable PostgreSQL and Chromium covered linked incidents, saved evidence, acknowledgment, ownership, status, notes, resolution, replay, recovery validation, postmortem, late audit correlation, network diagrams and local VM report review. The separate OTLP-to-reader test requires claim-specific facts for dependency RCA. The migration suite tested fresh setup, rollback of uncommitted 013, failure on row 101 with atomic rollback, replay, tenant-scoped retention and evidence preservation. A separate offline logical restore verified schema, grants and source identity. This does not exercise a live Cloud SQL failover.
- **Security checks.** Four npm lockfiles audited clean after dependency updates. Lab dependency audit and hash-locked installation passed. Initial dashboard image had two critical and 61 high findings, three Node runtimes each had one critical and 34 high, and each Lab runtime had 60 high. Trivy 0.77.0 found zero known vulnerabilities or secrets in the six final local images. The scanner warned that Alpine 3.25 lacked an EOL mapping. Independently confirm support dates, rescan at promotion and review layers, build toolchains and collector separately. The Lab SDK logging handler emits a deprecation warning. All six offline image startup checks passed, including anonymous API rejection, AI disabled behavior and Lab health. Local scans are not signatures or certification.

### Collector release correction

Both manifest defaults previously pointed to an obsolete external endpoint. A generic template also sent compressed protobuf to a JSON receiver. Both now require a target-specific endpoint and key, export uncompressed JSON and cap records at 500. The incompatible legacy deploy script stops before making changes. Review historical destination and credential exposure and rotate any affected key under change control. No live exposure is established by a source default.

The published amd64 image for the observed 0.132.0 tag returned 7 critical and 84 high scanner findings. On December 18 the ready Lab pod reported the same registry digest and zero restarts. Its mounted ConfigMap targeted SignalDeck ingest on Cloud Run and its credential came from a Secret. The obsolete source default was absent from the live exporter. Scanner matches alone cannot establish exploitability. The pinned [0.167.0 release](https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v0.167.0) returned zero findings in the same scan. Both configurations validated. An offline collector sent 501 synthetic spans to a loopback HTTP receiver in bounded JSON batches. After a forced HTTP 503 all 501 were accounted for exactly once at successful receipt. The Kubernetes API receiver was excluded from this loopback drill. The upstream upgrade and endpoint Secret change still require authorized staging and a check of actual Kubernetes attributes, watch permissions and resource consumption. [Collector procedure](../live-gke-integration.md)

## Measurements and cost exposure

| Measurement | Result | Interpretation |
|---|---|---|
| 100 duplicate Cloud Run failures, one warm-up plus 20 timed replays per implementation on local PG | 102 → 3 client calls, p50 9.290 → 3.334 ms, p95 13.480 → 4.342 ms | About 64% lower median. Same scoped function and evidence count. A second isolated run measured 4.21 / 5.16 ms. CI asserts three calls and correctness, reports timing |
| Chromium two-scenario run | 112.34 s on a loaded workstation | Test duration includes setup and polling. No browser page-load SLA inferred |
| Latest 150 regional job executions reviewed | 124 completed probe and 25 completed capture executions, zero failures in those groups. Creation to completion p50/p95 60.48/97.28 s probe, 63.88/106.29 s capture | Includes scheduling and startup, distinct from container timeout and detection delay. Check overlap and late starts |
| External IAP incident, Dec 1 Central | 22:52:18 update, 22:53:44 failure observation, 22:59:50 recovery | About 86 s from change to observation. Actual outage start unknown. Origin HTTP 200s did not prove public availability. No general MTTD or MTTR claim |
| Schedules | One probe per minute plus one capture every five minutes, 1,728 nominal starts per day, 51,840 per 30 days | Excludes retries and other costs. No recurring investigator or retention job observed in the region |

Measure actual billed CPU/memory time, SQL storage and connections, logging volume, egress, backups and build charges with the billing owner. Budget alerts alone do not stop spend. Establish a per-workspace cap and manual stop authority before onboarding. Measure browser load, refresh request counts, p95 archive reads, audit lookup, queue depth, cold starts and detection-to-visibility under approved representative traffic. No live load test, dollar budget, fleet accuracy rate or production timing guarantee is established.

## Live evidence and recommendation

Read-only checks in `signaldeck-lab-kd`, `us-central1` showed IAP on both dashboards, an anonymous redirect on production, five SignalDeck service targets, three jobs and two enabled schedules. The monitored Spacical revision `spacical-interiors-00024-boq` was outside change scope. The production and read API revision names match the inventory release. Revision names and historical reports alone do not prove source-to-image provenance.

The running Autopilot Lab showed checkout 2/2, inventory 1/1, generator 1/1 and collector 1/1. The observed collector was `otel/opentelemetry-collector-contrib:0.132.0` with a 256-record trigger, five-second flush, 20-second export timeout and 5–30 second retry intervals up to 300 seconds. Its live config lacked the candidate maximum batch size. A bounded 30-minute read returned 50 Lab HTTP 202 POSTs and five dedicated trace HTTP 200s. They confirm receiver activity only. Confirm the same fresh IDs in the authenticated browser and archive before acceptance.

Cloud SQL was PostgreSQL 16, zonal, encrypted connections required, PITR off, three recent successful backups, most recent observed backup ID `1797476400000`. Application login names were inspected, effective production permissions and complete migration history still require the database owner. Do not use this historical backup ID for an unreviewed restore.

**Decision.** Proceed with internal architecture and security review. Hold client onboarding, live cutover and any regulated traffic. Obtain separate approvals for merge, artifact publication and live changes, any necessary IAM or database updates, and controlled drills. Validate project-level writer authorization, restricted telemetry, real network topology, independent managed restore, rollback, signed artifacts, cost and service targets. Keep Vertex AI and autonomous remediation disabled. A named pilot owner must explicitly accept the evidence after those checks. PCI assessment and customer production authorization are independent decisions.
