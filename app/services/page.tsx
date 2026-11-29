import Link from "next/link";
import { PageHeader } from "@/components/AppShell";
import { CountMix } from "@/components/TelemetryVisuals";
import { formatDuration, formatRate, summarizeServices } from "@/lib/analytics";
import { cloudRunMonitorHref, cloudRunMonitorTargets, groupCloudRunTargets } from "@/lib/cloud-run-monitor";
import { readTelemetry } from "@/lib/telemetry";
import "./cloud-run-monitor/monitor.css";

export const dynamic = "force-dynamic";

type Record = Awaited<ReturnType<typeof readTelemetry>>[number];

function latestKubernetesServices(records: Record[]) {
  const seen = new Map<string, Record>();
  for (const record of [...records].sort((a, b) => new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime())) {
    if (record.attributes["k8s.kind"] !== "Service") continue;
    const name = String(record.attributes["k8s.service.name"] ?? record.attributes["k8s.object.name"] ?? record.service_name);
    const key = `${record.environment}:${name}`;
    if (!seen.has(key)) seen.set(key, record);
  }
  return seen;
}

export default async function Services() {
  const cloudRunApps = groupCloudRunTargets(cloudRunMonitorTargets());
  const [traceRecords, kubeRecords] = await Promise.all([
    readTelemetry(500, "trace"),
    readTelemetry(500, "k8s_event"),
  ]);
  const services = summarizeServices(traceRecords);
  const kubeServices = latestKubernetesServices(kubeRecords);
  const clusterNames = [...new Set([...kubeServices.values()].map((record) => String(record.attributes["k8s.cluster.name"] ?? "unknown")))];

  return <>
    <PageHeader eyebrow="MONITORING" title="Services" description="Choose a connected Cloud Run service or explore an application with traces.">
      <span className="pill info">{services.length} with traces{clusterNames.length ? ` · ${clusterNames.join(", ")}` : ""}</span>
    </PageHeader>
    {cloudRunApps.size > 0 && <article className="panel" style={{ marginBottom: 16 }}>
      <div className="panel-title"><div><h2>Cloud Run requests</h2><p>Choose a service to read its request logs.</p></div></div>
      {Array.from(cloudRunApps, ([app, targets]) => <section key={app} className="cloud-run-catalog-app">
        <h3>{app}</h3>
        <div className="cloud-run-catalog-links">
          {targets.map(target => <Link className="button" href={cloudRunMonitorHref(target.id)} key={target.id}>
            <span>{target.service}</span>
            <small>{target.project} · {target.region}</small>
          </Link>)}
        </div>
      </section>)}
    </article>}
    {services.length > 0 && <div className="visual-spacing">
      <CountMix title="Service health" description="Services with traces in this workspace" entries={[
        { label: "Healthy", count: services.filter(service => service.status === "Healthy").length, tone: "healthy" },
        { label: "Degraded", count: services.filter(service => service.status === "Degraded").length, tone: "warning" },
        { label: "Critical", count: services.filter(service => service.status === "Critical").length, tone: "danger" },
      ]} />
    </div>}
    <article className="panel premium-panel">
      {services.length ? <div className="table">
        <div className="row service-catalog-row heading"><span>Service</span><span>Status</span><span>Kubernetes</span><span>Namespace</span><span>Requests</span><span>Error rate</span><span>P95</span></div>
        {services.map((service) => {
          const kube = kubeServices.get(`${service.environment}:${service.name}`);
          const namespace = kube ? String(kube.attributes["k8s.namespace.name"] ?? "—") : "—";
          const cluster = kube ? String(kube.attributes["k8s.cluster.name"] ?? "—") : "Not linked";
          const serviceType = kube ? String(kube.attributes["k8s.service.type"] ?? "Service") : "Trace only";
          return <Link className="row row-link service-catalog-row" href={`/services/${encodeURIComponent(service.name)}?environment=${encodeURIComponent(service.environment)}`} key={`${service.environment}-${service.name}`}>
            <strong>{service.name}</strong>
            <span className={`pill ${service.status.toLowerCase()}`}>{service.status}</span>
            <span><b>{serviceType}</b><small>{cluster}</small></span>
            <span>{namespace}</span>
            <span>{formatRate(service.requestRate)}/min</span>
            <span>{service.errorRate.toFixed(1)}%</span>
            <span>{formatDuration(service.p95)}</span>
          </Link>;
        })}
      </div> : <div className="empty-state"><h2>No services with application traces</h2><p>Services appear here when this workspace receives their OpenTelemetry traces.</p></div>}
    </article>
  </>;
}
