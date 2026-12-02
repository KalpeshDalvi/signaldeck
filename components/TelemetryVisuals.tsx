import Link from "next/link";
import { SIGNALDECK_TIME_ZONE } from "@/lib/time";

const clock = new Intl.DateTimeFormat("en-US", {
  timeZone: SIGNALDECK_TIME_ZONE, hour: "numeric", minute: "2-digit",
});
const secondsClock = new Intl.DateTimeFormat("en-US", {
  timeZone: SIGNALDECK_TIME_ZONE, hour: "numeric", minute: "2-digit", second: "2-digit",
});
const BUCKETS = 12;

export type VisualTone = "healthy" | "danger" | "warning" | "info" | "neutral" | "violet";
type Count = { label: string; count: number; tone: VisualTone; href?: string };

export function CountMix({ title, description, entries, inline = false }: {
  title: string;
  description: string;
  entries: Count[];
  inline?: boolean;
}) {
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  if (!total) return null;

  return (
    <figure className={inline ? "visual-mix visual-mix--inline" : "panel visual-mix"}>
      <figcaption>
        <h2>{title}</h2>
        <p>{description}</p>
      </figcaption>
      <div className="visual-mix-track" aria-hidden="true">
        {entries.filter(entry => entry.count > 0).map(entry => (
          <i key={entry.label} data-tone={entry.tone} style={{ flexGrow: entry.count }} />
        ))}
      </div>
      <ul className="visual-mix-legend">
        {entries.map(entry => (
          <li key={entry.label}>
            <i data-tone={entry.tone} aria-hidden="true" />
            {entry.href ? <Link href={entry.href}>{entry.label}</Link> : <span>{entry.label}</span>}
            <strong>{entry.count}</strong>
          </li>
        ))}
      </ul>
    </figure>
  );
}

export function RankedBars({ title, description, entries }: {
  title: string; description: string; entries: Count[];
}) {
  if (!entries.length) return null;
  const peak = Math.max(1, ...entries.map(entry => entry.count));

  return (
    <figure className="visual-mix visual-mix--inline">
      <figcaption><h2>{title}</h2><p>{description}</p></figcaption>
      <ol className="visual-ranked">
        {entries.map(entry => (
          <li key={entry.label}>
            <div>{entry.href ? <Link href={entry.href}>{entry.label}</Link> : <span>{entry.label}</span>}<strong>{entry.count}</strong></div>
            <div className="visual-rank-track" aria-hidden="true">
              <i data-tone={entry.tone} style={{ width: `${entry.count / peak * 100}%` }} />
            </div>
          </li>
        ))}
      </ol>
    </figure>
  );
}

export function ReadinessBar({ ready, desired }: { ready: number; desired: number }) {
  if (!Number.isFinite(ready) || ready < 0 || !Number.isFinite(desired) || desired <= 0) return null;
  return (
    <div className="visual-rank-track visual-readiness" aria-hidden="true">
      <i data-tone={ready >= desired ? "healthy" : "warning"} style={{ width: `${Math.min(100, ready / desired * 100)}%` }} />
    </div>
  );
}

export function TimeVolume({
  id, title, points, unit, failedLabel, neutralLabel, bucketMinutes = 5, link, range,
}: {
  id: string;
  title: string;
  points: { at: string; failed: boolean }[];
  unit: string;
  failedLabel: string;
  neutralLabel: string;
  bucketMinutes?: number;
  link?: { href: string; label: string };
  range?: { start: number; end: number; description: string; emptyMessage: string };
}) {
  const end = range?.end ?? Date.now();
  const minutes = bucketMinutes * BUCKETS;
  const start = range?.start ?? end - minutes * 60_000;
  const bucketMs = Math.max(1, (end - start) / BUCKETS);
  const timeFormat = end - start < 4 * 60_000 ? secondsClock : clock;
  const buckets = Array.from({ length: BUCKETS }, () => ({ errors: 0, other: 0 }));
  for (const point of points) {
    const time = Date.parse(point.at);
    if (!Number.isFinite(time) || time < start || time > end) continue;
    const bucket = buckets[Math.min(BUCKETS - 1, Math.floor((time - start) / bucketMs))];
    if (point.failed) bucket.errors++;
    else bucket.other++;
  }
  const total = buckets.reduce((count, bucket) => count + bucket.errors + bucket.other, 0);
  const errors = buckets.reduce((count, bucket) => count + bucket.errors, 0);
  const peak = Math.max(2, ...buckets.map(bucket => bucket.errors + bucket.other));
  const ceiling = Math.ceil(peak / 2) * 2;
  const horizon = minutes === 60 ? "hour" : `${minutes / 60} hours`;
  const interval = bucketMinutes < 60 ? `${bucketMinutes}-minute` : `${bucketMinutes / 60}-hour`;

  return (
    <article className="panel visual-time-volume" aria-labelledby={id}>
      <div className="panel-title">
        <div><h2 id={id}>{title}</h2><p>{range?.description ?? `Past ${horizon} · ${interval} buckets · Central time`}</p></div>
        {link && <Link className="visual-panel-link" href={link.href}>{link.label} <span aria-hidden="true">↗</span></Link>}
      </div>
      {total ? (
        <div className="activity-data">
          <div className="activity-totals">
            <div><strong>{total}</strong><span>{unit} in sample</span></div>
            <div><strong className={errors ? "bad-text" : undefined}>{errors}</strong><span>{failedLabel.toLowerCase()}</span></div>
          </div>
          <div className="activity-chart">
            <div className="activity-axis" aria-hidden="true"><span>{ceiling}</span><span>{ceiling / 2}</span><span>0</span></div>
            <div className="activity-plot">
              <div className="activity-bars">
                {buckets.map((bucket, index) => {
                  const period = timeFormat.format(start + index * bucketMs);
                  const count = bucket.errors + bucket.other;
                  if (!count) return <div className="activity-column" key={index} />;
                  return (
                    <div className="activity-column activity-column--recorded" key={index} tabIndex={0} role="img"
                      aria-label={`${period}, ${count} ${unit}, ${bucket.errors} ${failedLabel.toLowerCase()}`}>
                      <div className="activity-stack" style={{ height: `${count / ceiling * 100}%`, animationDelay: `${index * 28}ms` }} aria-hidden="true">
                        <i className="activity-errors" style={{ flexGrow: bucket.errors }} />
                        <i className="activity-other" style={{ flexGrow: bucket.other }} />
                      </div>
                      <span className="activity-tooltip" aria-hidden="true">{period} · {count} {unit} · {bucket.errors} {failedLabel.toLowerCase()}</span>
                    </div>
                  );
                })}
              </div>
              <div className="activity-time" aria-hidden="true">
                {[0, 3, 6, 9, 12].map(index => <span key={index}>{timeFormat.format(Math.min(end, start + index * bucketMs))}</span>)}
              </div>
            </div>
          </div>
          <div className="activity-legend">
            <span><i className="activity-other" />{neutralLabel}</span>
            <span><i className="activity-errors" />{failedLabel}</span>
          </div>
        </div>
      ) : <p className="visual-empty">{range?.emptyMessage ?? `No ${unit} were returned for the past ${horizon}.`}</p>}
    </article>
  );
}
