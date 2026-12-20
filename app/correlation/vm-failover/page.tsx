import Link from "next/link";
import { PageHeader } from "@/components/AppShell";
import { VmFailoverReview } from "@/components/VmFailoverReview";
import "./review.css";

export default async function VmFailoverPage({ searchParams }: {
  searchParams: Promise<{ project?: string | string[] }>;
}) {
  const { project } = await searchParams;
  const query = new URLSearchParams();
  for (const id of Array.isArray(project) ? project : project ? [project] : []) query.append("project", id);
  return <>
    <PageHeader eyebrow="CORRELATION" title="VM failover evidence"
      description="Review an internal client failure and its recovery through NGINX.">
      <Link className="button" href={query.size ? "/correlation?" + query.toString() : "/correlation"}>
        Back to Correlation
      </Link>
    </PageHeader>
    <VmFailoverReview />
  </>;
}
