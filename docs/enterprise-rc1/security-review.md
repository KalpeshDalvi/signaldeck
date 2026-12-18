# Architecture and security review • Enterprise pilot RC1

**Scope and decision.** This is engineering evidence for an internal pilot. There is no PCI DSS attestation, customer authorization or proven no-egress deployment. The customer's PCI owner and assessor must evaluate actual data flows, access, security impact, outsourcing and shared responsibility. A read-only service can affect security. See [PCI SSC scope guidance](https://www.pcisecuritystandards.org/faqs/1579/) and [validation guidance](https://www.pcisecuritystandards.org/faqs/1473/).

## Logical evidence flow

```mermaid
flowchart LR
  S[Service or endpoint symptom] --> O[Scoped observations]
  O --> E[Source IDs and observation times]
  E --> C{Exact dependency or mechanism evidence?}
  C -->|Yes| M[Supported finding with citations]
  C -->|No| H[Hypothesis and missing checks]
  M --> A{Independent change evidence?}
  A -->|No| U[Initiator unknown]
  A -->|Yes| T[Record change and degree of support]
  U --> R[Recovery recommendation]
  T --> R
  H --> R
  R --> V[Check subsequent signals or human validation]
  V --> D[Durable incident and draft postmortem]
```

The operator can distinguish a customer-visible IAP failure from successful origin requests. A preceding configuration update alone never identifies the actor responsible for that failure. Service graphs reflect captured spans. Absent edges, silence, omitted records and expired data cannot establish health. The VM report is an operator-provided file reviewed locally in the browser, outside the durable archive. Its structure is validated, its authenticity must be verified separately.

## Deployed topology and trust boundaries

```mermaid
flowchart TB
  subgraph Workloads["Monitored workloads"]
    K[GKE checkout and inventory] --> O[Lab collector]
    S[Spacical Cloud Run] -->|OTLP| T
    S --> L[Scoped Cloud Logging views]
  end
  subgraph GCP["SignalDeck pilot • shared GCP project • us-central1"]
    O -->|TLS and application key| I[General ingest]
    T[Private project trace receiver] -->|Procedure| DB[(Cloud SQL PostgreSQL 16)]
    I -->|Batch and archive transaction| DB
    L --> P[Endpoint audit and failure capture jobs]
    J[Cloud Scheduler] --> P
    P -->|Scoped procedures| DB
    G[Investigator job on demand] --> DB
    DB --> R[Private read API]
    R --> A[Production project dashboard]
    R --> B[Lab dashboard]
    L --> A
    B -->|Restricted lifecycle writer| DB
  end
  P -->|Public HTTPS probe| E[Registered public endpoint]
  subgraph Users["Identity and operator boundary"]
    U[Responder] --> F[IAP]
    F --> A
    F --> B
    V[Reviewed VM report] -.-> W[RC browser only]
  end
  subgraph Candidate["Approval gated network path"]
    N[Source cluster and destination project] --> C[Scoped collector]
    H[Shared VPC host firewall view] --> C
    C --> Q[Private network receiver]
  end
  Q -.->|Proposed insert-only login| DB
```

The Lab and production dashboards share an administrative project with the monitored service. The selected project filter narrows a server-configured set. It is never a tenant security boundary. The current production dashboard has project-read keys and no incident-writer database settings. Durable edits were validated on the writer-enabled path. Requiring customer operators to edit every connected project in one console needs a separately authorized write path and user-level authorization test.

## Identities and access

Names below are short service account names in the pilot project. Live account bindings and role names were inventoried. Database rights below are the **expected** grants from source and disposable tests. Recheck effective grants and inherited IAM on the target.

| Component | Runtime identity | Database role or boundary | Minimum intended authority |
|---|---|---|---|
| Lab dashboard | signaldeck-dashboard-runtime | signaldeck_incident_writer | Scoped incident fields, history, notes, links, acknowledgment. Raw reads via authenticated API |
| Project dashboard | signaldeck-prod-monitor | No direct login observed | Invoke listed reader projections and read approved log views |
| Lab OTLP | signaldeck-ingest-runtime | signaldeck_ingest | Insert telemetry, upsert investigations, append evidence |
| Read API | signaldeck-read-runtime | signaldeck_reader | Select telemetry and archive, limited incident/monitor columns. No lifecycle writes |
| Spacical trace receiver | signaldeck-spacical-receiver | signaldeck_project_trace_writer | Execute registered trace procedure only |
| Investigator | signaldeck-investigator | signaldeck_investigator | Read archive, update named finding columns, insert evidence, read scoped GKE audit view |
| Request capture | signaldeck-cloud-run-capture | signaldeck_cloud_run_capture | Read registered request view, execute capture procedure |
| Public probe | signaldeck-endpoint-probe | signaldeck_endpoint_probe | Approved URL, audit view and endpoint procedures only |
| Network producer/receiver | Pending dedicated identities | Pending insert-only role | Distinct evidence key, invoker, registered cluster UID, namespace, service and environment |
| Build, migration, retention and restore | Separate owners required | No operator credentials in app containers | Preserve direct inventory WIF. Separate operational privileges and recovery approval |

