function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid report");
  return value as Record<string, unknown>;
}

function text(value: unknown, pattern: RegExp) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("Invalid report field");
  return value;
}

function date(value: unknown) {
  const iso = text(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/);
  if (!Number.isFinite(Date.parse(iso))) throw new Error("Invalid report date");
  return iso;
}

function requestId(value: unknown) {
  return text(value, /^[a-f0-9]{32}$/);
}

const sourceId = /^[A-Za-z0-9_.:/@-]{1,160}$/;

function source(value: unknown, expectedLog: RegExp) {
  const item = record(value);
  return {
    logName: text(item.logName, expectedLog),
    insertId: text(item.insertId, sourceId),
    timestamp: date(item.timestamp),
  };
}

export function readVmFailoverReport(value: unknown) {
  const { pathId, failure: failureValue, east: eastValue, recovery: recoveryValue } = record(value);
  const failure = record(failureValue);
  const failureConclusion = text(failure.conclusion, /^(firewall_denied_before_nginx|unverified)$/);
  const probeOutcome = text(failure.probeOutcome, /^(connect_timeout|http_response|response_timeout|connection_error|response_limit)$/);
  const firewallDenied = failureConclusion === "firewall_denied_before_nginx";
  const firewall = failure.evidence == null ? null : record(failure.evidence);
  if ((firewall && probeOutcome !== "connect_timeout") || (firewallDenied && !firewall) ||
    (firewall && !firewallDenied && firewall.rule !== null)) {
    throw new Error("Invalid firewall finding");
  }

  const east = record(eastValue);
  const count = east.configuredInstances;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 100 ||
    !Array.isArray(east.completedStops) || east.completedStops.length > count) {
    throw new Error("Invalid East instance counts");
  }

  const recovery = record(recoveryValue);
  const recoveryConclusion = text(recovery.conclusion, /^(central_upstream_confirmed|http_success_upstream_unverified|unverified)$/);
  const recoveryId = recovery.requestId === null ? null : requestId(recovery.requestId);
  if (recoveryConclusion !== "unverified" && !recoveryId) throw new Error("Missing recovery request ID");

  return {
    pathId: text(pathId, /^[a-z][a-z0-9-]{0,62}$/),
    failure: {
      requestId: requestId(failure.requestId),
      observedAt: date(failure.observedAt),
      probeOutcome,
      firewall: firewall ? {
        ...source(firewall, /^projects\/[a-z][a-z0-9-]{0,62}\/logs\/compute\.googleapis\.com%2Ffirewall$/),
        rule: firewallDenied ? text(firewall.rule, sourceId) : null,
      } : null,
    },
    east: {
      count,
      stops: east.completedStops.map(value => ({
        ...source(value, /^projects\/[a-z][a-z0-9-]{0,62}\/logs\/cloudaudit\.googleapis\.com%2Factivity$/),
        instanceId: text(record(value).instanceId, /^\d{1,24}$/),
      })),
    },
    recovery: {
      requestId: recoveryId,
      httpSuccess: recoveryConclusion !== "unverified",
      upstream: recoveryConclusion === "central_upstream_confirmed"
        ? source(recovery.evidence, /^projects\/[a-z][a-z0-9-]{0,62}\/logs\/signaldeck-nginx-access$/)
        : null,
    },
  };
}
