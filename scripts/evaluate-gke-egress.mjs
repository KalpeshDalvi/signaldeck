import { readFile } from "node:fs/promises";
import { buildEgressEvidence } from "./gke-egress-evidence.mjs";
import { analyzeEgressReplay } from "./gke-egress-replay.mjs";

async function readCases(path) {
  const rows = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(rows) || !rows.length) throw new Error("Expected a nonempty array of case records");
  const byId = new Map(rows.map(row => [row.id, row]));
  if (byId.size !== rows.length || rows.some(row => typeof row.id !== "string" || !row.id.trim())) {
    throw new Error("Each case requires a unique ID");
  }
  return byId;
}

try {
  const [inputsPath, labelsPath, ...rest] = process.argv.slice(2);
  if (!inputsPath || !labelsPath || rest.length) {
    throw new Error("Usage: npm run evaluate:egress-rca -- EVIDENCE_JSON RESPONDER_LABELS_JSON");
  }
  const inputs = await readCases(inputsPath);
  // Evaluate each case before opening the independent responder labels.
  const outcomes = new Map();
  for (const [id, input] of inputs) {
    if ("mechanism" in input) throw new Error("Put the ground-truth mechanism in the labels file only");
    if (!input.attempts) {
      outcomes.set(id, "unverified");
      continue;
    }
    const normalized = buildEgressEvidence(input.attempts, input.entries, input.snapshot);
    const result = analyzeEgressReplay(input, normalized.payload);
    outcomes.set(id, result?.conclusion ?? "unverified");
  }

  const labels = await readCases(labelsPath);
  if (labels.size !== inputs.size || [...labels.keys()].some(id => !inputs.has(id))) {
    throw new Error("Evidence and labels must have the same case IDs");
  }
  let corroborated = 0, correct = 0, trueMechanism = 0, partial = 0, denied = 0;
  for (const [id, label] of labels) {
    if (!["autopilot_no_snat", "other"].includes(label.mechanism)) throw new Error("Unsupported responder label");
    if (label.mechanism === "autopilot_no_snat") trueMechanism++;
    if (outcomes.get(id) === "firewall_mismatch") partial++;
    if (outcomes.get(id) === "firewall_denied") denied++;
    if (outcomes.get(id) !== "policy_corroborated") continue;
    corroborated++;
    if (label.mechanism === "autopilot_no_snat") correct++;
  }
  console.log(JSON.stringify({
    cases: inputs.size, corroborated, correct, falseCorroborations: corroborated - correct,
    firewallMismatchOnly: partial, firewallDenialOnly: denied, unverified: inputs.size - corroborated - partial - denied,
    precision: corroborated ? correct / corroborated : null,
    coverage: corroborated / inputs.size,
    sensitivity: trueMechanism ? correct / trueMechanism : null,
  }, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
