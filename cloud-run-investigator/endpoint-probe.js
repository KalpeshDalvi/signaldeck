import { performance } from "node:perf_hooks";

const iapError = "Empty Google Account OAuth client ID(s)/secret(s).";
const tlsErrors = new Set([
  "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN",
]);

export function endpointTarget(env = process.env) {
  const workspace = env.SIGNALDECK_WORKSPACE_ID ?? "";
  const service = env.SIGNALDECK_ENDPOINT_SERVICE ?? "";
  const url = new URL(env.SIGNALDECK_ENDPOINT_URL ?? "");
  const expectedText = env.SIGNALDECK_ENDPOINT_EXPECTED_TEXT ?? "";
  if (workspace === "default" || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(workspace) ||
      !/^[a-z][a-z0-9-]{0,62}$/.test(service) || url.protocol !== "https:" ||
      url.username || url.password || url.hash || url.search || url.port || url.href.length > 512 ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}$/.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname) ||
      !expectedText.trim() || expectedText.length > 200) {
    throw new Error("A dedicated workspace, approved HTTPS endpoint and expected response text are required");
  }
  return { workspace, service, url, expectedText };
}

async function inspectBody(response, text) {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let remaining = 32 * 1024;
  try {
    while (remaining > 0) {
      const chunk = await reader.read();
      if (chunk.done) return (pending + decoder.decode()).includes(text);
      const part = chunk.value.subarray(0, remaining);
      remaining -= part.length;
      pending += decoder.decode(part, { stream: remaining > 0 });
      if (pending.includes(text)) return true;
      pending = text.length > 1 ? pending.slice(-(text.length - 1)) : "";
    }
    return false;
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function connectionFailure(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
  if (error?.cause?.code === "ENOTFOUND" || error?.cause?.code === "EAI_AGAIN") return "dns_resolution_failed";
  if (tlsErrors.has(error?.cause?.code)) return "tls_verification_failed";
  return "network_error";
}

export async function observeEndpoint(target, { fetcher = fetch } = {}) {
  const observedAt = new Date().toISOString();
  const start = performance.now();
  let status = null;
  let diagnostic;
  try {
    const response = await fetcher(target.url, {
      method: "GET", headers: { Accept: "text/html", "Cache-Control": "no-cache" },
      redirect: "manual", signal: AbortSignal.timeout(6000),
    });
    status = response.status;
    if (status === 502 && response.headers.get("x-goog-iap-generated-response") === "true") {
      diagnostic = await inspectBody(response, iapError) ? "iap_oauth_credentials_missing" : "unexpected_status";
    } else if (status === 200) {
      diagnostic = await inspectBody(response, target.expectedText) ? "healthy" : "content_mismatch";
    } else {
      void response.body?.cancel().catch(() => {});
      diagnostic = "unexpected_status";
    }
  } catch (error) {
    diagnostic = connectionFailure(error);
  }
  return { observedAt, status, diagnostic, durationMs: Math.round(performance.now() - start) };
}

export async function persistEndpointObservation(client, target, observation) {
  const { rows: [result] } = await client.query(
    "SELECT public.record_endpoint_probe($1,$2,$3,$4,$5,$6,$7) AS result",
    [target.workspace, target.service, target.url.href, observation.observedAt,
      observation.status, observation.diagnostic, observation.durationMs]
  );
  return result.result;
}
