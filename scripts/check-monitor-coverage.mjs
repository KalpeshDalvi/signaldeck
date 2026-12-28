// Consume only the projected timing fields of one service/revision from
// Cloud Logging. A missing log is missing proof, even with an HTTP 204.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function coverage(rows, task, start, end) {
  const step = task.startsWith("probe") ? 60000 : 300000;
  if (!/^(probe|capture)(-preview)?$/.test(task) || !Array.isArray(rows) ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start % step || end % step ||
      end <= start || end - start > 86400000) throw new Error("Invalid task or UTC interval");
  const slots = new Set();
  const delays = [];
  let rejected = 0;
  for (const row of rows) {
    const c = row?.jsonPayload?.scheduledCheck;
    if (!c || c.task !== task || !Number.isSafeInteger(c.slot) || c.slot % step) {
      rejected++;
      continue;
    }
    if (c.slot < start || c.slot >= end) continue;
    if (slots.has(c.slot) || c.warnings !== false ||
        !Number.isSafeInteger(c.completedDelayMs) || c.completedDelayMs < 0 || c.completedDelayMs >= step ||
        (step === 60000 && (c.duplicate !== false || !Number.isSafeInteger(c.observedDelayMs) ||
          c.observedDelayMs < 0 || c.observedDelayMs > c.completedDelayMs))) {
      rejected++;
      continue;
    }
    slots.add(c.slot);
    delays.push(c.completedDelayMs);
  }
  delays.sort((a,b) => a-b);
  const expected = (end - start) / step;
  return { expected, covered: slots.size, missing: expected - slots.size, rejected,
    p95CompletionMs: delays[Math.ceil(delays.length * 0.95) - 1] ?? null,
    passed: slots.size === expected && rejected === 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [task, start, end] = process.argv.slice(2);
    const result = coverage(JSON.parse(readFileSync(0, "utf8")), task, Date.parse(start), Date.parse(end));
    console.log(JSON.stringify(result));
    if (!result.passed) process.exitCode = 1;
  } catch {
    console.error("Provide one task, UTC start and exclusive end, and projected log rows on stdin.");
    process.exitCode = 2;
  }
}
