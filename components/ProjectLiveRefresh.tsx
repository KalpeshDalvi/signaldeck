"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function ProjectLiveRefresh({ requestSignals = false }: { requestSignals?: boolean }) {
  const router = useRouter();
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [router]);
  return <span className="muted">{requestSignals ? "Request signals refresh" : "Refreshes"} every 30 seconds while open</span>;
}
