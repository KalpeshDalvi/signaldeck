import { listProjectIncidents } from "@/lib/project-history";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams;
  const [workspace, ...duplicates] = query.getAll("workspace");
  if (!workspace || duplicates.length) return Response.json({ error: "not_found" }, { status: 404, headers });
  const result = await listProjectIncidents(workspace, query.get("prioritize") === "1");
  if (result.status === "not_found") return Response.json({ error: "not_found" }, { status: 404, headers });
  if (result.status !== "ok" || !Array.isArray(result.data.incidents)) {
    return Response.json({ error: "archive_unavailable" }, { status: 503, headers });
  }
  return Response.json({ incidents: result.data.incidents }, { headers });
}
