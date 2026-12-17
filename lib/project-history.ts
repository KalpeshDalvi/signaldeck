import type { ArchivedEvidence, ArchivedInvestigation, ArchiveRead } from "./investigation-archive";
import type { IncidentHistoryEntry } from "./incidents";
import { alertSources, type AlertProject } from "./project-alerts";
import { getReadApiIdentityToken } from "./read-api-auth";

export type ProjectArchiveScope = {
  workspace: string;
  label: string;
  labDashboard?: URL;
};
export type ProjectIncident = IncidentHistoryEntry & {
  investigation_id: string | null;
  service_name?: string;
  started_at?: string;
};
export type ProjectInvestigation = Pick<ArchivedInvestigation, "id" | "incident_at" | "impacted_service" | "environment" | "status"> & {
  has_verified_mechanism: boolean;
  finding: string | null;
};
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function projectArchiveScopes(projects: AlertProject[]): ProjectArchiveScope[] {
  const scopes = new Map<string, ProjectArchiveScope>();
  for (const project of projects) {
    for (const source of project.sources) {
      if (source.kind === "archive") {
        scopes.set(source.workspace, { workspace: source.workspace, label: source.label, labDashboard: source.dashboard });
      } else if (source.target.archiveWorkspace && !scopes.has(source.target.archiveWorkspace)) {
        scopes.set(source.target.archiveWorkspace, { workspace: source.target.archiveWorkspace, label: project.label });
      }
    }
  }
  return [...scopes.values()];
}

function permittedScope(workspace: string) {
  const sources = alertSources();
  return sources.some(source => source.kind === "archive" ? source.workspace === workspace : source.target.archiveWorkspace === workspace);
}

async function read<T>(path: string, scope: string): Promise<ArchiveRead<T>> {
  if (!permittedScope(scope)) return { status: "not_found", data: null };
  const endpoint = alertSources().find(source => source.kind === "archive");
  const key = process.env.SIGNALDECK_PROJECT_ARCHIVE_KEY;
  if (!endpoint || !key) return { status: "not_configured", data: null };
  try {
    const token = await getReadApiIdentityToken(endpoint.audience);
    if (!token) return { status: "unavailable", data: null };
    const url = new URL(path, endpoint.api);
    url.searchParams.set("workspace", scope);
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, "X-Serverless-Authorization": token },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (response.status === 404) return { status: "not_found", data: null };
    if (!response.ok) return { status: "unavailable", data: null };
    const data = await response.json();
    if (data?.workspace_id !== scope) return { status: "unavailable", data: null };
    return { status: "ok", data: data as T };
  } catch {
    return { status: "unavailable", data: null };
  }
}

export function listProjectIncidents(scope: string, prioritize = false) {
  return read<{ incidents: ProjectIncident[] }>(prioritize ? "/v1/project-incidents?prioritize=1" : "/v1/project-incidents", scope);
}

export function listProjectInvestigations(scope: string) {
  return read<{ investigations: ProjectInvestigation[] }>("/v1/project-investigations", scope);
}

export function listEndpointInvestigations(scope: string) {
  return read<{ investigations: ProjectInvestigation[] }>("/v1/project-investigations?origin=endpoint", scope);
}

type EndpointAvailability = {
  endpoint_url: string;
  service_name: string;
  availability_target: number | null;
  last_probe_at: string | null;
  last_diagnostic: string | null;
  healthy: number;
  samples: number;
  incidents: number;
  resolved_incidents: number;
  mttd_seconds: number | null;
  mttr_seconds: number | null;
};

export function listProjectAvailability(scope: string) {
  return read<{ endpoints: EndpointAvailability[] }>("/v1/project-availability", scope);
}

export async function getProjectInvestigation(scope: string, id: string) {
  if (!idPattern.test(id)) return { status: "not_found", data: null } as const;
  return read<{ investigation: ArchivedInvestigation; evidence: ArchivedEvidence[]; evidence_truncated?: boolean }>(`/v1/project-investigations/${id}`, scope);
}

export { projectInvestigationHref } from "./project-history-links";
