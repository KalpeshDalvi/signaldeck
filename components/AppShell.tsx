"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, type ReactNode } from "react";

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

const projectPages = new Set(["/", "/alerts", "/incidents", "/incidents/history", "/investigations", "/correlation", "/traces", "/logs"]);

function Navigation({ pathname, query = "", telemetry = "", projectScope = false }: {
  pathname: string; query?: string; telemetry?: string; projectScope?: boolean;
}) {
  return (
    <nav className="app-navigation" aria-label="Main navigation">
      {navigation.map(group => (
        <div className="navigation-group" key={group.label}>
          <p className="navigation-label">{group.label}</p>
          {group.links.map(({ label, href, mark }) => {
            const active = pathname === href || (href !== "/" && pathname.startsWith(href + "/"));
            const scope = (href === "/logs" || href === "/traces") && telemetry ? telemetry : query;
            const target = scope && projectPages.has(href) ? `${href}?${scope}` : href;
            return (
              <Link className={active ? "active" : undefined} aria-current={active ? "page" : undefined}
                href={target} key={href} prefetch={projectScope && projectPages.has(href) ? false : undefined}>
                <span className="navigation-mark" aria-hidden="true">{mark}</span>
                {label}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

function ProjectNavigation({ pathname }: { pathname: string }) {
  const params = useSearchParams();
  const project = new URLSearchParams();
  if (projectPages.has(pathname)) {
    for (const id of params.getAll("project")) project.append("project", id);
  }
  const telemetry = new URLSearchParams(project);
  if (pathname === "/traces" || pathname === "/logs") {
    for (const key of ["at", "service", "minutes"]) {
      const value = params.get(key);
      if (value) telemetry.set(key, value);
    }
  }
  return <Navigation pathname={pathname} query={project.toString()} telemetry={telemetry.toString()} projectScope />;
}

export function AppShell({ children, workspace, projectScope = false }: {
  children: ReactNode;
  workspace?: { name: string; context: string };
  projectScope?: boolean;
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
        {projectScope ? (
          <Suspense fallback={<Navigation pathname={pathname} projectScope />}>
            <ProjectNavigation pathname={pathname} />
          </Suspense>
        ) : <Navigation pathname={pathname} />}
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
