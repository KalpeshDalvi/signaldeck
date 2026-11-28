import type { Metadata } from "next";
import "./globals.css";
import "./service-details.css";
import "./pod-details.css";
import { AppShell } from "@/components/AppShell";
import { cloudRunMonitorTarget } from "@/lib/cloud-run-monitor";

export const metadata: Metadata = {
  title: "SignalDeck",
  description: "OpenTelemetry-native observability for GCP and GKE",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const target = cloudRunMonitorTarget();
  const workspace = target ? { name: target.service, context: "Cloud Run · Pilot" } : undefined;
  return <html lang="en"><body><AppShell workspace={workspace}>{children}</AppShell></body></html>;
}
