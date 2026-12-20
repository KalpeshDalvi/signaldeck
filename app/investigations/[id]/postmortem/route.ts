import { getProjectInvestigation } from "@/lib/project-history";
import { getArchivedInvestigation } from "@/lib/investigation-archive";
import { investigationPostmortem } from "@/lib/investigation-postmortem";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const scopes = new URL(request.url).searchParams.getAll("workspace");
  const result = scopes.length > 1 ? { status: "not_found" as const, data: null } :
    scopes.length === 1 ? await getProjectInvestigation(scopes[0], id) : await getArchivedInvestigation(id);
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (result.status !== "ok") {
    const missing = result.status === "not_found";
    return new Response(missing ? "Investigation not found" : "Investigation archive unavailable", {
      status: missing ? 404 : 503,
      headers,
    });
  }

  const { investigation, evidence } = result.data;
  return new Response(investigationPostmortem(investigation, evidence, result.data.evidence_truncated), {
    headers: {
      ...headers,
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="signaldeck-postmortem-${id}.md"`,
    },
  });
}
