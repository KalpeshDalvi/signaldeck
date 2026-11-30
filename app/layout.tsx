import type { Metadata } from "next";
import "./globals.css";
import "./service-details.css";
import "./pod-details.css";
import "./interface.css";
import "./visuals.css";
import { AppShell } from "@/components/AppShell";
import { cloudRunMonitorTargets } from "@/lib/cloud-run-monitor";

export const metadata: Metadata = {
  title: "SignalDeck",
  description: "OpenTelemetry-native observability for GCP and GKE",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const apps = new Set(cloudRunMonitorTargets().map(target => target.app));
  const workspace = apps.size ? {
    name: apps.size === 1 ? [...apps][0] : "Cloud Run workspace",
    context: "Cloud Run · Pilot",
  } : undefined;
  return <html lang="en"><body><AppShell workspace={workspace}>{children}</AppShell></body></html>;
}
