# SignalDeck architecture and release gates

For the December 17, 2026 release decision, use the [RC1 engineering report](enterprise-rc1/README.md) and the [current rollback inventory](enterprise-rc1/release-inventory.json). Older rollout records below are historical.

## End goal

An SRE investigation platform that detects symptoms, retrieves supporting application and infrastructure evidence, explains the actual failure mechanism, identifies the initiating change when a record exists, and recommends an immediate recovery, permanent correction, and evidence-backed validation. It must distinguish **observed facts**, **working hypotheses**, **corroborated mechanisms**, and **unknown upstream intent**. A model must never automatically modify infrastructure or declare a root cause verified without independent evidence.

## Service diagram

```mermaid
flowchart LR
    subgraph Lab["GKE lab · signaldeck-lab"]
      A["checkout / inventory"] --> B["OTel collector"]
      C["traffic-generator"] --> A
    end
    B --> I["Cloud Run: signaldeck-ingest"]
    I --> T[("Cloud SQL: telemetry_events (short retention)")]
    I --> E[("Cloud SQL: investigations + investigation_evidence (durable)")]
    L["GKE Cloud Audit Logs"] --> J["Cloud Run Job: signaldeck-investigator"]
    E --> J
    J --> E
    V["Optional Vertex AI (disabled by default)"] -.-> J
    R["Cloud Run: signaldeck-read-api (workspace scoped)"] --> T
    R --> E
    D["Cloud Run: signaldeck-dashboard"] --> R
    D --> L
    U["SRE browser / IAP"] --> D
```

**Project safety:** The `signaldeck-lab-kd` Google Cloud project also hosts user-facing Spacical infrastructure. Never turn off the project, unrelated Cloud Run services, or Cloud SQL unless service dependencies are verified.

## Functional acceptance

See the [live pilot checkpoints](CODEX_HANDOFF.md) for completed release verification. The table lists release gates and follow-up coverage.

| Feature | Source code | Release gates and follow-up coverage |
|---|---|---|
| Real distributed tracing | Existing application + collector | Fresh lab traces, parent-child spans, sampling coverage |
| Kubernetes state | Existing collector and dashboard | Watch-mode Deployment snapshots and Event coverage |
| Error-based Alerts UI | Existing dashboard | Configurable rule policy; delivery channel not selected |
| Live service correlation | Existing heuristic engine | Error injection, false-positive tests, timeline proof |
| Historical GKE audit investigation | Existing dashboard | Audit read role, evidence retention |
| Durable failure evidence archive | Milestone 3 schema + ingest | Apply migration 003; DB roles; opt-in flag; fresh failure |
| Saved investigation UI | Read API + dashboard | Read API schema/permissions + workspace isolation in Cloud Run |
| Initiating GKE scale audit enrichment | New separate investigator job | Least-privilege identity, Cloud Logging permissions, Cloud SQL network, periodic job configuration |
| Evidence-grounded remediation | New deterministic rules | Multi-event integration and blinded SRE review |
| Optional Vertex AI analysis | New analyst module | Model/region choice, Vertex IAM, PII policy, quota and budget; disabled by default |
| Pilot incident alerts | IAP-protected Alerts inbox sourced from the saved archive | Verify one alert per investigation, durable shared acknowledgement, and evidence links |
| Draft postmortems | Download from a saved investigation | Verify original source IDs, confidence boundaries, and workspace scope |
| Production SaaS tenancy & billing | Not complete | Independent tenant identities, RLS/authorization, PII/retention, billing and security reviews |

Passing CI only establishes that syntax, build and tests succeed in disposable environments. It does **not** establish all runtime services are deployed or the complete product is production-ready.

## Repository validation

`.github/workflows/product-validation.yml` runs:
1. Node syntax checks for read API, ingestion service, and investigator;
2. archive fixture tests and evidence grounding tests;
3. TypeScript checks and the Next.js build;
4. disposable PostgreSQL 16 migrations (001 and 003 twice), replay deduplication and cross-tenant evidence FK check;
5. read API authentication and archived evidence retrieval.
6. A Chromium drill on the production standalone build exercises OTLP failure, archive evidence, incident ownership, linking, mitigation, recovery and resolution. It replays the failed telemetry after restart and checks saved records after fixture retention cleanup. The drill uses loopback services and a dedicated disposable PostgreSQL database.

## Deployment prerequisites (explicit human/authorized Work handoff)

