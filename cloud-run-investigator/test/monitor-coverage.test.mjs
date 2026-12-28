import test from "node:test";
import assert from "node:assert/strict";
import { coverage } from "../../scripts/check-monitor-coverage.mjs";

function row(slot, extra = {}) {
  return { jsonPayload: { scheduledCheck: { task: "probe-preview", slot, warnings: false, duplicate: false,
    observedDelayMs: 500, completedDelayMs: 900, ...extra } } };
}
test("requires every real minute even when total calls match", () => {
  const check = rows => coverage(rows, "probe-preview", 0, 120000);
  assert.equal(check([row(60000), row(0), row(120000)]).passed, true);
  for (const rows of [[row(0), row(0)], [row(0)], [row(0), row(60000), row(60000)], []]) {
    assert.equal(check(rows).passed, false);
  }
  for (const bad of [{ warnings: true }, { task: "probe" }, { duplicate: true }, { observedDelayMs: 1000 },
    { observedDelayMs: -1 }, { completedDelayMs: 60000 }, { slot: 60100 }]) {
    assert.equal(check([row(0), row(60000, bad)]).passed, false);
  }
});
test("capture has its own cadence and completion budget", () => {
  const capture = row(0, { task: "capture", completedDelayMs: 85000 });
  assert.equal(coverage([capture], "capture", 0, 300000).passed, true);
  assert.equal(coverage([capture], "capture", 0, 600000).missing, 1);
  assert.throws(() => coverage([], "capture", 0, 60000));
  assert.throws(() => coverage([], "probe", 0, 0));
});
