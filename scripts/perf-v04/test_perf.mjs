/**
 * scripts/perf-v04/test_perf.mjs — proves the comparator rejects bad evidence.
 * Every case builds a synthetic run directory, then sabotages exactly one property.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { compareRun, goalVerdict } from "./compare.mjs";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

const CHECKS = [
  ["contract-parse", "PASS"],
  ["env-gitignore", "PASS"],
  ["secrets-scan", "PASS"],
  ["placeholders-scan", "PASS"],
];

function receiptObject(treeHash = "a".repeat(64)) {
  return {
    version: "0.4.0",
    status: "PASS",
    timestamp: "2026-12-12T00:00:00.000Z",
    projectDir: "C:/fixture",
    treeHash,
    fileCount: 10,
    summary: { pass: CHECKS.length, fail: 0, skipped: 0 },
    checks: CHECKS.map(([id, status]) => ({ id, status, detail: `${id} detail` })),
  };
}

function buildSyntheticRun({ mode = "baseline", seed = 404, wallsBase = [100, 110], wallsCand = null, variant = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-compare-"));
  const lab = path.join(tmp, "lab");
  const runDir = path.join(lab, "runs", "synthetic-1");
  fs.mkdirSync(path.join(lab, "perf"), { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const fixture = { fileCount: 10, treeHash: "a".repeat(64), manifestSha256: "f".repeat(64), files: [], metadataBytes: 0 };
  const scenario = {
    id: "verify-10",
    kind: "verify",
    entry: "verify",
    args: ["--dir", "{fixture}", "--skip-browser"],
    fixture: "clean-10",
    samples: wallsBase.length,
    warmup: false,
    expected: { exit: 0, status: "PASS", checks: CHECKS, treeHash: fixture.treeHash, fileCount: 10 },
  };
  const manifest = {
    schema: 1,
    fixtures: { "clean-10": fixture },
    scenarios: {
      cheap: {},
      full: { "verify-10": scenario },
      goals: { startupPercent: 35, verify10000Speedup: 2, liveEndToEndPercent: 25 },
    },
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(path.join(lab, "perf", "fixtures-manifest.json"), manifestBytes);

  const config = {
    schema: 1,
    runId: "synthetic-1",
    mode,
    seed,
    startedUtc: "2026-12-12T00:00:00.000Z",
    lab,
    base: path.join(lab, "base"),
    candidate: mode === "paired" ? path.join(lab, "candidate") : null,
    runtimeFingerprints: {
      base: { files: 14, sha256: "r".repeat(64) },
      candidate: mode === "paired" ? { files: 14, sha256: "c".repeat(64) } : null,
    },
    harnessSha256: "h".repeat(64),
    fixtureManifest: "perf/fixtures-manifest.json",
    fixtureManifestSha256: sha256(manifestBytes),
    scenarios: [{
      id: "verify-10", fixture: "clean-10", samples: scenario.samples, warmup: false,
      entry: "verify", args: scenario.args, kind: "verify",
    }],
    instrumented: false,
    inheritedNodeOptions: null,
    versions: { node: "v24.18.0", platform: "win32-x64", execPath: "node" },
  };
  fs.writeFileSync(path.join(runDir, "config.json"), JSON.stringify(config, null, 2) + "\n");

  const lines = [];
  const receipts = new Map();
  const arms = mode === "paired" ? ["base", "cand"] : ["base"];
  for (let pair = 1; pair <= wallsBase.length; pair++) {
    const order = mode === "paired" ? (pair % 2 === 1 ? ["base", "cand"] : ["cand", "base"]) : ["base"];
    for (const arm of order) {
      const wallMs = arm === "base" ? wallsBase[pair - 1] : wallsCand[pair - 1];
      const receiptRel = `raw/receipts/verify-10/${pair}-${arm}.json`;
      const stdoutRel = `raw/logs/verify-10/${pair}-${arm}.out.txt`;
      const stderrRel = `raw/logs/verify-10/${pair}-${arm}.err.txt`;
      const receipt = receiptObject();
      receipts.set(receiptRel, receipt);
      const stdout = CHECKS.map(([id, status]) => `${status.padEnd(7)} ${id}: detail`).join("\n") + "\nGATE: PASS\n";
      const stderr = "";
      lines.push({
        schema: 1,
        runId: "synthetic-1",
        scenario: "verify-10",
        pair,
        arm,
        order: order.map((a) => (a === "base" ? "A" : "B")).join(""),
        startedUtc: "2026-12-12T00:00:00.000Z",
        finishedUtc: "2026-12-12T00:00:00.100Z",
        wallMs,
        exit: 0,
        signal: null,
        error: null,
        fixture: { name: "clean-10", manifestSha256: fixture.manifestSha256, treeHash: fixture.treeHash, fileCount: 10 },
        command: { entry: "verify", args: scenario.args },
        fingerprints: {
          harnessSha256: config.harnessSha256,
          runtimeSha256: arm === "base" ? config.runtimeFingerprints.base.sha256 : config.runtimeFingerprints.candidate.sha256,
          node: "v24.18.0",
        },
        observed: {
          exit: 0,
          status: receipt.status,
          checks: receipt.checks.map((c) => [c.id, c.status]),
          treeHash: receipt.treeHash,
          fileCount: receipt.fileCount,
          stdoutSha256: sha256(Buffer.from(stdout)),
          stderrSha256: sha256(Buffer.from(stderr)),
          stdoutBytes: Buffer.byteLength(stdout),
          stderrBytes: 0,
        },
        receipt: { path: receiptRel, sha256: sha256(Buffer.from(JSON.stringify(receipt, null, 2) + "\n")) },
        inproc: null,
        probe: null,
        logs: { stdout: stdoutRel, stderr: stderrRel },
        _stdout: stdout,
        _stderr: stderr,
      });
    }
  }

  const rawPath = path.join(runDir, "raw.jsonl");
  const writeRaw = () => {
    fs.writeFileSync(rawPath, lines.map(({ _stdout, _stderr, ...rest }) => JSON.stringify(rest)).join("\n") + "\n");
    fs.writeFileSync(path.join(runDir, "run-summary.json"), JSON.stringify({
      schema: 1, runId: "synthetic-1", mode, seed,
      startedUtc: "2026-12-12T00:00:00.000Z", finishedUtc: "2026-12-12T00:01:00.000Z",
      wallSeconds: 60, observations: lines.length,
      scenarios: [{ id: "verify-10", samples: wallsBase.length, arms: arms.length, observations: lines.length }],
      leakedProcesses: [], raw: "raw.jsonl",
    }, null, 2) + "\n");
  };

  for (const [rel, receipt] of receipts) {
    const full = path.join(runDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(receipt, null, 2) + "\n");
  }
  for (const line of lines) {
    const outFull = path.join(runDir, line.logs.stdout);
    fs.mkdirSync(path.dirname(outFull), { recursive: true });
    fs.writeFileSync(outFull, line._stdout);
    fs.writeFileSync(path.join(runDir, line.logs.stderr), line._stderr);
  }
  writeRaw();

  const ctx = {
    runDir, lines, config, manifest, receipts, rawPath, writeRaw,
    receiptFile: (pair, arm) => path.join(runDir, `raw/receipts/verify-10/${pair}-${arm}.json`),
    mutateReceipt: (pair, arm, fn) => {
      const file = path.join(runDir, `raw/receipts/verify-10/${pair}-${arm}.json`);
      const obj = JSON.parse(fs.readFileSync(file, "utf-8"));
      fn(obj);
      const text = JSON.stringify(obj, null, 2) + "\n";
      fs.writeFileSync(file, text);
      const line = lines.find((l) => l.pair === pair && l.arm === arm);
      line.receipt.sha256 = sha256(Buffer.from(text));
      line.observed.status = obj.status;
      line.observed.checks = obj.checks.map((c) => [c.id, c.status]);
      line.observed.treeHash = obj.treeHash;
      line.observed.fileCount = obj.fileCount;
    },
  };
  if (variant) variant(ctx);
  writeRaw();
  return { tmp, lab, runDir };
}

function cleanup(tmp) {
  fs.rmSync(tmp, { recursive: true, force: true });
}

test("valid synthetic baseline run passes validation", () => {
  const { tmp, runDir } = buildSyntheticRun();
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 0, JSON.stringify(summary.validation, null, 2));
    assert.equal(summary.validation.ok, true);
    assert.equal(summary.scenarios["verify-10"].n, 2);
  } finally {
    cleanup(tmp);
  }
});

test("rejects a dropped sample", () => {
  const { tmp, runDir } = buildSyntheticRun({ variant: (ctx) => { ctx.lines.pop(); } });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.missing.some((m) => m.includes("2/base")), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("rejects a duplicated sample", () => {
  const { tmp, runDir } = buildSyntheticRun({ variant: (ctx) => { ctx.lines.push({ ...ctx.lines[0] }); } });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.invalid.some((v) => v.tags.some((t) => t.includes("duplicate"))), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("rejects a fabricated success whose receipt is missing", () => {
  const { tmp, runDir } = buildSyntheticRun({
    variant: (ctx) => { fs.rmSync(ctx.receiptFile(1, "base")); },
  });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.missing.some((m) => m.includes("receipt missing")), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("rejects a wrong tree hash in the receipt", () => {
  const { tmp, runDir } = buildSyntheticRun({
    variant: (ctx) => { ctx.mutateReceipt(1, "base", (r) => { r.treeHash = "b".repeat(64); }); },
  });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.invalid.some((v) => v.tags.some((t) => t.includes("treeHash"))), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("rejects swapped check statuses", () => {
  const { tmp, runDir } = buildSyntheticRun({
    variant: (ctx) => {
      ctx.mutateReceipt(1, "base", (r) => {
        r.checks[0].status = "FAIL";
        r.checks[1].status = "PASS";
      });
    },
  });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.invalid.some((v) => v.tags.some((t) => t.includes("swapped status"))), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("rejects a new skip", () => {
  const { tmp, runDir } = buildSyntheticRun({
    variant: (ctx) => {
      ctx.mutateReceipt(1, "base", (r) => {
        r.checks.push({ id: "browser-console", status: "SKIPPED", detail: "skipped for speed" });
      });
    },
  });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.invalid.some((v) => v.tags.some((t) => t.includes("new skip") || t.includes("undeclared check"))), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("rejects lost criteria", () => {
  const { tmp, runDir } = buildSyntheticRun({
    variant: (ctx) => {
      ctx.mutateReceipt(1, "base", (r) => {
        r.checks = r.checks.filter((c) => c.id !== "env-gitignore");
      });
    },
  });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.invalid.some((v) => v.tags.some((t) => t.includes("lost check"))), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("paired mode computes ratio direction, including a deliberately slower candidate", () => {
  const faster = buildSyntheticRun({ mode: "paired", wallsBase: [200, 220], wallsCand: [100, 110] });
  try {
    const { summary, exitCode } = compareRun(faster.runDir);
    assert.equal(exitCode, 0, JSON.stringify(summary.validation, null, 2));
    assert.ok(summary.scenarios["verify-10"].ratio > 1, JSON.stringify(summary.scenarios["verify-10"]));
    assert.ok(summary.scenarios["verify-10"].timeSavedPct > 0);
  } finally {
    cleanup(faster.tmp);
  }

  const slower = buildSyntheticRun({ mode: "paired", wallsBase: [100, 110], wallsCand: [200, 220] });
  try {
    const { summary, exitCode } = compareRun(slower.runDir);
    assert.equal(exitCode, 0, JSON.stringify(summary.validation, null, 2));
    assert.ok(summary.scenarios["verify-10"].ratio < 1, JSON.stringify(summary.scenarios["verify-10"]));
    assert.ok(summary.scenarios["verify-10"].timeSavedPct < 0);
  } finally {
    cleanup(slower.tmp);
  }
});

test("rejects unpaired arm ordering", () => {
  const { tmp, runDir } = buildSyntheticRun({
    mode: "paired",
    wallsCand: [100, 110],
    variant: (ctx) => {
      for (const line of ctx.lines) line.order = "AB";
    },
  });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.errors.some((e) => e.includes("arm order imbalance")), JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

// ---------------------------------------------------------------------------
// Audit follow-up (2026-12-13): comparator and diagnostic-mode hardening.
// ---------------------------------------------------------------------------

test("AUDIT: zero-duration samples are rejected as impossible evidence", () => {
  const { tmp, runDir } = buildSyntheticRun({ mode: "paired", wallsBase: [100, 110], wallsCand: [0, 100] });
  try {
    const { summary, exitCode } = compareRun(runDir);
    assert.equal(exitCode, 2);
    assert.ok(summary.validation.invalid.some((v) => v.tags.some((t) => t.includes("non-positive"))),
      JSON.stringify(summary.validation));
  } finally {
    cleanup(tmp);
  }
});

test("AUDIT: a goal is met only when the bootstrap interval excludes 1", () => {
  assert.equal(goalVerdict(2.5, [1.2, 3.0], 2).status, "TARGET MET");
  assert.equal(goalVerdict(2.5, [0.9, 3.0], 2).status, "TARGET MISSED");
  assert.match(goalVerdict(2.5, [0.9, 3.0], 2).reason, /spans 1/);
  assert.equal(goalVerdict(1.5, [1.1, 2.0], 2).status, "TARGET MISSED");
  assert.equal(goalVerdict(2.5, null, 2).status, "TARGET MISSED");
});

test("AUDIT: diagnostic preload writes a probe and counts child launches", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "perf-preload-"));
  const probePath = path.join(tmp, "probe.json");
  const preloadUrl = pathToFileURL(path.resolve("scripts", "perf-v04", "preload.mjs")).href;
  const child = spawnSync(process.execPath, ["-e",
    "const {spawnSync}=require('node:child_process');spawnSync(process.execPath,['-e','0']);"],
  {
    encoding: "utf-8",
    timeout: 60_000,
    env: { ...process.env, PERF_PROBE_OUT: probePath, NODE_OPTIONS: `--import ${preloadUrl}` },
  });
  try {
    assert.equal(child.status, 0, child.stderr);
    assert.ok(fs.existsSync(probePath), "probe file must be written");
    const probe = JSON.parse(fs.readFileSync(probePath, "utf-8"));
    assert.equal(probe.counters.spawnSync, 1, JSON.stringify(probe.counters));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
