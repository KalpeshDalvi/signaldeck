# SignalDeck RC1 security checkpoint

December 19–20, 2026 Central. The collector security update is live in the Lab. Four core images are staged in the existing Artifact Registry. The Lab app candidates remain local. Customer onboarding and PCI assessment are separate decisions.

## Application staging update

[December 20 staging and rollback record](staging.md) supersedes the prior publication-only status. Four service revisions were staged at zero percent. Normal traffic, job definitions and the monitored app remain unchanged. Promotion is held.

## Collector change record

- [PR #44](https://github.com/KalpeshDalvi/signaldeck/pull/44) merged at [1bfefd4](https://github.com/KalpeshDalvi/signaldeck/commit/1bfefd4ef6bd4a9a24d256d4e682f33bcca05a37). Its tree matched the reviewed 3421b48 candidate. All five [main checks](https://github.com/KalpeshDalvi/signaldeck/actions/runs/50587855425) passed.
- A server-side dry run preceded the rolling update in the existing signaldeck-lab cluster. The prior ConfigMap was retained. The new immutable signaldeck-collector-config-rc1-167 references the existing receiver through the otlp-endpoint Secret entry. The original ingestion key was preserved. The target was verified against Cloud Run service metadata. Only the image, collector config reference, endpoint reference and rollout safety settings changed. The previous image is the baseline in the [December 17 inventory](release-inventory.json).
- Running revision 12 reported the pinned 0.167.0 digest, one ready replica and zero restarts. Keep the original 60-second Kubernetes object pulls on this cluster. Applying the generic Lab template with its 15-second interval would increase polling fourfold. No new VPC, IAM, shared SQL, scheduled job, Cloud Run or monitored application change.
- The collector reported deprecated receiver/exporter aliases and batch processor warnings. No export failure was observed in the bounded post-rollout log review. Revalidate replacement settings in isolation before a future upstream upgrade.

## Core image publication on December 20

The dashboard, ingest, read API and investigator images were published under new RC1 tags in the existing SignalDeck repository. Each registry digest matched the corresponding scanned manifest. All 17 earlier images and their tags were preserved. The [inventory](security-inventory.json) lists four verified references and two local-only builds. Use the digest references for any approved promotion. Publishing did not deploy these images or switch service traffic.

The endpoint probe's rollback image path in the [baseline inventory](release-inventory.json) was corrected to use the existing investigator package in the signaldeck-lab repository. The digest was correct. No job definition was changed.

## Runtime evidence

The initial cutover sample included both replicas during overlap. After the rollout the measured five-minute PostgreSQL window contained 689 traces, 150 metrics and 54 Kubernetes records. The most recent trace was three seconds old. There was no ordinary application log in that window. Kubernetes evidence also uses the logs route. The later bounded HTTP sample since rollout start contained 68 trace, 12 metric and seven log requests accepted with HTTP 202. These observations establish recent delivery, not a guarantee of uninterrupted collection or error detection.

The [catalog checks](preflight.sql) ran through an encrypted local proxy with the existing reader and a read-only session. All 12 expected relations, seven usable indexes, same-workspace evidence foreign key, seven runtime role checks and six routine checks matched expectations. No database migration ran. This checks selected grants and constraints. It cannot establish per-person authorization, complete tenant isolation or the exact contents of deployed function bodies.

Both dashboards redirected an anonymous client to sign-in. The private reader and trace receiver returned 403. One empty unauthenticated trace batch sent to the general ingest service returned 401. General ingest still has a broad invoker binding. Its active key did not match either retired fixture default in a local comparison. No historical default was used to authenticate. Historical exposure and other credentials remain outside this test. The collector role was limited to get, list and watch verbs, with cluster-wide resource permissions. A project-level check found no broad project grants, no selected administrative roles for named SignalDeck runtime accounts and no direct Data Access logging configuration. Verify inherited grants, effective audit coverage and identity policies separately.

## Artifacts and recovery

The [artifact inventory](security-inventory.json) records six verified manifest digests and checksums for locally generated CycloneDX bills of materials. The two Lab runtimes were rebuilt with krb5-libs 1.22.5-r0 to address CVE-2026-155441. All six runtimes and the pinned collector returned no reported package or secret findings in the refreshed scan. Scans have limited coverage. Offline startup checks, 501-span retry, synthetic SQL restore and Lab dependency tests passed again. The latest checked automated Cloud SQL backup succeeded. The instance is zonal with encrypted connections required and point-in-time recovery off.

**Rollback control.** Recheck cluster context, current revision, active ConfigMap and image digest. If revision 12 causes failed deliveries or missing inventory, the authorized operator can restore only the collector Deployment to revision 11 using rollout undo in signaldeck-system, confirm rollout readiness and compare exporter counts and the latest stored observation for each signal. Restore the prior ConfigMap reference as part of that revision. Leave the additive endpoint entry intact. The prior image has known security findings, so limit rollback duration and escalate immediately. No live rollback was exercised.

**Open gates.** Verify approved signing and provenance before any application promotion. Obtain separate deployment authorization. Require workload identity and ingress review, source and receiver field allowlists, evidence export controls, tenant-specific access and retention tests, managed recovery and operational acceptance. The dedicated network receiver, Shared VPC deployment and cross-project writer remain outside this change. Keep AI and autonomous actions disabled. See the [security decisions](security-review.md) and [operations runbook](operations.md).
