import type { Metadata } from "next";
import "./globals.css";
import "./service-details.css";
import "./pod-details.css";
import "./interface.css";
import "./visuals.css";
import { AppShell } from "@/components/AppShell";
import { alertSources } from "@/lib/project-alerts";

export const metadata: Metadata = {
  title: "SignalDeck",
  description: "OpenTelemetry-native observability for GCP and GKE",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const sources = alertSources();
  const apps = new Set(sources.map(source => source.label));
  const workspace = apps.size ? {
    name: apps.size === 1 ? [...apps][0] : "SignalDeck workspace",
    context: "Project monitoring",
  } : undefined;
  return <html lang="en"><body><AppShell workspace={workspace} projectScope={sources.length > 0}>{children}</AppShell></body></html>;
}
