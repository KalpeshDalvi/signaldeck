"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function ProjectLiveRefresh() {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [router]);
  return <span className="muted">Refreshes every 30 seconds while open</span>;
}