- Review database backup and apply migrations with an authorized Cloud SQL role.
- Verify writer/read-only DB role separation and actual PostgreSQL privileges.
- Deploy read API, ingestion service and dashboard with existing Cloud Run auth and secret mappings.
- Set archive flag **only after** schema/privilege checks. Keep `SIGNALDECK_ARCHIVE_ENABLED=false` by default.
- Create a separate investigator service account with **Cloud Logging read-only** and narrowly scoped Cloud SQL writes, then deploy/run the Cloud Run Job.
- The first provider smoke test uses the bundled synthetic incident. Run `npm --prefix cloud-run-investigator run trial:ai` with Application Default Credentials and explicit `SIGNALDECK_GCP_PROJECT_ID` and `SIGNALDECK_VERTEX_MODEL`. Set `SIGNALDECK_VERTEX_REGION` to a supported endpoint (the trial defaults to `us`). This command makes one model request and has no archive database connection.
- Enable `SIGNALDECK_AI_ENABLED=true` and a validated model only after reviewing sensitive data policy and a Vertex AI spending limit. The application limits to 2 model analyses per job execution, but a recurring schedule requires an external budget safeguard.
- Confirm a controlled new failure remains reconstructable after the raw telemetry record expires.
- Do not deploy with a broad public allow-unauthenticated permission or use the GKE collector's ingestion key for privileged evidence analysis.

## Structured application evidence

An instrumented application can record response handling as an OTLP error log on the incoming server span. Send the original trace and span IDs with `signaldeck.event.name=dependency_error_mapped_to_http_response`, integer `signaldeck.dependency.status_code`, and integer `http.response.status_code`. The archive keeps the two validated HTTP codes. The investigator matches the log to a server span and a single direct dependency span in the same archived investigation. The timestamps and HTTP codes must agree.

The model selects typed observations and cites a source for each one. SignalDeck renders and saves those observations from the cited facts, with the original archive IDs. The response mapping cites the log and both spans. The cause of the dependency response remains unknown until independently established. Recovery and prevention suggestions are labeled as proposals.

For a controlled Cloud Run execution, use `job.js --analyze-incident <uuid>` with AI explicitly enabled for that execution. The job reads one eligible application investigation in the configured workspace and saves its validated analysis.

## Pilot incident alerts and postmortems

The Alerts page presents the latest 30 saved investigations as in-app notifications. The investigation ID is the alert identity. Ingest creates investigations and evidence in the same transaction, so a replay keeps the existing alert and its acknowledgement. The live error sample is still shown separately on the page.

An acknowledgement is shared by responders in the pilot workspace. Apply `006_investigation_acknowledgements.sql` after migrations 003 and 005. The existing dashboard incident-writer role can read and insert receipts, with no update or delete permission on them. The workspace and investigation foreign key must match, and the server action takes its workspace from configuration. The dashboard continues to display archived evidence links if the receipt store is unavailable.

The saved investigation page downloads a Markdown draft with the original evidence IDs, Central Time timestamps, and the archived confidence and follow-up fields. Exports are fetched through the workspace-scoped read API. They omit raw evidence payloads and label the document as a draft. This pilot channel is in-app. Any external delivery worker needs a separately configured receiver and delivery state.

## GKE egress correlation

The Correlation page evaluates an application dependency span, paired destination-side firewall decisions, and an incident-time GKE policy observation. The application span must match the instrumented TCP attempt by trace ID, span ID, and destination. The failed attempt uses the Pod IP and the successful control uses the node IP. The dashboard cites stored IDs and original source references. The verified IP masquerading mechanism requires the successful comparison and the matching GKE policy. Without a node-source control, a matched dependency span, instrumented Pod flow and destination firewall denial can establish the observed block. The effective GKE policy and recovery remain unverified.

- The firewall mismatch requires exact TCP tuples, the same Pod, node and destination, and a matched allow rule whose IPv4 source ranges exclude the failed Pod IP. The application control is shown separately and requires a matched HTTP 2xx for the same route and method.
- Mechanism corroboration also requires a fresh pre-failure policy snapshot for the same cluster. Autopilot uses a matching `NoSNAT` destination. Standard uses the actual default SNAT setting and the presence of an IP masquerade agent. The initiating change remains unverified pending separate audit evidence. [GKE IP masquerading behavior](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/ip-masquerade-agent)
- The private ingest service accepts normalized observations at `POST /v1/network-evidence` only when `SIGNALDECK_NETWORK_EVIDENCE_KEY` is configured and differs from its general OTLP key. The endpoint uses the existing Cloud Run authentication boundary and stamps the record origin after authorization. The ordinary OTLP endpoint removes that stamp. Scope the dedicated credential to a controlled evidence producer. Network observations in Correlation follow raw telemetry retention.

### Read-only collection

`node scripts/collect-gke-egress.mjs snapshot PROJECT REGION CLUSTER` reads the cluster ID and policy list before a test window. It outputs the capture time and the selected policy fields without credentials. Use the reported cluster ID in the instrumented probe records.

`node scripts/collect-gke-egress.mjs collect ATTEMPTS_JSON [SNAPSHOT_JSON]` reads destination VPC Firewall Rules Logging within a bounded connection window and emits a normalized OTLP body. It performs read-only requests and never submits evidence. Keep the input and output in a restricted local directory. The input is an object with:

