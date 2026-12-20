import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { analyzeEgressReplay } from "./gke-egress-replay.mjs";
import { collectEgressEvidence } from "./collect-gke-egress.mjs";
import { rawGkeEgressFixture, sharedVpcEgressFixture } from "./fixtures/gke-egress.mjs";
import { buildEgressEvidence } from "./gke-egress-evidence.mjs";

const cases = [
  ["one destination in the pre-failure policy", "policy_corroborated", () => {}],
  ["rendered ranges contain multiple allowed networks", "policy_corroborated", f => {
    f.entries[1].jsonPayload.rule_details.source_range.push("10.20.0.0/24");
  }],
  ["unrelated destination before the legitimate matching CIDR", "policy_corroborated", f => {
    f.snapshot.policies[0].spec.destinations.unshift({ cidr: "203.0.113.0/24" });
  }],
  ["legacy receiver name field", "policy_corroborated", f => {
    for (const { jsonPayload: { instance } } of f.entries) {
      instance.instance_name = instance.vm_name;
      delete instance.vm_name;
    }
  }],
  ["conflicting modern and legacy receiver names", "unverified", f => {
    f.entries[0].jsonPayload.instance.instance_name = "other-instance";
  }],
  ["duplicate firewall delivery", "policy_corroborated", f => f.entries.push(structuredClone(f.entries[0]))],
  ["policy missing", "firewall_mismatch", f => { f.snapshot = undefined; }],
  ["stale policy", "firewall_mismatch", f => { f.snapshot.capturedAt = new Date(Date.parse(f.attempts.failed.at) - 301000).toISOString(); }],
  ["policy only observed after the failure", "firewall_mismatch", f => { f.snapshot.capturedAt = f.attempts.control.at; }],
  ["policy from a different cluster", "firewall_mismatch", f => { f.snapshot.cluster = "out-of-scope"; }],
  ["unrelated NoSNAT destination", "firewall_mismatch", f => { f.snapshot.policies[0].spec.destinations[0].cidr = "203.0.113.0/24"; }],
  ["DNS failure without destination firewall events", "unverified", f => {
    f.entries = [];
    f.applicationError = "payments lookup returned NXDOMAIN";
  }],
  ["no destination deny record after a pre-firewall drop", "unverified", f => { f.entries.shift(); }],
  ["routing timeout with no denied flow", "unverified", f => { f.entries[0].jsonPayload.connection.dest_ip = "198.51.100.24"; }],
  ["unrelated destination firewall", "unverified", f => { f.entries[0].jsonPayload.instance.vm_name = "other-instance"; }],
  ["source port mismatch", "unverified", f => { f.entries[0].jsonPayload.connection.src_port++; }],
  ["contradictory allow and deny records", "unverified", f => {
    const other = structuredClone(f.entries[0]);
    other.jsonPayload.disposition = "ALLOWED";
    other.jsonPayload.rule_details.action = "ALLOW";
    f.entries.push(other);
  }],
  ["approved source range also includes Pod address", "unverified", f => {
    f.entries[1].jsonPayload.rule_details.source_range.push("10.52.0.0/16");
  }],
  ["trace matches while actual dependency span differs", "unverified", f => {
    f.attempts.failed.spanId = "1100110011001100";
  }],
  ["scope comes from ordinary OTLP rather than the trusted route", "unverified", f => { f.trusted = false; }],
];

test("Autopilot blind replays score the policy mechanism separately from partial evidence", t => {
  let correct = 0;
  let supported = 0;
  let verified = 0;
  let mismatches = 0;
  for (const [label, expected, arrange] of cases) {
    const fixture = rawGkeEgressFixture();
    arrange(fixture);
    const { payload } = buildEgressEvidence(fixture.attempts, fixture.entries, fixture.snapshot);
    const result = analyzeEgressReplay(fixture, payload, fixture.trusted !== false);
    const actual = result?.conclusion ?? "unverified";
    assert.equal(actual, expected, label);
    if (fixture.applicationError) assert.equal(result?.cause, "Dependency DNS resolution failure");
    if (expected === "policy_corroborated") supported++;
    if (actual === "policy_corroborated") {
      verified++;
      if (actual === expected) correct++;
      assert.equal(result.initiatingChange, "Unverified", label);
    }
    if (actual === "firewall_mismatch") mismatches++;
  }
  t.diagnostic(JSON.stringify({
    scenarios: cases.length, policyPrecision: `${correct}/${verified}`, coverage: `${verified}/${cases.length}`,
    supportedPolicyRecall: `${correct}/${supported}`, firewallMismatchOnly: mismatches,
    unverified: cases.length - verified - mismatches,
  }));
});

