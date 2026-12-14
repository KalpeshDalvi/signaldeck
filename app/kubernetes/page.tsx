import { PageHeader } from "@/components/AppShell";
import { CountMix, ReadinessBar } from "@/components/TelemetryVisuals";
import { ProjectLiveRefresh } from "@/components/ProjectLiveRefresh";
import { alertSources, type AlertSource } from "@/lib/project-alerts";
import { getReadApiIdentityToken } from "@/lib/read-api-auth";
import { readTelemetry } from "@/lib/telemetry";
import { formatCentralDateTime, formatCentralTime } from "@/lib/time";
import { workspaceId } from "@/lib/workspace";

export const dynamic = "force-dynamic";

type KubeRecord = Awaited<ReturnType<typeof readTelemetry>>[number];
type LabSource = Extract<AlertSource, { kind: "archive" }>;
type LabResource = { name: string; observed_at: string } & (
  | { kind: "Pod"; phase: string; ready: boolean | null; restarts: number | null }
  | { kind: "Deployment"; ready: number | null; desired: number | null }
  | { kind: "Service"; type: string }
);
type LabInventory = { workspace_id: string; cluster: string; namespace: string; limited: boolean; resources: LabResource[] };

async function readLabInventory(lab: LabSource): Promise<LabInventory | null> {
  const key = process.env.SIGNALDECK_PROJECT_KUBERNETES_KEY;
  if (!key) return null;
  try {
    const token = await getReadApiIdentityToken(lab.audience);
    if (!token) return null;
    const response = await fetch(new URL("/v1/project-kubernetes", lab.api), {
      headers: { Authorization: `Bearer ${key}`, "X-Serverless-Authorization": token },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const data = await response.json() as LabInventory;
    return data?.workspace_id === lab.workspace && typeof data.cluster === "string" &&
      typeof data.namespace === "string" && Array.isArray(data.resources) && data.resources.length <= 200 ? data : null;
  } catch {
    return null;
  }
}

async function LabKubernetes({ lab }: { lab: LabSource }) {
  const inventory = await readLabInventory(lab);
  const newest = inventory?.resources[0];
  const state = !inventory ? "Inventory feed unavailable" : newest ? "Receiving inventory" : "No recent inventory";
  return <>
    <PageHeader eyebrow="GKE EVIDENCE" title="Kubernetes" description="Cluster inventory from the SignalDeck Lab collector.">
      <span className={`pill ${newest ? "healthy" : "warning"}`}>{state}</span>
    </PageHeader>
    <article className="panel cluster-overview">
      <div className="panel-title">
        <div><h2>{inventory?.cluster ?? lab.label}</h2>
          <p>{inventory && newest ? `Latest observation ${formatCentralDateTime(newest.observed_at)} · ${inventory.namespace}` :
            inventory ? "The collector has sent no inventory for this namespace in the last 90 seconds." :
              "The production dashboard could not read the Lab inventory feed."}</p>
        </div>
        <a className="button" href={new URL("/kubernetes", lab.dashboard).href}>Open Lab Kubernetes</a>
      </div>
      <ProjectLiveRefresh />
    </article>
    {inventory && newest && <div className="split visual-spacing">
      {(["Pod", "Deployment", "Service"] as const).map(kind => {
        const resources = inventory.resources.filter(resource => resource.kind === kind);
        return <article key={kind} className="panel">
          <div className="panel-title"><h2>{kind}s observed</h2><strong>{resources.length}</strong></div>
          {resources.length ? <ul className="list">{resources.map(resource => (
            <li className="list-item" key={resource.name}>
              <strong>{resource.name}</strong>
              {resource.kind === "Pod" ? <span>{resource.phase} · {resource.ready === null ? "Readiness unknown" :
                resource.ready ? "Ready" : "Unready"}{resource.restarts !== null && ` · ${resource.restarts} restarts`}</span> :
                resource.kind === "Deployment" ? <span>{resource.ready ?? "—"}/{resource.desired ?? "—"} ready</span> :
                  <span>{resource.type}</span>}
            </li>
          ))}</ul> : <p>No recent observations.</p>}
        </article>;
      })}
      {inventory.limited && <p className="muted">Showing up to 200 objects. Open Lab Kubernetes for more detail.</p>}
    </div>}
  </>;
}

function latestBy(records: KubeRecord[], key: (record: KubeRecord) => string) {
  const seen = new Map<string, KubeRecord>();
  for (const record of [...records].sort((a, b) => new Date(b.observed_at).getTime() - new Date(a.observed_at).getTime())) {
    const id = key(record);
    if (!seen.has(id)) seen.set(id, record);
  }
  return [...seen.values()];
}

function num(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function portsLabel(value: unknown) {
  if (!Array.isArray(value)) return "—";
  return value.map((port) => {
    if (!port || typeof port !== "object") return String(port);
    const item = port as Record<string, unknown>;
    return `${String(item.port ?? "?")}/${String(item.protocol ?? "TCP")}`;
  }).join(", ") || "—";
}

type PodHealth = "Healthy" | "Degraded" | "Unhealthy" | "Pending" | "Unknown" | "Running";

function podHealth(pod: KubeRecord): PodHealth {
  const attrs = pod.attributes;
  const phase = String(attrs["k8s.pod.phase"] ?? "Unknown");
  const waitingReason = String(attrs["k8s.container.waiting.reason"] ?? attrs["k8s.pod.waiting.reason"] ?? "");
  const ready = attrs["k8s.pod.ready"];
  const reason = String(attrs["k8s.pod.reason"] ?? "");
  // Pod reason may be a historical last-termination reason (e.g. OOMKilled).
  // Only an explicitly current waiting state should override a Running phase.
  if (["CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "CreateContainerConfigError"].includes(waitingReason)) return "Unhealthy";
  if (phase === "Failed") return "Unhealthy";
  if (phase === "Pending") return "Pending";
  if (phase !== "Running") return "Unknown";
  if (ready === false || ready === "false") return "Degraded";
  if (ready === true || ready === "true") return "Healthy";
  // Without readiness evidence, don't claim the pod is healthy or unhealthy.
  return "Running";
}

export default async function Kubernetes() {
  const lab = alertSources().find(source => source.kind === "archive");
  if (lab && lab.workspace !== workspaceId()) return <LabKubernetes lab={lab} />;
  const records = await readTelemetry(500, "k8s_event");
  const pods = latestBy(records.filter((record) => record.attributes["k8s.kind"] === "Pod"), (record) => `${record.attributes["k8s.namespace.name"]}/${record.attributes["k8s.pod.name"] ?? record.attributes["k8s.object.name"]}`);
  const deployments = latestBy(records.filter((record) => record.attributes["k8s.kind"] === "Deployment"), (record) => `${record.attributes["k8s.namespace.name"]}/${record.attributes["k8s.deployment.name"]}`);
  const services = latestBy(records.filter((record) => record.attributes["k8s.kind"] === "Service"), (record) => `${record.attributes["k8s.namespace.name"]}/${record.attributes["k8s.service.name"] ?? record.attributes["k8s.object.name"]}`);
  const events = records.filter((record) => record.attributes["k8s.kind"] === "Event").slice(0, 30);
  const warningEvents = events.filter((record) => record.severity === "ERROR");
  const restartCount = pods.reduce((sum, record) => sum + num(record.attributes["k8s.pod.restart_count"]), 0);
  const unstablePods = pods.filter((record) => ["Degraded", "Unhealthy"].includes(podHealth(record)));
  const clusterName = String(records[0]?.attributes["k8s.cluster.name"] ?? "No cluster connected");
  const provider = String(records[0]?.attributes["cloud.provider"] ?? "unknown").toUpperCase();
  const environment = String(records[0]?.environment ?? "unknown");
  const namespaces = [...new Set([...pods, ...deployments, ...services].map((record) => String(record.attributes["k8s.namespace.name"] ?? "unknown")))].sort();

  const podState = new Map(pods.map((pod) => [String(pod.attributes["k8s.pod.name"] ?? pod.attributes["k8s.object.name"] ?? ""), pod]));
  const deploymentState = new Map(deployments.map((deployment) => [String(deployment.attributes["k8s.deployment.name"] ?? deployment.service_name), deployment]));

  function eventIsCurrentlyActive(event: KubeRecord) {
    if (event.severity !== "ERROR") return false;
    const kind = String(event.attributes["k8s.object.kind"] ?? "");
    const name = String(event.attributes["k8s.object.name"] ?? event.service_name ?? "");
    if (kind === "Pod") {
      const pod = podState.get(name);
      return pod ? ["Degraded", "Unhealthy"].includes(podHealth(pod)) : false;
    }
    if (kind === "Deployment") {
      const deployment = deploymentState.get(name);
      if (!deployment) return false;
      return num(deployment.attributes["k8s.deployment.ready_replicas"]) < num(deployment.attributes["k8s.deployment.replicas"]);
    }
    return false;
  }

  return <>
    <PageHeader eyebrow="GKE EVIDENCE" title="Kubernetes" description="Live cluster topology, current workload state, Services, and Kubernetes event history."><span className={`pill ${records.length ? "healthy" : "warning"}`}>{clusterName}</span></PageHeader>
    <article className="panel cluster-overview"><div className="panel-title"><div><h2>Connected cluster</h2><p>Cluster identity derived from the live OpenTelemetry resource context</p></div></div><div className="cluster-facts"><div><span>Cluster</span><strong>{clusterName}</strong></div><div><span>Provider</span><strong>{provider}</strong></div><div><span>Environment</span><strong>{environment}</strong></div><div><span>Namespaces</span><strong>{namespaces.length ? namespaces.join(", ") : "—"}</strong></div></div></article>
    <div className="metrics"><article><span>Pods observed</span><strong>{pods.length}</strong><small>{unstablePods.length ? `${unstablePods.length} currently unstable` : "no currently degraded pods detected"}</small></article><article><span>Deployments</span><strong>{deployments.length}</strong><small>current observed state</small></article><article><span>Services</span><strong>{services.length}</strong><small>live Kubernetes Service objects</small></article><article><span>Restarts</span><strong>{restartCount}</strong><small className={restartCount ? "bad" : ""}>across current pods</small></article><article><span>Event history</span><strong>{events.length}</strong><small>{warningEvents.length} warning/error records retained</small></article></div>
    {pods.length > 0 && <div className="visual-spacing">
      <CountMix title="Pod readiness" description="Latest observation for each pod" entries={[
        { label: "Healthy", count: pods.filter(pod => podHealth(pod) === "Healthy").length, tone: "healthy" },
        { label: "Running · readiness unknown", count: pods.filter(pod => podHealth(pod) === "Running").length, tone: "info" },
        { label: "Pending", count: pods.filter(pod => podHealth(pod) === "Pending").length, tone: "violet" },
        { label: "Degraded", count: pods.filter(pod => podHealth(pod) === "Degraded").length, tone: "warning" },
        { label: "Unhealthy", count: pods.filter(pod => podHealth(pod) === "Unhealthy").length, tone: "danger" },
        { label: "Unknown", count: pods.filter(pod => podHealth(pod) === "Unknown").length, tone: "neutral" },
      ]} />
    </div>}
    {records.length ? <>
      <article className="panel"><div className="panel-title"><div><h2>Current pod state</h2><p>Latest state received for each pod · historical events do not change this status</p></div><span className={`pill ${unstablePods.length ? "critical" : "healthy"}`}>{unstablePods.length ? `${unstablePods.length} unstable` : "No active failures detected"}</span></div><div className="table"><div className="row kube-row heading"><span>Pod</span><span>Namespace</span><span>Status</span><span>Restarts</span><span>Reason</span></div>{pods.map((pod) => { const name = String(pod.attributes["k8s.pod.name"] ?? pod.attributes["k8s.object.name"] ?? "unknown"); const namespace = String(pod.attributes["k8s.namespace.name"] ?? "unknown"); const phase = String(pod.attributes["k8s.pod.phase"] ?? "Unknown"); const reason = String(pod.attributes["k8s.pod.reason"] ?? "—"); const health = podHealth(pod); const healthy = health === "Healthy" || health === "Running"; const historical = num(pod.attributes["k8s.pod.restart_count"]) > 0 || ["OOMKilled", "Error"].includes(reason); return <a className="row kube-row row-link" href={`/kubernetes/pods/${encodeURIComponent(name)}?namespace=${encodeURIComponent(namespace)}`} key={`${namespace}/${name}`}><strong>{name}</strong><span>{namespace}</span><span className={healthy ? "good-text" : health === "Unknown" || health === "Pending" ? "" : "bad-text"}>{health === "Running" ? "Running (readiness unknown)" : health}</span><span>{num(pod.attributes["k8s.pod.restart_count"])}</span><span>{historical && healthy ? `${reason === "—" ? "Previous restart" : reason} (historical)` : reason}</span></a>; })}</div></article>
      <article className="panel"><div className="panel-title"><div><h2>Kubernetes Services</h2><p>Actual Service objects discovered from {clusterName}</p></div></div>{services.length ? <div className="table"><div className="row kube-service-row heading"><span>Service</span><span>Namespace</span><span>Type</span><span>Cluster IP</span><span>Ports</span></div>{services.map((service) => { const name = String(service.attributes["k8s.service.name"] ?? service.attributes["k8s.object.name"] ?? service.service_name); const namespace = String(service.attributes["k8s.namespace.name"] ?? "unknown"); return <div className="row kube-service-row" key={`${namespace}/${name}`}><strong>{name}</strong><span>{namespace}</span><span>{String(service.attributes["k8s.service.type"] ?? "ClusterIP")}</span><code>{String(service.attributes["k8s.service.cluster_ip"] ?? "—")}</code><span>{portsLabel(service.attributes["k8s.service.ports"])}</span></div>; })}</div> : <div className="empty-state"><p>No Kubernetes Service objects received yet.</p></div>}</article>
      <div className="split"><article className="panel"><div className="panel-title"><div><h2>Current deployment state</h2><p>Latest desired versus ready replicas — this is the source of truth for current health</p></div></div><div className="list">{deployments.map((deployment) => { const desired = num(deployment.attributes["k8s.deployment.replicas"]); const ready = num(deployment.attributes["k8s.deployment.ready_replicas"]); const healthy = ready >= desired; return <div className="list-item" key={String(deployment.attributes["k8s.deployment.name"])}><div><strong>{String(deployment.attributes["k8s.deployment.name"] ?? deployment.service_name)}</strong><p>{String(deployment.attributes["k8s.namespace.name"] ?? deployment.environment)}</p></div><div><b className={healthy ? "good-text" : "bad-text"}>{ready}/{desired}</b><span className={healthy ? "good-text" : "bad-text"}>{healthy ? "Healthy" : "Degraded"}</span><ReadinessBar ready={ready} desired={desired}/></div></div>; })}</div></article><article className="panel"><div className="panel-title"><div><h2>Recent event history</h2><p>Historical Kubernetes evidence · US Central Time · red only when the related object is currently unhealthy</p></div></div><div className="list">{events.length ? events.map((event, index) => { const active = eventIsCurrentlyActive(event); const wasWarning = event.severity === "ERROR"; return <div className="list-item" key={event.id ?? `${event.observed_at}-${index}`}><div><strong className={active ? "bad-text" : wasWarning ? "warn-text" : ""}>{event.message}</strong><p>{String(event.attributes["k8s.namespace.name"] ?? "cluster")} · {String(event.attributes["k8s.object.kind"] ?? "object")}/{String(event.attributes["k8s.object.name"] ?? event.service_name)} · {active ? "CURRENT WARNING" : wasWarning ? "HISTORICAL WARNING" : "HISTORY"}</p></div><div><span>{formatCentralTime(event.observed_at)}</span></div></div>; }) : <div className="empty-state"><p>No Kubernetes Event objects received yet.</p></div>}</div></article></div>
    </> : <article className="panel empty-state"><h2>No live Kubernetes evidence yet</h2><p>Deploy the Incident Lab collector to a GKE cluster. Pod, deployment, Service, and event state will appear here automatically.</p></article>}
  </>;
}
