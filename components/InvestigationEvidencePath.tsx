"use client";

import { useRef, useState, type ReactNode } from "react";
import type { ArchivedEvidence } from "@/lib/investigation-archive";
import type { EvidenceStep } from "@/lib/incident-workspace";
import { formatCentralDateTime } from "@/lib/time";

const sourceLabels: Record<string, string> = {
  trace: "Trace",
  log: "Log",
  application_log: "Application log",
  k8s_event: "Kubernetes event",
  k8s_audit: "Kubernetes audit record",
  audit_log: "Audit record",
  deployment: "Deployment record",
  cloud_run_request: "Cloud Run request",
  cloud_run_audit: "Cloud Run audit record",
  deployment_change: "Deployment record",
  endpoint_probe: "Public endpoint check",
};

function EvidenceRecord({ item }: { item: ArchivedEvidence }) {
  return <details className="evidence-record" id={`evidence-${item.id}`}>
    <summary>
      <span className="evidence-record-summary"><small>{sourceLabels[item.source_type] ?? item.source_type}</small><strong>{item.summary}</strong></span>
      {item.source_event_at && <time dateTime={item.source_event_at}>{formatCentralDateTime(item.source_event_at)}</time>}
    </summary>
    <div className="evidence-record-body">
      <dl>
        <div><dt>Source ID</dt><dd><code>{item.source_event_id}</code></dd></div>
        {item.resource_name && <div><dt>Resource</dt><dd>{item.resource_name}</dd></div>}
        <div><dt>Captured</dt><dd><time dateTime={item.captured_at}>{formatCentralDateTime(item.captured_at)}</time></dd></div>
      </dl>
      <pre>{JSON.stringify(item.payload, null, 2)}</pre>
    </div>
  </details>;
}

export function InvestigationEvidencePath({ steps, evidence, children }: {
  steps: EvidenceStep[];
  evidence: ArchivedEvidence[];
  children?: ReactNode;
}) {
  const drawer = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<EvidenceStep>();
  const selectedIds = new Set(selected?.recordIds);
  const records = selected ? evidence.filter(item => selectedIds.has(item.id)) : [];

  function inspect(step: EvidenceStep) {
    setSelected(step);
    drawer.current?.showModal();
  }

  function showRecord(item: ArchivedEvidence) {
    drawer.current?.close();
    const record = document.getElementById(`evidence-${item.id}`);
    if (!(record instanceof HTMLDetailsElement)) return;
    record.open = true;
    record.querySelector("summary")?.focus();
    record.scrollIntoView({ block: "nearest" });
  }

  return <>
    <section className="panel investigation-path" aria-labelledby="investigation-path-title">
      <div className="panel-title"><h2 id="investigation-path-title">Incident evidence path</h2></div>
      <ol className="investigation-path-steps" data-step-count={steps.length}>
        {steps.map(step => <li key={step.id} data-tone={step.tone}>
          <button className="investigation-path-node" type="button" aria-haspopup="dialog" onClick={() => inspect(step)}>
            <span className="investigation-node-label"><span className="investigation-node-marker" aria-hidden="true" />{step.label}</span>
            <strong>{step.title}</strong>
            <span className="investigation-node-state">{step.state}<span aria-hidden="true">↗</span></span>
          </button>
        </li>)}
      </ol>
    </section>

    <dialog ref={drawer} className="investigation-evidence-drawer" aria-labelledby="evidence-drawer-title">
      <div className="evidence-drawer-heading">
        <div><p>{selected?.label}</p><h2 id="evidence-drawer-title">{selected?.title ?? "Incident evidence"}</h2></div>
        <form method="dialog"><button type="submit" aria-label="Close evidence" className="evidence-close">×</button></form>
      </div>
      {selected && <div className="evidence-drawer-body">
        <span className={`pill ${selected.tone}`}>{selected.state}</span>
        <p>{selected.description}</p>
        {records.length ? <ul aria-label="Supporting records">
          {records.map(item => <li key={item.id}>
            <button type="button" onClick={() => showRecord(item)}>
              <small>{sourceLabels[item.source_type] ?? item.source_type}</small><strong>{item.summary}</strong>
              <code>{item.source_event_id}</code>
            </button>
          </li>)}
        </ul> : <p className="muted">No source records for this step.</p>}
      </div>}
    </dialog>

    {children}
    <section className="panel investigation-timeline" id="preserved-evidence" aria-labelledby="investigation-timeline-title">
      <div className="panel-title"><div><h2 id="investigation-timeline-title">Preserved evidence timeline</h2>
        <p>{evidence.length} saved source {evidence.length === 1 ? "record" : "records"} · US Central Time</p></div></div>
      {evidence.length ? <div className="investigation-records">
        {evidence.map(item => <EvidenceRecord item={item} key={item.id} />)}
      </div> : <p>No evidence records have been stored for this investigation.</p>}
    </section>
  </>;
}
