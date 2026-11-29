"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

const navigation = [
  {
    label: "Response",
    links: [
      { label: "Overview", href: "/", mark: "⊞" },
      { label: "Incidents", href: "/incidents", mark: "◇" },
      { label: "Saved investigations", href: "/investigations", mark: "▤" },
      { label: "Correlation", href: "/correlation", mark: "⌘" },
      { label: "Alerts", href: "/alerts", mark: "◉" },
    ],
  },
  {
    label: "Telemetry",
    links: [
      { label: "Services", href: "/services", mark: "▣" },
      { label: "Kubernetes", href: "/kubernetes", mark: "⬡" },
      { label: "Traces", href: "/traces", mark: "⌁" },
      { label: "Logs", href: "/logs", mark: "≡" },
    ],
  },
];

export function AppShell({ children, workspace }: {
  children: ReactNode;
  workspace?: { name: string; context: string };
}) {
  const pathname = usePathname();
  return (
    <div className="shell">
      <a className="skip-to-content" href="#main-content">Skip to content</a>
      <aside className="sidebar">
        <Link href="/" className="brand brand-link">
          <span className="logo signaldeck-mark" aria-hidden="true"><i /><i /><i /></span>
          <strong>SignalDeck</strong>
        </Link>
        <nav className="app-navigation" aria-label="Main navigation">
          {navigation.map(group => (
            <div className="navigation-group" key={group.label}>
              <p className="navigation-label">{group.label}</p>
              {group.links.map(({ label, href, mark }) => {
                const active = pathname === href || (href !== "/" && pathname.startsWith(href + "/"));
                return (
                  <Link className={active ? "active" : undefined} aria-current={active ? "page" : undefined} href={href} key={href}>
                    <span className="navigation-mark" aria-hidden="true">{mark}</span>
                    {label}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="workspace">
          <span className="workspace-mark" aria-hidden="true">S</span>
          <div>
            <strong>{workspace?.name ?? "SignalDeck Lab"}</strong>
            <small>{workspace?.context ?? "GKE · Lab"}</small>
          </div>
        </div>
      </aside>
      <main className="content" id="main-content" tabIndex={-1}>{children}</main>
    </div>
  );
}

export function PageHeader({ eyebrow, title, description, children }: {
  eyebrow: string;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <p className="eyebrow">{eyebrow}</p>
        <h1>{title}</h1>
        <p className="muted">{description}</p>
      </div>
      {children ? <div className="header-actions">{children}</div> : null}
    </header>
  );
}
