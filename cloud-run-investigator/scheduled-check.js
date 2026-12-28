import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { OAuth2Client } from "google-auth-library";

const files = new Map([["probe", "probe-endpoint.js"], ["capture", "capture-cloud-run.js"]]);
const run = promisify(execFile);
const outcomes = new Set(["recorded", "opened", "resolved", "finding_added", "duplicate"]);

// Deploy one private service per task, each with its own identity and SQL role.
// No request field controls the program, mode, workspace or monitored target.
export function scheduledCheck({ task, env = process.env, clock = Date.now,
  verifier = new OAuth2Client(), execute = run }) {
  const preview = task === "probe-preview" || task === "capture-preview";
  const kind = preview ? task.slice(0, -8) : task;
  const file = files.get(kind);
  const expires = Date.parse(env.SIGNALDECK_PREVIEW_UNTIL ?? "");
  // A preview must never have a DB connection, and cannot keep running
  // indefinitely if a temporary Scheduler target is left enabled.
  if (preview ? (!Number.isFinite(expires) || expires > clock() + 86400000 ||
    Object.keys(env).some(k => k.startsWith("PG") || k === "DATABASE_URL"))
    : env.SIGNALDECK_PREVIEW_UNTIL !== undefined) {
    throw new Error("Invalid scheduled preview configuration");
  }
  const audience = env.SIGNALDECK_SCHEDULER_AUDIENCE;
  const email = env.SIGNALDECK_SCHEDULER_CALLER;
  const job = env.SIGNALDECK_SCHEDULER_JOB;
  if (!file || !/^https:\/\/[a-z0-9.-]+\.run\.app$/.test(audience ?? "") ||
      !/^[a-z0-9-]+@[a-z0-9-]+\.iam\.gserviceaccount\.com$/.test(email ?? "") ||
      !/^projects\/[a-z0-9-]+\/locations\/[a-z0-9-]+\/jobs\/[A-Za-z0-9_-]+$/.test(job ?? "") ||
      env.SIGNALDECK_CAPTURE_FROM || env.SIGNALDECK_CAPTURE_TO) {
    throw new Error("Invalid scheduled check configuration");
  }
  const program = fileURLToPath(new URL(file, import.meta.url));
  let lastSuccess = -1;
  let busy = false;
  return async (req, res) => {
    const finish = status => {
      res.writeHead(status, { "Cache-Control": "no-store" });
      res.end();
    };
    if (req.method !== "POST" || req.url !== "/run") return finish(404);
    if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] ?? 0) !== 0) return finish(400);
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return finish(401);
    try {
      const ticket = await verifier.verifyIdToken({ idToken: token, audience });
      const claims = ticket.getPayload();
      if (claims?.email_verified !== true || claims.email !== email) return finish(403);
    } catch {
      return finish(401);
    }
    // Scheduler can send just the job ID. Bind it to the configured caller
    // project and the exact service audience verified above.
    const received = req.headers["x-cloudscheduler-jobname"];
    const short = job.split("/").at(-1);
    if (received !== job && !(received === short && job.split("/")[1] === email.split("@")[1].split(".")[0])) {
      return finish(403);
    }
    const stamp = req.headers["x-cloudscheduler-scheduletime"] ?? "";
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:(?:[0-5]\d)(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(stamp)) return finish(400);
    // A scheduled fire can be offset by seconds within the UTC minute.
    const fired = Date.parse(stamp);
    const time = Math.floor(fired / 60000) * 60000;
    const now = clock();
    if (preview && now >= expires) return finish(410);
    if (!Number.isFinite(time) || now < time || now - time >= 60000) return finish(400);
    if (time <= lastSuccess) return finish(204);
    if (busy) return finish(503);
    busy = true;
    try {
      // Preserve the CLI's commit, audit and cleanup ordering. Never forward
      // arbitrary stdout, stderr, job input or error details to HTTP callers.
      const { stdout, stderr } = await execute(process.execPath, preview ? [program, "--preview"] : [program], {
        env: kind === "probe" ? { ...env, SIGNALDECK_PROBE_SLOT_MS: String(time) } : env,
        timeout: kind === "probe" ? 40000 : 110000, maxBuffer: 65536
      });
      const check = { task, slot: time, completedDelayMs: clock() - time, warnings: Boolean(stderr) };
      if (kind === "probe") {
        const result = JSON.parse(stdout.split("\n", 1)[0]);
        check.observedDelayMs = Date.parse(result.observedAt) - time;
        if (!(check.observedDelayMs >= 0 && check.observedDelayMs < 60000)) throw new Error("Missed slot");
        if (!preview && !outcomes.has(result.outcome)) throw new Error("Unknown outcome");
        check.duplicate = !preview && result.outcome === "duplicate";
      }
      // Emit only timing and coverage. A replay is not a new observation.
      console.log(JSON.stringify({ scheduledCheck: check }));
      if (stderr) console.warn("Scheduled check completed with warnings", task);
      lastSuccess = time;
      return finish(204);
    } catch {
      console.error("Scheduled check failed", task);
      return finish(503);
    } finally {
      busy = false;
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error("Specify one scheduled check");
  const server = createServer(scheduledCheck({ task: process.argv[2] }));
  server.listen(Number(process.env.PORT || 8080), "0.0.0.0");
  process.once("SIGTERM", () => server.close());
}
