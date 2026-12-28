// Loaded only by the offline test worker, never copied to the service image.
import { GoogleAuth } from "google-auth-library";

const instant = Number(process.env.FIXTURE_TIME);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [instant])); }
  static now() { return instant; }
};
GoogleAuth.prototype.getAccessToken = async () => "offline";
globalThis.fetch = async url => {
  if (url.href === "https://fixture.example.com/") {
    if (process.env.FIXTURE_FAILURE === "iap") {
      return new Response("Empty Google Account OAuth client ID(s)/secret(s).", {
        status: 502, headers: { "x-goog-iap-generated-response": "true" }
      });
    }
    return new Response("Expected page");
  }
  if (url.origin !== "https://logging.googleapis.com" || url.pathname !== "/v2/entries:list") {
    throw new Error("Unexpected fixture request");
  }
  return Response.json({ entries: [{
    logName: "projects/fixture/logs/run.googleapis.com%2Frequests",
    timestamp: new Date(instant - 1000).toISOString(), insertId: "request-1",
    resource: { type: "cloud_run_revision", labels: {
      project_id: "fixture", location: "us-central1", service_name: "api", revision_name: "api-v1"
    } },
    httpRequest: { status: 503 }
  }] });
};
