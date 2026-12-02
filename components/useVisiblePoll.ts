"use client";

import { useEffect, useState } from "react";

export const projectRefreshMs = 15_000;

export function useVisiblePoll<T>(url: string | null, collection: string, initial: T[] | null) {
  const [snapshot, setSnapshot] = useState<{ url: string; data: T[] | null; failed: boolean }>();

  useEffect(() => {
    if (!url) return;
    const endpoint = url;
    let disposed = false;
    let active: AbortController | undefined;

    async function refresh() {
      if (disposed || document.hidden || active) return;
      const controller = new AbortController();
      active = controller;
      const deadline = window.setTimeout(() => controller.abort(), 9000);
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("Project refresh failed");
        const body = await response.json();
        const data = body?.[collection];
        if (!Array.isArray(data)) throw new Error("Invalid project refresh response");
        if (!disposed) setSnapshot({ url: endpoint, data, failed: false });
      } catch {
        if (!disposed) setSnapshot(previous => ({
          url: endpoint, data: previous?.url === endpoint ? previous.data : null, failed: true,
        }));
      } finally {
        window.clearTimeout(deadline);
        active = undefined;
      }
    }

    const timer = window.setInterval(refresh, projectRefreshMs);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
      active?.abort();
    };
  }, [url, collection]);

  const current = snapshot?.url === url ? snapshot : undefined;
  return { data: current?.data ?? initial, refreshFailed: current?.failed ?? false };
}