| Field | Contents |
|---|---|
| `receiver` | Destination firewall VM's `project`, `instance` and `zone` |
| `failed`, optional `control` | Instrumented observations with `traceId`, `spanId`, UTC `at`, `cluster`, `node`, `podUid`, `namespace`, `service`, `environment`, `podIp`, `nodeIp`, `sourcePort`, `destIp`, `destPort` and `result` (`timeout` or `connected`) |

The collection command supports destination-side GCP VPC firewall connection logs for TCP/IPv4. It requires instrumented tuples that can be matched exactly. Without a control, a unique destination ingress deny for the failed tuple produces a firewall-only finding. If a control is supplied, both tuples and their complementary verdicts must match. If source ports are translated, the required provider records are missing, or their decisions are ambiguous, the collection cannot establish that match. A policy observed after the failure cannot establish incident-time configuration. [VPC firewall record format](https://docs.cloud.google.com/vpc/docs/vpc-log-format)

### Shared VPC collection

For Shared VPC, add a `workload` object with the GKE cluster's service `project`, `location` (region or zone), and `cluster` (cluster name). Keep `receiver.project` set to the VM's service project. Run `node scripts/collect-gke-egress.mjs discover ATTEMPTS_JSON` to preview the resolved cluster, host VPC, and VM subnet. Normal collection runs the same discovery. It checks that the cluster UID matches the probe and that the destination IP belongs to a VM interface on the cluster's primary VPC. [GKE network configuration](https://docs.cloud.google.com/kubernetes-engine/docs/reference/rest/v1/projects.locations.clusters#NetworkConfig)

The reader needs access to describe the cluster and VM in their service projects and query the relevant firewall logs in the VPC host project. Enable Firewall Rules Logging with VM and VPC metadata on the applicable rule. Records must match the host log origin, VPC, subnet, destination VM, and timed TCP tuple. The RCA shows the workload, host network, and destination projects for accepted evidence. If the host log read is denied or the VPC identity cannot be verified, collection returns an error and emits no evidence. Packets without a Shared VPC workload keep the existing single-project collection path. [Firewall log location](https://docs.cloud.google.com/firewall/docs/troubleshoot/firewall-policies-logs) · [Firewall log fields](https://docs.cloud.google.com/firewall/docs/vpc-log-format)

This path covers GKE's primary network to a VM's primary IPv4 address. Validate a cross-project connection with an approved workload and a logged destination. Current checks use observed firewall decisions. Live route analysis, automatic audit-change correlation across projects, and collection through centralized log buckets need separate coverage.

### Dedicated network evidence receiver

Deploy a separate Cloud Run service from the ingest image for the approved GKE workload. Require Cloud Run authentication and grant invocation to the scoped producer identity. Keep the generic OTLP service on its existing configuration.

| Setting | Value |
| --- | --- |
| `SIGNALDECK_WORKSPACE_ID` | Existing workspace that receives the workload's application traces |
| `SIGNALDECK_NETWORK_EVIDENCE_SCOPE` | JSON object with the cluster UID, Kubernetes namespace, application service name, and environment as `cluster`, `namespace`, `service`, and `environment` |
| `SIGNALDECK_NETWORK_EVIDENCE_KEY` | Dedicated Secret Manager reference for the producer and receiver |
| Database connection | Dedicated role with schema usage and insert on `public.telemetry_events` |

Leave the generic OTLP key and project trace mode unset, and keep archive writes disabled on this receiver. The producer sends its Cloud Run identity token in `X-Serverless-Authorization` and the evidence key in `Authorization`. The application accepts writes only to `/v1/network-evidence` and rejects an entire batch if any record is outside its configured scope. Provider IDs and timestamps survive retries. The scoped receiver stores raw network evidence for Correlation under the workspace retention policy. [Cloud Run service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

Before recurring collection, verify that anonymous requests and the regular OTLP key fail, that the approved producer can reach the receiver, and that replay of the same live observation preserves a single record and its original source ID. Confirm the ordinary OTLP service still receives application traces and the workspace can correlate the exact span and firewall decision. Start with one approved isolated destination and a manually invoked collection. Record the measured firewall log delay before choosing the recurring interval and retry window. To roll back, stop the producer and remove its invocation and secret access from the dedicated receiver.

### Live lab acceptance

The read-only snapshot works against the configured Autopilot lab. Real acceptance requires an approved destination that is isolated from application workloads, an explicit logged ingress deny and an allow limited to the approved node source range. Confirm the dedicated evidence ingestion identity and workspace before the drill. Use only a dedicated test Pod and destination IP and port. Capture the effective GKE policy first, run one instrumented Pod request, and compare its exact TCP tuple with the destination firewall log. Verify that Correlation cites the failed span and the provider's original denial ID. A second, authorized control must use the same Pod and destination with the observed node source to establish the masquerading mechanism and validate recovery. If either comparison or the pre-failure policy is missing, record the limited finding. Any shared policy, firewall, role, endpoint, or deployment change requires explicit approval and a recorded rollback.

### Accuracy validation

`npm run test:egress-rca` replays labeled scenarios through the same normalization and cause-matching functions. The labels stay in the test harness. Product Validation also exercises the production dashboard, private ingest and read services, and disposable PostgreSQL in Chromium. The browser verifies that ordinary OTLP cannot confer origin and that the dashboard shows original source references, the evidence boundary and control result.

For a held-out sample, run `npm run evaluate:egress-rca -- EVIDENCE_JSON RESPONDER_LABELS_JSON`. Evidence is an array of objects with a unique `id`, the raw provider `entries`, OTLP `traces`, and the `attempts` and optional `snapshot` described above. Include eligible incidents with missing probe data by providing an `id` and omitting `attempts`. The separate labels file contains the matching `id` and a responder-confirmed `mechanism` of `autopilot_no_snat` or `other`. The scorer computes all findings before loading labels and reports aggregate counts only.

Measure precision and coverage independently on responder-labeled, held-out cases before publishing an accuracy claim. Track supported cases, partial findings and abstentions. Keep the evaluated population, mechanism, evidence available at decision time, sample size, and initiating-change accuracy in the release record. A passing synthetic suite establishes regression coverage. An approved lab trial and a separate shadow evaluation are required to establish live performance. Keep Vertex AI disabled for these checks.

## Cloud cost policy

Do not confuse `min-instances=0` with fully stopped infrastructure. Cloud SQL compute and GKE management/node/pod billing can continue. For a safe low-impact pause, `scripts/pause-signaldeck-lab-safe.ps1` stops only the lab traffic generator with `-Apply`. For a fuller pause, `lab-stop.ps1 -Apply` records all SignalDeck-only deployment replica counts then scales those deployments to zero, without resizing or deleting GKE nodes; `lab-start.ps1 -Apply` restores from the saved local state. Stopping `signaldeck-db` requires the additional explicit `-StopCloudSql` flag after confirming that no Spacical service depends on it. Consult Cloud Billing and verify Spacical service dependencies before stopping a database or cluster. No automated shutdown was applied by this branch.

## Cloud Run request monitoring pilot

An explicitly configured SignalDeck workspace can show a bounded page of native Cloud Run request logs under **Services → Cloud Run requests**. The catalog groups configured services by app. The request view lets users change the selection. A page load or refresh queries only the selected service. It displays response status, latency, revision, and Central timestamps. The Cloud Logging field mask limits the response to the fields needed for these rows. SignalDeck validates the scope again before rendering the data.

Set `SIGNALDECK_CLOUD_RUN_MONITOR_WORKSPACE` to the dedicated `SIGNALDECK_WORKSPACE_ID`. Configure `SIGNALDECK_CLOUD_RUN_MONITOR_TARGETS` as a JSON array of approved targets, each with a unique `id`, app label `app`, `project`, `region`, `service`, and optional `logView`. Each selection resolves to an ID from this workspace's list. The monitor is disabled in the default lab workspace. Existing single-target deployments can keep their `SIGNALDECK_CLOUD_RUN_MONITOR_PROJECT`, `SIGNALDECK_CLOUD_RUN_MONITOR_REGION`, and `SIGNALDECK_CLOUD_RUN_MONITOR_SERVICE` settings.

For a hosted pilot, use an authenticated access boundary and an approved service-scoped view in `logView` or the legacy `SIGNALDECK_CLOUD_RUN_MONITOR_LOG_VIEW` setting. The server uses Application Default Credentials with a read-only Cloud Logging scope. [Cloud Logging entries.list](https://docs.cloud.google.com/logging/docs/reference/v2/rest/v2/entries/list)

The request page reads up to 100 records from the past 24 hours. Its counts and latency describe the returned sample. Application dependency investigations still require OpenTelemetry spans for the app and its downstream calls.

## Project alerts

The production **Alerts** page combines configured sources in a recent-first list. The project picker searches configured applications, project IDs and services. It can select multiple projects using repeatable `project` URL parameters. Cloud Run targets in the same GCP project are grouped under one option. Targets in different GCP projects get separate options even if they share an application name. The Lab archive is a separate logical scope, including when it shares a physical project with a Cloud Run source. Existing per-service filter links resolve to the corresponding project. Selection narrows the server's configured sources. The Spacical source reads up to 100 HTTP 5xx request logs from the previous 24 hours using the existing service-specific log view. Lab contributes up to 30 saved investigations. The dashboard displays up to 50 combined rows and reports unavailable sources individually.

Configure `SIGNALDECK_ALERT_FEED_KEY` on the private Lab read API and the production dashboard as a version-pinned secret. This key must differ from the full Lab read key. The new `GET /v1/alert-feed` returns only investigation ID, capture time, service, and environment from the read API's fixed workspace. In production set `SIGNALDECK_ALERT_FEED_API_URL` to that API origin, `SIGNALDECK_ALERT_FEED_WORKSPACE` to its workspace ID, and `SIGNALDECK_ALERT_FEED_DASHBOARD_URL` to the authenticated Lab dashboard origin. Scope the new secret to these two runtimes and grant the production runtime invoker access on the private read API service. Keep incident acknowledgement and evidence access in the signed-in Lab dashboard.

Verify that the production IAP audience is authorized to see Lab alert summaries before enabling the feed. Stage the read API and production dashboard images. When configuring a tagged read API URL in a zero-traffic dashboard revision, set `SIGNALDECK_ALERT_FEED_API_AUDIENCE` to the read API’s canonical origin. Verify the previous Lab client still works, and exercise both filters with a signed-in operator. Verify the feed key cannot read full telemetry or investigation details. Roll back production dashboard traffic first if the UI checks fail. Roll back the read API separately if its existing consumers are affected. Current Spacical log view data remains available through **Services**.

## Project monitoring views

Production Overview, Incidents, Correlation, and Traces use the same configured project picker as Alerts. The sidebar retains the selected project scope across those pages. Cloud Run connections surface request counts, response failures, latency, and errors by deployed revision using the existing request-log views. These measurements come from a bounded 24-hour sample. Cloud Run request logs provide request signals, and an OpenTelemetry instrumentation connection supplies dependency spans. The production Incidents page shows linked durable response records before the raw request diagnostics. Production Logs uses the approved Cloud Logging request views and can read container log metadata from a separate approved `containerLogView` without retrieving raw payloads, and Traces shows provider-reported trace references alongside ingested Lab spans. A trace reference identifies a request correlation ID. Showing application and dependency spans requires an approved application telemetry connection. These project views refresh every 30 seconds while visible.

Lab Overview, Correlation, and Traces read the optional `GET /v1/project-spans` projection from the private Lab reader. The reader enforces its configured workspace, caps the sample at 50 trace IDs and 500 spans, and returns timing, status, service names and span lineage. It omits arbitrary attributes, messages, paths and payloads. Use a new version-pinned `SIGNALDECK_PROJECT_SPANS_KEY` on both runtimes. Scope access to that secret to the private reader and production monitor identities. Keep the existing general Lab and alert-summary credentials distinct. The scoped key authorizes only the new span projection. The existing archive feed supplies saved investigation links, and operators manage incident lifecycle in Lab.

After approval, stage the reader and dashboard revisions behind their existing access controls. The production preview can use the reader's tag URL with the existing canonical audience override. Verify the workspace allowlist, old credentials, each new project view, spans in the selected time window, and the masked failure and empty states. Then promote the reader and the production dashboard. Keep the previous revisions as rollback targets. This rollout uses existing schema, read roles, and request-log views.

### Application flow diagram

The production Correlation view builds a separate application map for each selected source. Cloud Run request logs show which service revisions actually served requests. OpenTelemetry contributes cross-service parent-child edges within the same workspace, environment and trace. Client spans whose destination is unavailable appear as an unidentified dependency. Request links open the scoped log view. Trace links open the selected evidence trace in its time window.

The map shows traffic present in the selected sample and ranks failed connections first when the number of edges exceeds its display budget. Absence of a component or connection is inconclusive. The existing RCA can still show independent firewall and policy evidence in the Lab traffic diagram.

## Production incident history and Cloud Run RCA

Production **Incidents → Incident history** and **Saved investigations** use the project selection to load workspace-scoped saved records. A saved RCA includes the persisted findings, projected evidence and original source identifiers. Lab operators open the existing response workspace for lifecycle edits. This release exposes the persisted Cloud Run lifecycle state for review.

A separate capture command in the investigator image reads failed native Cloud Run requests from an approved service-specific Cloud Logging view. It groups observations by revision and five-minute window and saves the incident, linked RCA and evidence in one transaction. Replays preserve the original evidence per request. Recognized Cloud Run diagnostics can establish why an affected request failed. The triggering change and actor require additional evidence. Complete availability coverage depends on request traffic and log delivery. The bounded read fails visibly if the request volume exceeds its cap. No AI calls are used.

The database role `signaldeck_cloud_run_capture` can execute the capture procedure against registered workspace, project, region and service combinations. Set `SIGNALDECK_WORKSPACE_ID`, `SIGNALDECK_GCP_PROJECT_ID`, `SIGNALDECK_CLOUD_RUN_REGION`, `SIGNALDECK_CLOUD_RUN_SERVICE`, and `SIGNALDECK_CLOUD_RUN_LOG_VIEW` for the capture job. Use `node capture-cloud-run.js --preview` for a read-only preflight. A bounded historical run accepts UTC `SIGNALDECK_CAPTURE_FROM` and `SIGNALDECK_CAPTURE_TO` within the previous seven days.

After explicit release approval:

1. Confirm the current dashboard and reader revisions, Cloud SQL schema and backup readiness, existing IAP membership, and authorizations for each workspace's incident history and retained evidence. Create a Cloud SQL backup before applying migration 010.
2. Register the approved capture target in the database. Stage a dedicated Cloud Run capture job with read access to the approved log view and the procedure-only Cloud SQL login. Use version-pinned secrets and a predefined per-job execution budget. Keep the Spacical application revision and configuration in place.
3. Stage reader and production dashboard revisions. Configure a dedicated version-pinned `SIGNALDECK_PROJECT_ARCHIVE_KEY` on both and set `SIGNALDECK_PROJECT_ARCHIVE_WORKSPACES` on the reader. Set `archiveWorkspace` on the approved Cloud Run monitor target. Use the existing private reader audience and leave the alert, span and general reader credentials distinct.
4. Verify denied scopes and keys. Use an existing native failure window, when available, to confirm that a replay leaves one saved record per original event and a signed-in operator can open the corresponding RCA. Confirm that incomplete evidence remains unresolved. Enable recurring capture after these checks and verify execution logs, failure alerts and cost. Promote both revisions after validating the signed-in preview and existing Lab clients.
5. Roll back by pausing the capture schedule and routing dashboard and reader traffic to their recorded prior revisions if their checks fail. Preserve captured evidence through rollback.

## Public endpoint outage detection

The endpoint probe checks an explicitly approved HTTPS URL once per scheduled run. It verifies HTTP 200 and an expected homepage marker, with a six-second request timeout and a 32 KiB response inspection cap. It categorizes DNS, TLS, HTTP, content and network observations. A Google-generated IAP 502 with the documented OAuth message records the confirmed access-layer mechanism. The initiating configuration change and actor require supporting audit evidence. Response bodies, headers and exception strings stay out of the archive. [IAP error reference](https://docs.cloud.google.com/iap/docs/faq)

A confirmed IAP error opens an incident on the first check. Two consecutive failed checks open an incident for other failure signals. Two consecutive successful checks confirm recovery. The probe stores one sample per UTC minute, detects missed probe cadence, and retains samples as daily counts. The incident and recovery transitions preserve evidence through the existing investigation archive. The production **Alerts** page shows the saved finding with an RCA link. The public endpoint panel refreshes its scoped archive feed every 15 seconds while the page is visible. The investigation shows per-incident timings. The incident history compares sampled availability with the configured SLA target and reports mean times to detect and recover across observed incidents. Probe availability measures completed samples from the configured vantage point, with Central calendar days and time display.

Register approved endpoints in migration 011's `endpoint_monitors` table with their exact URL, service, workspace, procedure-only login and optional SLA target. The job command is `node probe-endpoint.js`, with `SIGNALDECK_WORKSPACE_ID`, `SIGNALDECK_ENDPOINT_SERVICE`, `SIGNALDECK_ENDPOINT_URL`, and `SIGNALDECK_ENDPOINT_EXPECTED_TEXT`. Run `node probe-endpoint.js --preview` to check one URL without a database connection. Schedule the approved job once per minute. Configure `SIGNALDECK_PROJECT_ENDPOINTS_ENABLED=true` on the production dashboard after the scoped reader and migration are ready. Disable that setting and pause the job schedule during rollback. Preserve the incident evidence.

Production validation requires a staged rollout, signed-in alert and recovery checks, continuous probe execution and review of sample coverage. External paging and independent probe regions need their own validation. Future layer-specific RCA should correlate the public symptom with load balancer outcomes, deployment and IAM audit changes, runtime events, OpenTelemetry traces, and dependency logs when those sources are available. Require original source identity and scoped permissions for every causal link.

### Candidate Cloud Run IAP change evidence

The scheduled probe saves detection and recovery first. When enabled, the same job checks for a saved IAP OAuth failure within the last 20 minutes and performs one bounded Cloud Logging lookup. It can preserve a unique successful Cloud Run v1 ReplaceService audit entry explicitly enabling IAP in the 15 minutes before the failure on the exact registered project, region and service. The job requests only the provider ID, log name, timestamp and resource labels. The dashboard links the original source ID in the Change step. The observed IAP failure mechanism is verified by the probe. The connection between the operation and the failure remains unverified.

A temporarily missing audit entry can be retried on regular probe runs, including after recovery. Captured evidence is idempotent. An ambiguous or incomplete lookup leaves the existing findings in place. The job writes through the existing procedure-only probe login and an approved endpoint registration in migration 013. Unrelated workspaces, services, projects and regions are denied. The candidate covers Cloud Run v1 service updates matching the observed Spacical failure. Distinct API methods, recovery operations and older incident backfills require separate validation.

After explicit approval, record current job, reader and dashboard revisions and confirm Cloud SQL backup readiness. Apply migration 013 and register the exact approved endpoint in `endpoint_audit_targets`. Use a dedicated Cloud Logging view that filters the source project, Admin Activity log ID, Cloud Run revision resource type, region and service. Grant only the existing probe service account access to that view. Stage the reader and dashboard, then configure `SIGNALDECK_ENDPOINT_AUDIT_LOG_VIEW`, `SIGNALDECK_GCP_PROJECT_ID` and `SIGNALDECK_CLOUD_RUN_REGION` on the existing probe job. Keep the current schedule. Check authorized historical reads from the view and verify unrelated services are excluded before enabling the connector. [Cloud Logging view permissions](https://docs.cloud.google.com/logging/docs/logs-views)

For rollback, remove the audit-view setting or restore the previous probe configuration and image. Restore the previous reader and dashboard revisions if needed. Preserve archived evidence and leave the endpoint probe running. Runtime verification of automatic enrichment requires a new authorized incident within the capture window or an approved isolated test. The historical incident can be used for a read-only matching check.

## Dedicated Spacical OpenTelemetry connection

The proposed Spacical receiver uses the same Cloud Run ingest code in `project-traces` mode. That mode accepts authenticated, uncompressed OTLP/HTTP JSON at `/v1/traces`. Its configuration fixes the service, environment, and workspace. Migration 012 creates an insert procedure with a source registry and a procedure-only writer login. Replays preserve one row per trace and span ID within the workspace. The receiver stores IDs, lineage, duration, limited HTTP metadata, and fixed operation labels. The installation leaves existing Lab roles and receiver behavior in place.

Use a private Cloud Run receiver for Spacical. Grant its calling runtime only the receiver's invoker role and access to its versioned ingestion credential. Scope the receiver's Cloud SQL access to the existing instance and registered login. Give the private read API and production dashboard a separate `SIGNALDECK_APP_SPANS_KEY` and fix `SIGNALDECK_APP_SPANS_WORKSPACE` to `spacical-production`. Cloud Run request logs and public probes keep their existing connections. [Cloud Run service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

Spacical registers OpenTelemetry in its Next.js Node runtime when `SIGNALDECK_TRACING_ENABLED=true`. Configure `SIGNALDECK_TRACE_RECEIVER` with the canonical receiver origin and mount `SIGNALDECK_TRACE_KEY` from its approved secret. The sender batches spans, limits its buffer, and keeps customer data such as paths, query strings, header values and exception messages out of the export. Set `SIGNALDECK_TRACE_SAMPLE_RATE` to 100% for the isolated stage and verify a lower production rate before promotion. The app defaults to 10%. The contact form currently calls its provider directly from the browser. The Node trace exporter covers the app's server request path.

After explicit release approval, take a Cloud SQL backup and apply migration 012 before granting receiver credentials. Stage the reader and dashboard behind the existing access boundary, then stage the instrumented Spacical revision at zero production traffic. Send a read-only request with a trace context to the preview, verify the normal response and matching parent-child spans in the signed-in Spacical waterfall, and deny the same trace from the Lab scope. Test an idle request in Cloud Run to verify the background batch is delivered. Preserve access settings and the prior Spacical revision as the rollback target. Pause promotion if delivery or application behavior changes.

For a local test, build Spacical and the SignalDeck standalone dashboard. Run the existing MVP browser fixture against a disposable database with `TEST_SPACICAL_APP_DIR` set to that built Spacical checkout. The test correlates a real homepage request with the exact persisted trace and its rendered waterfall.

## Cloud Run application log and trace correlation

The Spacical application candidate can emit structured Cloud Logging errors from recorded failed server and dependency spans. Set `SIGNALDECK_STRUCTURED_TRACE_LOGS=true` and `SIGNALDECK_TRACE_LOG_PROJECT` on an approved preview revision with the existing trace exporter. The stdout or stderr log contains a fixed message, severity, optional HTTP 5xx, and the Google trace and span fields derived from OpenTelemetry. Its coverage follows the existing trace sampling and app instrumentation. The browser contact submission and unsampled spans remain outside this path.

Configure a separate approved Cloud Logging container view on the existing dashboard target. The view must be scoped to the app's project, region, service and Cloud Run container log names. The Logs page matches the request by same project-scoped trace and revision and the application span by exact trace and span IDs in the registered workspace and service. An ambiguous request match or missing span stays unresolved in the displayed sample. The dashboard keeps only log metadata and source IDs. [Cloud Run trace context](https://docs.cloud.google.com/run/docs/trace) [Cloud Run log correlation](https://docs.cloud.google.com/run/docs/logging#correlate-logs)

Before promotion, verify a normal response and a controlled failure on an isolated or zero-traffic revision. The same trace must appear in the Cloud Run request, application span, and structured log. Confirm that opening the matched link leads to the exact waterfall and that the same evidence stays outside the Lab and other services. Roll back by restoring earlier dashboard traffic and the prior Spacical revision or clearing the opt-in setting. This candidate reuses the existing span reader and requires no database migration.

## Production Lab Kubernetes inventory

The MVP dashboard reads recent Lab inventory through `GET /v1/project-kubernetes` on the existing private read API. Configure a dedicated `SIGNALDECK_PROJECT_KUBERNETES_KEY` on the read API and dashboard using the same pinned Secret Manager version, separate from the existing alert, raw reader, archive, and span keys. Configure `SIGNALDECK_PROJECT_KUBERNETES_CLUSTER=signaldeck-lab` and `SIGNALDECK_PROJECT_KUBERNETES_NAMESPACE=signaldeck-lab` on the Lab read API. The reader's existing workspace binding fixes the workspace. Dashboard requests use the existing Cloud Run ID-token flow.

The feed returns the latest observation for each Pod, Deployment, and Service in the last 90 seconds and caps responses at 200 objects. It omits Pod IPs, container details, and event message bodies. The dashboard refreshes every 30 seconds and links to Lab for full details. An object can remain in the sample until its last observation ages out.

After approval, stage both revisions and confirm their environment, identity, and ingress settings. Verify that the inventory key is rejected by the raw telemetry route, that the signed-in MVP Kubernetes page receives real Lab observations, and that named workloads and ready replicas agree with the Kubernetes API. Check that the newest observation advances and production checkout traces continue arriving. Roll back dashboard traffic first, then revert the reader revision if necessary.

## Release state

The IAP-protected internal pilot is live. The latest revisions, lab results, and rollback points are recorded in the [handoff](CODEX_HANDOFF.md).

## Internal client VM failover check

The check covers one registered client path through an internal load balancer and NGINX to an application upstream. Run the probe from an approved VM on the affected client network. It sends one GET to the configured private IPv4 address, uses normal TLS verification for HTTPS, and records the connection timing, source port when available, HTTP result, and a generated request ID. It keeps response bodies out of the report and does not follow redirects.

```json
{
  "pathId": "checkout-internal",
  "clientAddress": "10.1.1.20",
  "loadBalancerType": "internal-passthrough",
  "endpoint": {
    "protocol": "https",
    "host": "checkout.example.internal",
    "address": "10.2.1.10",
    "port": 443,
    "path": "/health"
  },
  "network": { "hostProject": "network-project", "name": "shared-vpc" },
  "proxies": [
    { "project": "nginx-project", "zone": "us-central1-a", "name": "nginx-central", "instanceId": "301" }
  ],
  "eastInstances": [
    { "project": "application-project", "zone": "us-east1-a", "instanceId": "701" }
  ],
  "centralUpstreams": [
    { "address": "10.3.1.10", "port": 8443 }
  ]
}
```

```bash
node scripts/check-vm-failover.mjs probe target.json > failed-probe.json
node scripts/check-vm-failover.mjs probe target.json > recovery-probe.json
node scripts/check-vm-failover.mjs collect target.json failed-probe.json recovery-probe.json > vm-failover-report.json
```

Capture the recovery probe after an approved recovery action using the same client and endpoint. Omit its file when investigating an active failure. The read-only collection queries the VPC host project for Firewall Rules Logging, the East VM projects for Compute Engine Admin Activity, and the NGINX VM projects for the `signaldeck-nginx-access` log. The structured NGINX log must include `client_request_id` from the incoming `X-Request-ID`, `status`, `upstream_addr`, and `upstream_status` and be attributed to the original VM. Use `analyze target.json evidence.json` to replay saved observations with `failed`, optional `recovery`, and arrays named `firewall`, `computeAudit`, and `nginx`. The report retains the corresponding provider record references. [NGINX upstream variables](https://nginx.org/en/docs/http/ngx_http_upstream_module.html#variables) · [Compute Engine audit logs](https://docs.cloud.google.com/compute/docs/logging/audit-logging)

For an internal passthrough Network Load Balancer, named-rule attribution requires a matching ingress denial on a registered NGINX backend with the exact client and VIP TCP tuple. Google Cloud may omit rule metadata from initial log entries. SignalDeck retains a matching provider denial as evidence and leaves the ingress rule unverified until the required details arrive. For `internal-proxy`, the probe and upstream recovery checks still apply. Establishing a firewall cause requires a separate verified proxy-to-NGINX connection because the proxy opens its own backend connection. A completed East VM stop is shown as a separate observation. A response verifies Central recovery only when the same request ID appears in the NGINX log and the final successful upstream is registered in Central. [Passthrough load balancer behavior](https://docs.cloud.google.com/load-balancing/docs/internal) · [Proxy-only subnet behavior](https://docs.cloud.google.com/load-balancing/docs/proxy-only-subnets) · [Firewall log propagation](https://docs.cloud.google.com/firewall/docs/vpc-firewall-rules-logging-overview)

From Correlation, choose **Review VM failover evidence** and open the JSON report. The browser shows the request path, original firewall, Compute and NGINX record IDs, and timestamps in Central time. The page reads the imported report locally. It does not upload, save, or independently verify the report against Cloud Logging. Scheduling, production deployment, and a trial against a real VM deployment remain pending. A successful probe establishes the configured endpoint and upstream response. A health route that skips the database leaves database recovery unverified.
