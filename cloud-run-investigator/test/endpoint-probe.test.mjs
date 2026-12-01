import assert from "node:assert/strict";
import test from "node:test";
import { endpointTarget, observeEndpoint } from "../endpoint-probe.js";

const env = {
  SIGNALDECK_WORKSPACE_ID: "production-fixture",
  SIGNALDECK_ENDPOINT_SERVICE: "spacical-interiors",
  SIGNALDECK_ENDPOINT_URL: "https://fixture.example/",
  SIGNALDECK_ENDPOINT_EXPECTED_TEXT: "Expected homepage",
};
const target = endpointTarget(env);
const oauthError = "Empty Google Account OAuth client ID(s)/secret(s).";

test("probe accepts an approved HTTPS hostname and rejects URLs with credentials or unsafe schemes", () => {
  for (const url of ["http://fixture.example/", "https://name:password@fixture.example/", "https://127.0.0.1/",
    "https://fixture.example/?token=x", "https://host.local/"]) {
    assert.throws(() => endpointTarget({ ...env, SIGNALDECK_ENDPOINT_URL: url }));
  }
  assert.throws(() => endpointTarget({ ...env, SIGNALDECK_WORKSPACE_ID: "default" }));
});

test("the documented OAuth failure requires IAP evidence and response status", async () => {
  const probe = (status, body, iap) => observeEndpoint(target, {
    fetcher: async (_, options) => {
      assert.equal(options.redirect, "manual");
      return new Response(body, { status, headers: iap ? { "X-Goog-IAP-Generated-Response": "true" } : {} });
    },
  });
  const observed = await probe(502, "<html>" + oauthError + "</html>", true);
  assert.equal(observed.diagnostic, "iap_oauth_credentials_missing");
  assert.equal(observed.status, 502);
  assert.deepEqual(Object.keys(observed).sort(), ["diagnostic", "durationMs", "observedAt", "status"]);
  assert.equal((await probe(502, oauthError, false)).diagnostic, "unexpected_status");
  assert.equal((await probe(502, "generic failure", true)).diagnostic, "unexpected_status");
  assert.equal((await probe(200, oauthError, true)).diagnostic, "content_mismatch");
  assert.equal((await probe(200, "Expected homepage", false)).diagnostic, "healthy");
  assert.equal((await probe(200, "x".repeat(32768) + "Expected homepage", false)).diagnostic, "content_mismatch");
});

test("connection failures identify observed layers without storing raw error strings", async () => {
  for (const [code, diagnostic] of [["ENOTFOUND", "dns_resolution_failed"],
    ["CERT_HAS_EXPIRED", "tls_verification_failed"], ["ECONNRESET", "network_error"]]) {
    const result = await observeEndpoint(target, {
      fetcher: async () => { throw new TypeError("raw error", { cause: { code } }); },
    });
    assert.equal(result.diagnostic, diagnostic);
    assert.equal(result.status, null);
    assert.doesNotMatch(JSON.stringify(result), /raw error/);
  }
});