test("rejects incompatible workloads and unbounded provider results", () => {
  const fixture = rawGkeEgressFixture();
  assert.throws(() => buildEgressEvidence(fixture.attempts, Array(201).fill(fixture.entries[0]), fixture.snapshot), /bounds/);
  fixture.attempts.control.podUid = "changed-pod";
  assert.throws(() => buildEgressEvidence(fixture.attempts, fixture.entries, fixture.snapshot), /comparable/);
});

test("held-out evaluator includes missing evidence in its coverage denominator", async t => {
  const temp = await mkdtemp(join(tmpdir(), "signaldeck-egress-score-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const evidence = join(temp, "observations.json");
  const labels = join(temp, "labels.json");
  await writeFile(evidence, JSON.stringify([{ id: "with-observations", ...rawGkeEgressFixture() }, { id: "missing-observations" }]));
  await writeFile(labels, JSON.stringify([
    { id: "with-observations", mechanism: "autopilot_no_snat" },
    { id: "missing-observations", mechanism: "autopilot_no_snat" },
  ]));
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "scripts/evaluate-gke-egress.mjs", evidence, labels,
  ]);
  assert.deepEqual(JSON.parse(stdout), {
    cases: 2, corroborated: 1, correct: 1, falseCorroborations: 0,
    firewallMismatchOnly: 0, firewallDenialOnly: 0, unverified: 1, precision: 1, coverage: 0.5, sensitivity: 0.5,
  });
});


test("a passive match verifies a destination firewall denial and preserves the unknowns", () => {
  const fixture = rawGkeEgressFixture();
  delete fixture.attempts.control;
  const result = buildEgressEvidence(fixture.attempts, fixture.entries, fixture.snapshot);
  assert.equal(result.status, "firewall_denied");
  const finding = analyzeEgressReplay(fixture, result.payload);
  assert.equal(finding.conclusion, "firewall_denied");
  assert.equal(finding.evidence.length, 3);
  assert.ok(finding.evidence.some(record => record.upstreamRef === "gcp-firewall:fixture-project:fixture-firewall-deny"));
  assert.equal(finding.networkComparison, undefined);
  assert.equal(finding.initiatingChange, "Unverified");
  assert.equal(analyzeEgressReplay(fixture, result.payload, false), null);

  const conflicting = structuredClone(fixture.entries[0]);
  conflicting.jsonPayload.disposition = "ALLOWED";
  conflicting.jsonPayload.rule_details.action = "ALLOW";
  assert.equal(buildEgressEvidence(fixture.attempts, [...fixture.entries, conflicting], fixture.snapshot).payload, null);
  fixture.attempts.failed.spanId = "1100110011001100";
  const wrongSpan = buildEgressEvidence(fixture.attempts, fixture.entries, fixture.snapshot);
  assert.equal(analyzeEgressReplay(fixture, wrongSpan.payload), null);
});

