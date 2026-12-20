# SignalDeck Incident Lab

A deliberately small GKE-native application for generating real distributed traces, Kubernetes workload evidence, deployment changes, latency, HTTP failures, and dependency failures in a personal GCP project.

## Architecture

```text
traffic-generator
       |
       v
   checkout ----> inventory
       |              |
       +------ OTLP --+
              |
      SignalDeck Collector
        |          |
        |          +-- watches signaldeck-lab pods, deployments and events
        |
        v
Approved Cloud Run ingest origin
              |
              v
          SignalDeck
```

## Deployment boundary

The [release runbook](../docs/enterprise-rc1/operations.md) and [collector prerequisites](../docs/live-gke-integration.md) apply. The Lab provisioning script can create billable resources and overwrite workloads. Keep it out of the existing pilot. It is for an explicitly approved fresh disposable project only, uses mutable Lab tags and assumes an existing Cloud Run ingest service in the selected project and region. Supply the matching ingestion credential through a protected process environment. Never pass a key on the command line.

## Validate the live lab

Verify the intended cluster context, collector and workload readiness, current image IDs and approved destination without printing secrets. Open Traces, Kubernetes and Incidents in the authenticated Lab dashboard. Compare fresh source IDs, timestamps and checkout to inventory spans.

## Controlled scenarios

Obtain approval before any failure injection. Use a **single** Lab checkout request with the `x-failure-mode: dependency-error` header in an isolated, approved drill. Inventory should return HTTP 500 and checkout should return HTTP 500 and emit a structured response-handling log. The investigator can cite the log, checkout span and dependency span together. Follow with a healthy request and verify the saved investigation survives recovery. Do not use the bulk failure, scaling, restart or deletion scripts during acceptance. Cleanup needs separate authorization.
