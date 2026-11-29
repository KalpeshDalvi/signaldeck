import Link from "next/link";
import { PageHeader } from "@/components/AppShell";

export default function Connect() {
  return <>
    <PageHeader eyebrow="ONBOARDING" title="Connect an environment" description="Choose a source and verify that its first signals reach SignalDeck." />
    <div className="visual-grid">
      <article className="panel connection-path">
        <h2>Kubernetes and OpenTelemetry</h2>
        <p>Use your workspace’s collector configuration to export application telemetry and Kubernetes evidence.</p>
        <ol>
          <li><strong>Choose the cluster and workspace</strong><span>Use the approved project, namespace, and credentials.</span></li>
          <li><strong>Connect the collector</strong><span>Follow the setup guide for the authenticated ingestion endpoint.</span></li>
          <li><strong>Check the first traces</strong><span>Open Traces or Services and confirm the application appears.</span></li>
        </ol>
        <div className="header-actions">
          <a className="button" href="https://github.com/KalpeshDalvi/signaldeck/blob/main/docs/milestone-3-deployment.md">Collector setup guide</a>
          <Link className="button primary" href="/traces">View traces</Link>
        </div>
      </article>
      <article className="panel connection-path">
        <h2>Cloud Run request logs</h2>
        <p>A workspace administrator can configure an approved Cloud Run service for read-only request monitoring.</p>
        <ul>
          <li><strong>Select the application and service</strong><span>Configured connections appear under Cloud Run requests.</span></li>
          <li><strong>Check request data</strong><span>Open a service to see response codes, latency, and revision details.</span></li>
        </ul>
        <Link className="button" href="/services">Open Services</Link>
      </article>
    </div>
  </>;
}