test("collects a Shared VPC decision in the host project and verifies both workload identities", async () => {
  const fixture = sharedVpcEgressFixture();
  const { attempts, vpc } = fixture;
  const { receiver, workload, failed } = attempts;
  const network = `projects/${vpc.project}/global/networks/${vpc.name}`;
  let clusterUid = failed.cluster;
  let destinationNetwork = network;
  let allowHostRead = true;
  let logQueries = 0;
  const readGcloud = (args, operation) => {
    if (operation === "Workload cluster read") {
      assert.deepEqual(args.slice(0, 6), [
        "container", "clusters", "describe", workload.cluster, "--project=" + workload.project, "--location=" + workload.location,
      ]);
      return JSON.stringify({ id: clusterUid, networkConfig: { network } });
    }
    if (operation === "Destination VM read") {
      assert.deepEqual(args.slice(0, 6), [
        "compute", "instances", "describe", receiver.instance, "--project=" + receiver.project, "--zone=" + receiver.zone,
      ]);
      return JSON.stringify({
        name: receiver.instance, zone: `projects/${receiver.project}/zones/${receiver.zone}`,
        networkInterfaces: [{
          networkIP: failed.destIp,
          network: "https://www.googleapis.com/compute/v1/" + destinationNetwork,
          subnetwork: `projects/${vpc.project}/regions/us-central1/subnetworks/${vpc.subnet}`,
        }],
      });
    }
    assert.equal(operation, "Destination firewall log read");
    logQueries++;
    assert.equal(args[3], "--project=" + vpc.project);
    assert.ok(args[2].includes(`logName="${fixture.entries[0].logName}"`));
    assert.ok(args[2].includes(`jsonPayload.instance.project_id="${receiver.project}"`));
    assert.ok(args[2].includes(`jsonPayload.vpc.project_id="${vpc.project}"`));
    assert.ok(args[2].includes(`jsonPayload.vpc.subnetwork_name="${vpc.subnet}"`));
    if (!allowHostRead) throw new Error("Destination firewall log read failed. Check SDK authentication and scoped read permissions.");
    return JSON.stringify(fixture.entries);
  };

  const result = await collectEgressEvidence(attempts, fixture.snapshot, readGcloud);
  assert.equal(result.status, "policy_observed");
  const finding = analyzeEgressReplay(fixture, result.payload);
  assert.equal(finding.conclusion, "policy_corroborated");
  assert.deepEqual(finding.sharedVpc, { workloadProject: workload.project, hostProject: vpc.project,
    network: vpc.name, destinationProject: receiver.project });
  assert.ok(finding.evidence.some(row => row.upstreamRef === `gcp-firewall:${vpc.project}:fixture-firewall-deny`));

  const { payload } = await collectEgressEvidence({ ...attempts, control: undefined }, undefined, readGcloud);
  const wrongScope = structuredClone(payload);
  wrongScope.resourceLogs[0].scopeLogs[0].logRecords.at(-1).attributes
    .find(attribute => attribute.key === "gcp.network.host_project").value.stringValue = "other-host";
  assert.equal(analyzeEgressReplay(fixture, wrongScope), null);

  allowHostRead = false;
  await assert.rejects(collectEgressEvidence(attempts, fixture.snapshot, readGcloud), /firewall log read failed/);
  destinationNetwork = `projects/other-host/global/networks/${vpc.name}`;
  await assert.rejects(collectEgressEvidence(attempts, fixture.snapshot, readGcloud), /destination interface/);
  destinationNetwork = network;
  clusterUid = "unrelated-cluster";
  await assert.rejects(collectEgressEvidence(attempts, fixture.snapshot, readGcloud), /probe's cluster/);
  assert.equal(logQueries, 3, "Invalid topology must stop before reading a firewall log");
});

test("rejects a firewall record copied from another VPC with the same TCP tuple", () => {
  const { attempts, entries, vpc } = sharedVpcEgressFixture();
  const input = { ...attempts, receiver: { ...attempts.receiver, vpc }, control: undefined };
  for (const field of ["logName", "instance", "vpc"]) {
    const deny = structuredClone(entries[0]);
    if (field === "logName") deny.logName = deny.logName.replace(vpc.project, "other-log-project");
    if (field === "instance") deny.jsonPayload.instance.project_id = "other-destination";
    if (field === "vpc") deny.jsonPayload.vpc.vpc_name = "other-network";
    assert.deepEqual(buildEgressEvidence(input, [deny]), { status: "missing_firewall_deny", payload: null }, field);
  }
});
