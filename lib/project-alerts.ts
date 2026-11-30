import { cloudRunMonitorHref, cloudRunMonitorTargets, readCloudRunRequests, type CloudRunTarget } from "./cloud-run-monitor";
import { getReadApiIdentityToken } from "./read-api-auth";

type ArchiveSource = { id: "lab"; label: string; kind: "archive"; api: URL; audience: string; workspace: string; dashboard: URL };
type CloudRunSource = { id: string; label: string; kind: "cloud-run"; target: CloudRunTarget };
export type AlertSource = ArchiveSource | CloudRunSource;
type Alert = {
  id: string;
  at: string;
  service: string;
  detail: string;
  badge: string;
  href: string;
};
type Result =
  | { source: AlertSource; available: true; alerts: Alert[]; limited: boolean }
  | { source: AlertSource; available: false };

function configuredOrigin(value: string | undefined) {
  if (!value) return null;
  try {
    const url = new URL(value);
    const loopback = url.protocol === "http:" && url.hostname === "127.0.0.1";
    if ((url.protocol !== "https:" && !loopback) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export function alertSources(): AlertSource[] {
  const targets = cloudRunMonitorTargets().map((target): CloudRunSource => ({
    id: `cloud-run-${target.id}`, label: target.app, kind: "cloud-run", target,
  }));
  const api = configuredOrigin(process.env.SIGNALDECK_ALERT_FEED_API_URL);
  const audience = configuredOrigin(process.env.SIGNALDECK_ALERT_FEED_API_AUDIENCE ?? api?.origin);
  const dashboard = configuredOrigin(process.env.SIGNALDECK_ALERT_FEED_DASHBOARD_URL);
  const workspace = process.env.SIGNALDECK_ALERT_FEED_WORKSPACE;
  const key = process.env.SIGNALDECK_ALERT_FEED_KEY;
  if (!api || !audience || !dashboard || !workspace || !key) return targets;
  return [{ id: "lab", label: "SignalDeck Lab", kind: "archive", api, audience: audience.origin, workspace, dashboard }, ...targets];
}

export type AlertProject = {
  id: string;
  label: string;
  description: string;
  searchText: string;
  sources: AlertSource[];
};

export function groupAlertProjects(sources: AlertSource[]): AlertProject[] {
  const groups = new Map<string, AlertSource[]>();
  for (const source of sources) {
    const id = source.kind === "archive" ? source.id : `gcp-${source.target.project}`;
    const group = groups.get(id);
    if (group) group.push(source);
    else groups.set(id, [source]);
  }

  return Array.from(groups, ([id, members]) => {
    const first = members[0];
    if (first.kind === "archive") {
      return { id, label: first.label, description: "Lab workspace", searchText: "GKE lab", sources: members };
    }
    const apps = new Set(members.map(member => member.label));
    const project = first.target.project;
    const services = members.flatMap(member => member.kind === "cloud-run" ? [member.target.service] : []);
    return {
      id,
      label: apps.size === 1 ? first.label : project,
      description: `${project} · ${services.length} ${services.length === 1 ? "service" : "services"}`,
      searchText: ["Google Cloud", ...apps, ...services].join(" "),
      sources: members,
    };
  });
}

export function selectAlertProjects(projects: AlertProject[], filter?: string | string[]) {
  if (filter === undefined) return { projects, selectedIds: [] };
  const ids = new Map<string, string>();
  for (const project of projects) {
    ids.set(project.id, project.id);
    // Existing links selected a source. Resolve those links to its current project.
    for (const source of project.sources) ids.set(source.id, project.id);
  }
  const requested = Array.isArray(filter) ? filter : [filter];
  if (!requested.length) return null;
  const selected = new Set<string>();
  for (const id of requested) {
    const match = ids.get(id);
    if (!match) return null;
    selected.add(match);
  }
  const matches = projects.filter(project => selected.has(project.id));
  return { projects: matches, selectedIds: matches.map(project => project.id) };
}

export async function readProjectArchive(source: ArchiveSource): Promise<
  | { source: ArchiveSource; available: true; alerts: Alert[]; limited: boolean }
  | { source: ArchiveSource; available: false }
> {
  try {
    const idToken = await getReadApiIdentityToken(source.audience);
    if (!idToken) return { source, available: false };
    const response = await fetch(new URL("/v1/alert-feed", source.api), {
      headers: {
        Authorization: `Bearer ${process.env.SIGNALDECK_ALERT_FEED_KEY}`,
        "X-Serverless-Authorization": idToken,
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return { source, available: false };
    const feed = await response.json();
    if (feed?.workspace_id !== source.workspace || !Array.isArray(feed.alerts)) return { source, available: false };
    const alerts: Alert[] = [];
    for (const row of feed.alerts.slice(0, 30)) {
      if (!row || typeof row.id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id) ||
          typeof row.created_at !== "string" || !Number.isFinite(Date.parse(row.created_at)) ||
          typeof row.environment !== "string" || (row.impacted_service !== null && typeof row.impacted_service !== "string")) {
        return { source, available: false };
      }
      alerts.push({
        id: row.id, at: row.created_at, service: row.impacted_service ?? "Unknown workload",
        detail: row.environment, badge: "Saved investigation",
        href: new URL(`/investigations/${row.id}`, source.dashboard).href,
      });
    }
    return { source, available: true, alerts, limited: feed.alerts.length >= 30 };
  } catch {
    return { source, available: false };
  }
}

async function readSource(source: AlertSource): Promise<Result> {
  if (source.kind === "archive") return readProjectArchive(source);
  const result = await readCloudRunRequests(source.target, { errorsOnly: true });
  if (result.status !== "available") return { source, available: false };
  return {
    source, available: true, limited: result.more,
    alerts: result.requests.map(request => ({
      id: request.id, at: request.timestamp, service: source.target.service,
      detail: request.revision, badge: `HTTP ${request.status}`,
      href: cloudRunMonitorHref(source.target.id) + "&errors=1",
    })),
  };
}

export async function readProjectAlerts(sources: AlertSource[]) {
  const results: Result[] = [];
  // Bound concurrent upstream reads in the unfiltered view.
  for (let offset = 0; offset < sources.length; offset += 5) {
    results.push(...await Promise.all(sources.slice(offset, offset + 5).map(readSource)));
  }
  const alerts = results.flatMap(result => result.available
    ? result.alerts.map(alert => ({ ...alert, source: result.source }))
    : []).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return {
    alerts: alerts.slice(0, 50),
    limited: alerts.length > 50 || results.some(result => result.available && result.limited),
    unavailable: results.filter(result => !result.available).map(result => result.source),
  };
}
