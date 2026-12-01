import { alertSources } from "@/lib/project-alerts";
import { listEndpointInvestigations } from "@/lib/project-history";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const [workspace, ...duplicates] = new URL(request.url).searchParams.getAll("workspace");
  if (process.env.SIGNALDECK_PROJECT_ENDPOINTS_ENABLED !== "true" || !workspace || duplicates.length ||
      !alertSources().some(source => source.kind === "cloud-run" && source.target.archiveWorkspace === workspace)) {
    return Response.json({ error: "not_found" }, { status: 404, headers });
  }
  const result = await listEndpointInvestigations(workspace);
  if (result.status !== "ok") {
    return Response.json({ error: "archive_unavailable" }, { status: 503, headers });
  }
  return Response.json({ investigations: result.data.investigations }, { headers });
}
