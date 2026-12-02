import { TimeVolume } from "@/components/TelemetryVisuals";
import type { readCloudRunRequests } from "@/lib/cloud-run-monitor";

type RequestSample = Extract<Awaited<ReturnType<typeof readCloudRunRequests>>, { status: "available" }>;

export function CloudRunRequestActivity({ id, title, sample, failedLabel, link }: {
  id: string;
  title: string;
  sample: RequestSample;
  failedLabel: string;
  link?: { href: string; label: string };
}) {
  const { requests, more, window } = sample;
  const oldest = requests.at(-1);
  const minutes = (window.end - window.start) / 60_000;
  const horizon = minutes > 1440 ? `${minutes / 1440} days` :
    minutes > 60 ? `${minutes / 60} hours` : minutes === 60 ? "hour" : `${minutes} minutes`;
  const description = more
    ? "Latest request logs only · Earlier requests may exist · Central time"
    : `${sample.historical ? "Incident window" : `Past ${horizon}`} · Cloud Run request logs · Central time`;

  return <TimeVolume id={id} title={title} unit="requests" failedLabel={failedLabel} neutralLabel="Other responses" link={link}
    points={requests.map(request => ({ at: request.timestamp, failed: request.status >= 500 }))}
    range={{
      start: more && oldest ? Date.parse(oldest.timestamp) : window.start,
      end: window.end,
      description,
      emptyMessage: more ? "Cloud Logging returned an incomplete page with no displayable requests."
        : `No matching request logs were returned for ${sample.historical ? "this incident window" : `the past ${horizon}`}.`,
    }} />;
}
