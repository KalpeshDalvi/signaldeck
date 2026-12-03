"use client";

import Link from "next/link";
import { useId, useState } from "react";
import type { ApplicationFlow, FlowNode } from "@/lib/application-flow";
import "@/app/application-flow.css";

const width = 172;
const height = 68;
const columns = 254;
const rows = 96;

function layout({ nodes, edges }: ApplicationFlow) {
  const destinations = new Set(edges.map(edge => edge.destination));
  const levels = new Map<string, number>();
  const pending = nodes.filter(node => !destinations.has(node.id));
  for (let index = 0; index < pending.length; index++) {
    const current = pending[index];
    if (levels.has(current.id)) continue;
    const previous = edges.find(edge => edge.destination === current.id && levels.has(edge.source));
    const level = previous ? Math.min(3, levels.get(previous.source)! + 1) : 0;
    levels.set(current.id, level);
    for (const edge of edges) {
      if (edge.source === current.id) {
        const child = nodes.find(node => node.id === edge.destination);
        if (child && !levels.has(child.id)) pending.push(child);
      }
    }
  }
  const count = [0, 0, 0, 0];
  const positions = new Map(nodes.map(node => {
    const level = levels.get(node.id) ?? (count[0] > count[1] ? 1 : 0);
    return [node.id, { x: 28 + level * columns, y: 24 + count[level]++ * rows }];
  }));
  return {
    positions, width: Math.max(1, count.findLastIndex(total => total > 0) + 1) * columns - 24,
    height: Math.max(...count, 1) * rows + 6,
  };
}

function evidenceLink(base: string, sample: NonNullable<ApplicationFlow["edges"][number]["sample"]>) {
  return base + "&" + new URLSearchParams({ trace: sample.traceId, at: sample.at });
}

export function ApplicationFlowMap({ flow, tracesHref, requestsHref }: {
  flow: ApplicationFlow; tracesHref: string; requestsHref?: string;
}) {
  const id = useId();
  const [selection, setSelection] = useState<string | undefined>();
  const selected = flow.nodes.find(node => node.id === selection) ?? flow.nodes.find(node => node.kind === "Service") ?? flow.nodes[0];
  const { positions, width: diagramWidth, height: diagramHeight } = layout(flow);
  const nodes = new Map<string, FlowNode>(flow.nodes.map(node => [node.id, node]));
  const related = flow.edges.filter(edge => edge.source === selected?.id || edge.destination === selected?.id);
  const neighbors = new Set(related.flatMap(edge => [edge.source, edge.destination]));

  return <figure className="application-flow" aria-labelledby={id}>
    <figcaption>
      <h3 id={id}>Application flow</h3>
      <p>Observed components in the selected telemetry sample. Select a component to inspect its evidence.</p>
    </figcaption>
    {flow.nodes.length ? <>
      <div className="application-flow-scroll" role="region" aria-label="Component map" tabIndex={0}>
        <div className="application-flow-canvas" style={{ width: diagramWidth, height: diagramHeight }}>
          {flow.edges.map(edge => {
            const from = positions.get(edge.source)!;
            const to = positions.get(edge.destination)!;
            const dx = to.x - from.x, dy = to.y - from.y;
            const offset = Math.min((width / 2 + 6) / Math.abs(dx), (height / 2 + 6) / Math.abs(dy));
            const active = related.includes(edge);
            return <span key={edge.source + edge.destination + edge.kind} aria-hidden="true"
              className="application-flow-line" data-active={active} data-failed={edge.errors > 0}
              style={{ left: from.x + width / 2 + dx * offset, top: from.y + height / 2 + dy * offset,
                width: Math.hypot(dx, dy) * (1 - 2 * offset), transform: `rotate(${Math.atan2(dy, dx)}rad)` }} />;
          })}
          {flow.nodes.map(node => {
            const position = positions.get(node.id)!;
            return <button key={node.id} type="button" aria-pressed={node.id === selected?.id} onClick={() => setSelection(node.id)}
              className="application-flow-node" data-kind={node.kind} data-linked={neighbors.has(node.id)}
              style={{ left: position.x, top: position.y, width, height }}>
              <small>{node.kind}{node.environment ? " · " + node.environment : ""}</small>
              <strong title={node.label}>{node.label}</strong>
            </button>;
          })}
        </div>
      </div>
      <section className="application-flow-evidence" aria-label="Selected component evidence">
        <h4>{selected?.label}</h4>
        {related.length ? <ul>
          {related.map(edge => <li key={edge.source + edge.destination + edge.kind}>
            <span><strong>{nodes.get(edge.source)?.label}</strong> <span aria-label="to">→</span> <strong>{nodes.get(edge.destination)?.label}</strong></span>
            <span>{edge.observations} {edge.kind === "Request logs"
              ? edge.observations === 1 ? "request" : "requests"
              : edge.observations === 1 ? "span" : "spans"} · {edge.errors} {edge.kind === "Request logs"
                ? "HTTP 5xx" : edge.errors === 1 ? "error" : "errors"}</span>
            {edge.sample ? <Link href={evidenceLink(tracesHref, edge.sample)} prefetch={false}>Open supporting trace</Link>
              : requestsHref ? <Link href={requestsHref} prefetch={false}>Open request logs</Link> : null}
          </li>)}
        </ul> : <p>No connected components observed for this service in the sample.</p>}
      </section>
      {flow.limited && <p className="muted">Showing the busiest and error-bearing connections first.</p>}
    </> : <p>No service or request evidence in this time range.</p>}
  </figure>;
}