One-minute probe and five-minute capture schedules were enabled. Verify scheduler caller identities and job-only invocation rights separately. No recurring investigator or retention job was seen in the region. The deployed general ingest service has a broad invoker binding with application bearer checks. Both dashboard IAP flags were on. Direct broad invoker bindings were absent on the reader, project receiver and dashboards. This does not check all inherited permissions. Require approved private ingress or compensating controls, rotation and negative invocation tests before regulated use.

### Collector and credential follow-up

The source review identified obsolete external exporter destinations and hardcoded test credential defaults. RC1 removes these and disables the incompatible legacy deployment entry point. No historical value was used to authenticate. Treat any potentially reused value as exposed until the owner reconciles prior destinations, restricted access logs and credential history. Rotate under authorization, invalidate prior versions and inspect managed backups and repository history with security staff. Removing a literal cannot revoke it. Before a rollout, protect both endpoint and key against unauthorized changes and enforce egress restrictions. The separate collector upgrade requires a staged Kubernetes compatibility test.

## Data handling decisions

| Class | Present handling | Required before customer traffic |
|---|---|---|
| Route metadata, status, timestamps, IDs | Dedicated trace parser retains validated lineage, methods, kind, status and duration. Project reader projects fields | Confirm ID generation, prevent personal identifiers in names, test untrusted inputs |
| General OTLP and Kubernetes | General receiver can persist arbitrary bodies, names and attributes. Archive uses bounded summaries and selected fields. Diagnostics exclude parser and database text | **Block regulated traffic** until source-side and ingress allowlists reject forbidden fields. Test harmless unique canaries through raw storage, archives, exports, errors and logs |
| Account data, authentication secrets, headers, payloads and query strings | Prohibited for this pilot. Never provide card or sensitive authentication data for development or testing | Avoid collection at source. Stop the feed, isolate access and invoke the customer's incident process on exposure |
| Firewall, audit, project, VM and cluster identifiers | Limited views and exact matching. Identifiers and addresses can reveal architecture | Restrict host/service-project access, require evidence-file provenance and ban unreviewed exports |
| Notes, ownership, response history and postmortems | Operator text and local downloads can contain sensitive data | Authenticate authors, audit reads/writes/downloads, define access reviews and managed export locations |

## Control checklist

- [x] Local negative tests cover reader and writer scope, mixed-workspace writes, replay, disallowed project/cluster, malformed inputs and unauthorized archive reads. Restricted SQL roles and composite evidence links were exercised.
- [x] Scoped API keys and identity tokens are server-side. Local dashboard telemetry reads use a separate key. Do not forward keys through redirects. Use version-pinned Secret Manager references and separate service identities.
- [x] Cloud SQL reported encrypted-only connections, zonal placement and automated backups. A synthetic logical restore passed. Three recent automated backups succeeded.
- [ ] Security owner verifies SSO, MFA, workforce provisioning, revocation, role-to-workspace enforcement, inherited privileges, break-glass reviews and end-to-end audit identity. Application SQL scoping and composite foreign keys do not provide general database row-level tenant isolation.
- [ ] Data owner approves classification, allowed regions, key ownership, encryption at rest, backup and logging locations, retention, holds, controlled exports and deletion attestations. Verify effective TLS and secret rotation. Define a rotation overlap or coordinated maintenance window before switching keys.
- [ ] Operations owner defines RTO/RPO, HA, capacity ceilings, backup restore drill and schedule alarms. Point-in-time recovery was off. Set alerts on missing probes, job failures, dropped exports, stale inventory, log-view access failures and unexpected cost.
- [ ] Security team reviews dependency reports, scanner coverage, source and image provenance, signed releases, base updates, customer-controlled delivery and patch SLAs. A clean scan has limited coverage.
- [ ] Prove evidence protection including append-only runtime rights, privileged access audit, tamper detection, independent retention and deletion. The archive is separate from raw cleanup. Database owners retain administrative power.
- [ ] For customer-hosted operation, keep ingestion, database, analytics, UI, backups and audit logs inside the approved boundary. Validate DNS, network egress, build artifacts, telemetry from the platform itself, admin support and browser downloads. Disable external AI, external notification exports and autonomous actions. The public probe requires permission for its destination. Verify with denied-egress tests before any no-egress claim.

The customer should own project placement, Shared VPC access, identities, keys, disaster recovery and allowable telemetry. The SignalDeck team should supply reviewed builds, vulnerability fixes, provenance and runbooks. The parties must assign incident handling, update access and shared controls in writing before onboarding.
