import { formatDuration } from "@/lib/analytics";
import { formatCentralDateTime } from "@/lib/time";
import { bottleneckFinding, spanOperation, type TraceSummary } from "@/lib/trace-analysis";
import "@/app/traces/traces.css";

export function TraceWaterfall({ trace }: { trace: TraceSummary }) {
  return (
    <article className="panel">
      <div className="panel-title">
        <div><h2>{trace.root?.message ?? "Distributed trace"}</h2><p>{trace.traceId}</p></div>
        <strong>{formatDuration(trace.durationMs)}</strong>
      </div>

      <div className="trace-summary-grid">
        <div><span>Services</span><strong>{trace.serviceCount}</strong></div>
        <div><span>Spans</span><strong>{trace.spans.length}</strong></div>
        <div><span>Errors</span><strong className={trace.errorCount ? "bad-text" : "good-text"}>{trace.errorCount}</strong></div>
        <div><span>Started</span><strong>{formatCentralDateTime(trace.startedAt)}</strong></div>
      </div>

      <div className="waterfall">
        <div className="waterfall-head"><span>Operation</span><span>Timeline</span><span>Duration</span></div>
        {trace.spans.map((span, index) => {
          const isError = (span.status_code ?? 0) >= 500 || span.severity?.toUpperCase() === "ERROR";
          return <div className="waterfall-row" key={span.id ?? span.span_id ?? `${span.observed_at}-${index}`}>
            <div className="span-label" style={{ paddingLeft: `${Math.min(span.depth, 6) * 14}px` }}>
              <strong>{spanOperation(span)}</strong>
              <small>{span.service_name} · {span.dependencyType}{span.parent_span_id ? ` · child of ${span.parent_span_id.slice(0, 8)}` : " · root"}</small>
            </div>
            <div className="span-track" title={`${spanOperation(span)}: ${formatDuration(span.duration_ms ?? 0)}`}>
              <div className={`span-bar ${span.dependencyType} ${isError ? "error" : ""}`} style={{ left: `${span.offsetPct}%`, width: `${span.widthPct}%` }} />
            </div>
            <div className="span-duration">{formatDuration(span.duration_ms ?? 0)}</div>
          </div>;
        })}
      </div>

      <div className="bottleneck-card">
        <span>Evidence-based bottleneck</span>
        <p>{bottleneckFinding(trace)}</p>
      </div>
    </article>
  );
}
