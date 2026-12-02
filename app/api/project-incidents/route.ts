import { listProjectIncidents } from "@/lib/project-history";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const [workspace, ...duplicates] = new URL(request.url).searchParams.getAll("workspace");
  if (!workspace || duplicates.length) return Response.json({ error: "not_found" }, { status: 404, headers });
  const result = await listProjectIncidents(workspace);
  if (result.status === "not_found") return Response.json({ error: "not_found" }, { status: 404, headers });
  if (result.status !== "ok" || !Array.isArray(result.data.incidents)) {
    return Response.json({ error: "archive_unavailable" }, { status: 503, headers });
  }
  return Response.json({ incidents: result.data.incidents }, { headers });
}
