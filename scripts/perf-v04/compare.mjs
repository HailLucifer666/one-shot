#!/usr/bin/env node
/**
 * scripts/perf-v04/compare.mjs — validate raw samples and produce summary.json + report.md.
 *
 * Fails (nonzero) on missing evidence, invalid measurements and accuracy loss.
 * Missed speed goals are reported separately and do not fail the run.
 *
 * Usage: node scripts/perf-v04/compare.mjs --run <run-dir> [--seed <n>]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function stats(values) {
  if (!values.length || !values.every((x) => Number.isFinite(x) && x >= 0)) {
    throw new Error("stats requires finite non-negative values");
  }
  const a = [...values].sort((x, y) => x - y);
  const n = a.length;
  return {
    n,
    median: Number(((a[(n - 1) >> 1] + a[n >> 1]) / 2).toFixed(3)),
    p95: Number(a[Math.ceil(n * 0.95) - 1].toFixed(3)),
    max: Number(a[n - 1].toFixed(3)),
    min: Number(a[0].toFixed(3)),
  };
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return function () {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapMedianRatio(pairs, seed, resamples = 10_000) {
  if (pairs.length === 0) return null;
  const rand = mulberry32(seed);
  const ratios = [];
  for (let b = 0; b < resamples; b++) {
    const base = [];
    const cand = [];
    for (let i = 0; i < pairs.length; i++) {
      const pick = pairs[Math.floor(rand() * pairs.length)];
      base.push(pick.base);
      cand.push(pick.cand);
    }
    const mb = stats(base).median;
    const mc = stats(cand).median;
    if (mc > 0) ratios.push(mb / mc);
  }
  if (ratios.length === 0) return null;
  ratios.sort((a, b) => a - b);
  const lo = ratios[Math.floor(0.025 * (ratios.length - 1))];
  const hi = ratios[Math.floor(0.975 * (ratios.length - 1))];
  return [Number(lo.toFixed(4)), Number(hi.toFixed(4))];
}

function readJsonl(file) {
  const text = fs.readFileSync(file, "utf-8");
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l, i) => {
    try {
      return JSON.parse(l);
    } catch (err) {
      throw new Error(`raw.jsonl line ${i + 1} is not JSON: ${err.message}`);
    }
  });
}

export function goalVerdict(ratio, ci, target) {
  if (!Number.isFinite(ratio)) return { status: "UNMEASURED", reason: "no ratio" };
  if (ratio < target) return { status: "TARGET MISSED", reason: "point ratio below target" };
  if (!ci) return { status: "TARGET MISSED", reason: "no bootstrap interval" };
  if (ci[0] <= 1) return { status: "TARGET MISSED", reason: "95% interval spans 1" };
  return { status: "TARGET MET", reason: null };
}

export function compareRun(runDir, { seedOverride = null } = {}) {
  const errors = [];
  const invalid = [];
  const accuracy = [];
  const missing = [];
  const warn = [];

  const configPath = path.join(runDir, "config.json");
  const rawPath = path.join(runDir, "raw.jsonl");
  const summaryPath = path.join(runDir, "run-summary.json");
  for (const f of [configPath, rawPath, summaryPath]) {
    if (!fs.existsSync(f)) throw new Error(`missing evidence: ${f}`);
  }
  const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  const seed = seedOverride ?? config.seed;
  const lab = path.resolve(runDir, "..", "..");
  const manifestPath = path.join(lab, "perf", "fixtures-manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`missing fixtures manifest: ${manifestPath}`);
  const manifestBytes = fs.readFileSync(manifestPath);
  if (sha256(manifestBytes) !== config.fixtureManifestSha256) {
    errors.push("fixtures-manifest.json changed since the run started");
  }
  const manifest = JSON.parse(manifestBytes.toString("utf-8"));
  const scenarioDefs = { ...manifest.scenarios.cheap, ...manifest.scenarios.full };
  const lines = readJsonl(rawPath);
  const runSummary = JSON.parse(fs.readFileSync(summaryPath, "utf-8"));

  if (runSummary.observations !== lines.length) {
    errors.push(`run-summary observations=${runSummary.observations} but raw has ${lines.length}`);
  }
  if (Array.isArray(runSummary.leakedProcesses) && runSummary.leakedProcesses.length > 0) {
    errors.push(`leaked processes recorded: ${JSON.stringify(runSummary.leakedProcesses)}`);
  }
  if (!config.instrumented && config.inheritedNodeOptions) {
    invalid.push(`timing run inherited NODE_OPTIONS=${config.inheritedNodeOptions}`);
  }
  if (config.mode === "diagnostic" && !config.instrumented) {
    invalid.push("diagnostic mode without instrumentation flag");
  }

  const declared = new Map(config.scenarios.map((s) => [s.id, s]));
  for (const [id, def] of declared) {
    const truth = scenarioDefs[id];
    if (!truth) { errors.push(`scenario ${id} is not declared in the fixture manifest`); continue; }
    if (def.samples !== truth.samples) {
      errors.push(`scenario ${id} sample count in config=${def.samples} but manifest=${truth.samples}`);
    }
    if (def.fixture !== truth.fixture) errors.push(`scenario ${id} fixture differs from manifest`);
    if (def.entry !== truth.entry) errors.push(`scenario ${id} entry differs from manifest`);
    if (JSON.stringify(def.args) !== JSON.stringify(truth.args)) errors.push(`scenario ${id} args differ from manifest`);
  }

  const seen = new Map();
  const byScenario = new Map();
  for (const line of lines) {
    const tags = [];
    const id = line.scenario;
    const def = declared.get(id);
    if (!def) { errors.push(`raw line references undeclared scenario ${id}`); continue; }
    const truth = scenarioDefs[id];
    if (line.runId !== config.runId) tags.push("runId mismatch");
    if (line.schema !== 1) tags.push("unsupported schema");
    if (line.fingerprints?.harnessSha256 !== config.harnessSha256) tags.push("harness hash mismatch");
    const expectedRuntime = line.arm === "base"
      ? config.runtimeFingerprints.base.sha256
      : config.runtimeFingerprints.candidate?.sha256;
    if (line.fingerprints?.runtimeSha256 !== expectedRuntime) tags.push("runtime hash mismatch");
    const fixture = def.fixture ? manifest.fixtures[def.fixture] : null;
    if (def.fixture) {
      if (line.fixture?.name !== def.fixture) tags.push("fixture name mismatch");
      if (line.fixture?.manifestSha256 !== fixture.manifestSha256) tags.push("fixture manifest hash mismatch");
      if (line.fixture?.treeHash !== fixture.treeHash) tags.push("fixture tree hash mismatch");
      if (line.fixture?.fileCount !== fixture.fileCount) tags.push("fixture file count mismatch");
    }
    if (!Number.isFinite(line.wallMs) || line.wallMs <= 0) tags.push("non-positive wall time");
    if (line.error !== null && line.error !== undefined) tags.push(`spawn error ${line.error}`);
    if (line.signal) tags.push(`signal ${line.signal}`);
    if (!Number.isInteger(line.exit)) tags.push("null/absent exit code");
    if (line.arm !== "base" && !(config.mode === "paired" && line.arm === "cand")) tags.push(`arm ${line.arm} not allowed in ${config.mode} mode`);
    if (!Number.isInteger(line.pair) || line.pair < 1 || line.pair > def.samples) tags.push("pair out of range");
    if (line.command?.entry !== truth.entry) tags.push("command entry differs from declared scenario");
    if (truth.entry !== "inproc" && JSON.stringify(line.command?.args) !== JSON.stringify(truth.args)) {
      tags.push("command args differ from declared scenario");
    }

    const key = `${id}/${line.pair}/${line.arm}`;
    if (seen.has(key)) tags.push(`duplicate sample ${key}`);
    seen.set(key, line);

    // Evidence hashes on disk.
    for (const [label, rel, expected] of [
      ["stdout", line.logs?.stdout, line.observed?.stdoutSha256],
      ["stderr", line.logs?.stderr, line.observed?.stderrSha256],
    ]) {
      if (!rel) { tags.push(`missing ${label} log path`); continue; }
      const full = path.join(runDir, rel);
      if (!fs.existsSync(full)) { missing.push(`${key}: ${label} log missing`); continue; }
      if (sha256(fs.readFileSync(full)) !== expected) tags.push(`${label} log hash mismatch`);
    }
    let receiptOnDisk = false;
    if (line.receipt) {
      const full = path.join(runDir, line.receipt.path);
      if (!fs.existsSync(full)) {
        missing.push(`${key}: receipt missing`);
      } else {
        receiptOnDisk = true;
        if (sha256(fs.readFileSync(full)) !== line.receipt.sha256) {
          tags.push("receipt hash mismatch");
        }
      }
    }

    const stdout = readIfExists(path.join(runDir, line.logs?.stdout || ""));
    const stderr = readIfExists(path.join(runDir, line.logs?.stderr || ""));

    if (line.exit !== truth.expected.exit) {
      tags.push(`exit ${line.exit} != expected ${truth.expected.exit}`);
    }
    if (truth.expected.stdoutRe && !new RegExp(truth.expected.stdoutRe).test(stdout)) {
      tags.push(`stdout does not match /${truth.expected.stdoutRe}/`);
    }
    if (truth.expected.stderrRe && !new RegExp(truth.expected.stderrRe).test(stderr)) {
      tags.push(`stderr does not match /${truth.expected.stderrRe}/`);
    }

    if (truth.kind === "verify") {
      if (!line.receipt || !receiptOnDisk) {
        tags.push("receipt missing for verify scenario");
      } else {
        const parsed = JSON.parse(fs.readFileSync(path.join(runDir, line.receipt.path), "utf-8"));
        const expectedChecks = truth.expected.checks;
        const actualChecks = Array.isArray(parsed.checks) ? parsed.checks.map((c) => [c.id, c.status]) : [];
        const status = parsed.status;
        if (status !== truth.expected.status) tags.push(`receipt status ${status} != expected ${truth.expected.status}`);
        if (parsed.treeHash !== fixture.treeHash) tags.push("receipt treeHash does not match independently computed tree hash");
        if (parsed.fileCount !== fixture.fileCount) tags.push(`receipt fileCount ${parsed.fileCount} != expected ${fixture.fileCount}`);
        if (typeof parsed.version !== "string" || !/^\d+\.\d+\.\d+$/.test(parsed.version)) tags.push("receipt version missing or malformed");
        const expectedIds = expectedChecks.map(([cid]) => cid);
        const actualIds = actualChecks.map(([cid]) => cid);
        for (const cid of expectedIds) if (!actualIds.includes(cid)) tags.push(`lost check: ${cid}`);
        for (const cid of actualIds) if (!expectedIds.includes(cid)) tags.push(`undeclared check: ${cid}`);
        const expectedSkips = new Set(expectedChecks.filter(([, s]) => s === "SKIPPED").map(([cid]) => cid));
        for (const [cid, cstatus] of actualChecks) {
          if (cstatus === "SKIPPED" && !expectedSkips.has(cid)) tags.push(`new skip: ${cid}`);
        }
        if (actualIds.join("|") !== expectedIds.join("|")) tags.push("check order or membership differs");
        for (let i = 0; i < Math.min(expectedChecks.length, actualChecks.length); i++) {
          if (expectedChecks[i][0] === actualChecks[i][0] && expectedChecks[i][1] !== actualChecks[i][1]) {
            tags.push(`swapped status on ${actualChecks[i][0]}: ${actualChecks[i][1]} != ${expectedChecks[i][1]}`);
          }
        }
        if (line.observed?.treeHash !== parsed.treeHash) tags.push("raw observed treeHash disagrees with receipt");
        if (line.observed?.status !== parsed.status) tags.push("raw observed status disagrees with receipt");
        if (JSON.stringify(line.observed?.checks) !== JSON.stringify(actualChecks)) tags.push("raw observed checks disagree with receipt");
      }
    }

    if (truth.kind === "check-receipt" || truth.kind === "hook") {
      if (truth.expected.receiptSha256 && line.receipt && line.receipt.sha256 !== truth.expected.receiptSha256) {
        tags.push("receipt bytes changed during a read-only scenario");
      }
      if (truth.kind === "hook" && line.receipt && truth.expected.receiptSha256 === undefined) {
        // stale/invalid hook scenarios: bytes must still be the prepared ones (hash recorded by the runner)
        if (!line.receipt.sha256) tags.push("receipt hash missing for hook scenario");
      }
    }

    if (truth.kind === "inproc") {
      if (!line.inproc) tags.push("missing in-process metrics");
      else {
        if (line.inproc.fileCount !== fixture.fileCount) tags.push("inproc fileCount mismatch");
        if (line.inproc.files !== fixture.fileCount) tags.push("inproc walk count mismatch");
        if (line.inproc.treeHash !== fixture.treeHash) tags.push("inproc treeHash mismatch");
      }
    }

    if (config.mode === "diagnostic" && line.probe === null) warn.push(`${key}: probe output missing`);

    if (tags.length > 0) {
      invalid.push({ sample: key, tags });
      accuracy.push({ scenario: id, pair: line.pair, arm: line.arm, tags });
    }
    if (!byScenario.has(id)) byScenario.set(id, { base: [], cand: [] });
    if (Number.isFinite(line.wallMs)) byScenario.get(id)[line.arm].push({ pair: line.pair, wallMs: line.wallMs, probe: line.probe });
  }

  // Pairing and counts.
  for (const [id, def] of declared) {
    const arms = config.mode === "paired" ? ["base", "cand"] : ["base"];
    for (const arm of arms) {
      for (let pair = 1; pair <= def.samples; pair++) {
        if (!seen.has(`${id}/${pair}/${arm}`)) missing.push(`${id}/${pair}/${arm}: sample missing`);
      }
    }
    if (config.mode === "paired") {
      const orders = { AB: 0, BA: 0 };
      for (let pair = 1; pair <= def.samples; pair++) {
        const b = seen.get(`${id}/${pair}/base`);
        const c = seen.get(`${id}/${pair}/cand`);
        if (b?.order === "AB" && c?.order === "AB") orders.AB++;
        else if (b?.order === "BA" && c?.order === "BA") orders.BA++;
        else missing.push(`${id}/${pair}: arm order not paired (base=${b?.order} cand=${c?.order})`);
      }
      if (Math.abs(orders.AB - orders.BA) > 1) errors.push(`${id}: arm order imbalance AB=${orders.AB} BA=${orders.BA}`);
    } else {
      for (let pair = 1; pair <= def.samples; pair++) {
        const b = seen.get(`${id}/${pair}/base`);
        if (b && b.order !== "A") errors.push(`${id}/${pair}: single-arm sample has order ${b.order}`);
      }
    }
  }

  const scenarios = {};
  for (const [id, buckets] of byScenario) {
    const truth = scenarioDefs[id];
    const baseWalls = buckets.base.map((b) => b.wallMs);
    const candWalls = buckets.cand.map((b) => b.wallMs);
    const entry = {
      n: baseWalls.length,
      base: baseWalls.length ? stats(baseWalls) : null,
      candidate: candWalls.length ? stats(candWalls) : null,
    };
    if (config.mode === "paired" && baseWalls.length && candWalls.length) {
      const pairs = [];
      const byPair = new Map();
      for (const b of buckets.base) byPair.set(b.pair, { ...(byPair.get(b.pair) || {}), base: b.wallMs });
      for (const c of buckets.cand) byPair.set(c.pair, { ...(byPair.get(c.pair) || {}), cand: c.wallMs });
      for (const v of byPair.values()) if (Number.isFinite(v.base) && Number.isFinite(v.cand)) pairs.push(v);
      entry.ratio = Number((entry.base.median / entry.candidate.median).toFixed(4));
      entry.timeSavedPct = Number((100 * (1 - entry.candidate.median / entry.base.median)).toFixed(2));
      entry.ci95 = bootstrapMedianRatio(pairs, seed);
      if (entry.ci95 === null) invalid.push({ sample: id, tags: ["no positive paired ratio available"] });
      entry.pairs = pairs.length;
    }
    const maxRss = (arm) => {
      const vals = buckets[arm].map((b) => b.probe?.maxRssKiB).filter((v) => Number.isFinite(v));
      return vals.length ? stats(vals).median : null;
    };
    if (config.mode === "diagnostic") {
      entry.probe = {
        baseMaxRssKiBMedian: maxRss("base"),
        candMaxRssKiBMedian: maxRss("cand"),
        scope: "per-process maxRSS for Node children only; non-Node children not counted",
      };
    }
    entry.expectedStatus = truth.expected.status || null;
    scenarios[id] = entry;
  }

  const goals = {};
  const goalDefs = manifest.scenarios.goals;
  const goalFor = (ids, kind) => {
    const results = {};
    for (const id of ids) {
      const s = scenarios[id];
      if (!s || !s.base || !s.candidate) { results[id] = { status: "UNMEASURED" }; continue; }
      const pct = Number((100 * (1 - s.candidate.median / s.base.median)).toFixed(2));
      const targetRatio = 1 / (1 - goalDefs.startupPercent / 100);
      const verdict = goalVerdict(s.ratio, s.ci95, targetRatio);
      results[id] = {
        baseMedian: s.base.median,
        candMedian: s.candidate.median,
        percentImprovement: pct,
        target: kind === "startup" ? goalDefs.startupPercent : null,
        status: kind === "startup" ? verdict.status : null,
        reason: kind === "startup" ? verdict.reason : null,
      };
    }
    return results;
  };
  goals.startup = config.mode === "paired" ? goalFor(["help-direct", "help-wrapped"], "startup") : { status: "UNMEASURED (baseline-only run)" };
  const v10k = scenarios["verify-10000"];
  goals.verify10000 = config.mode === "paired" && v10k?.ratio !== undefined
    ? (() => {
      const verdict = goalVerdict(v10k.ratio, v10k.ci95, goalDefs.verify10000Speedup);
      return {
        baseMedian: v10k.base.median,
        candMedian: v10k.candidate.median,
        speedup: v10k.ratio,
        target: goalDefs.verify10000Speedup,
        status: verdict.status,
        reason: verdict.reason,
        ci95: v10k.ci95,
        note: "claims a win only when the seeded 95% paired bootstrap interval excludes 1",
      };
    })()
    : { status: "UNMEASURED (baseline-only run)" };
  goals.liveEndToEnd = {
    status: "UNPROVEN",
    reason: "no live AI evaluation was authorized or executed; local server scenario is only a proxy and cannot establish the live target",
    target: goalDefs.liveEndToEndPercent,
  };

  const timingUsable = config.mode !== "diagnostic";
  const summary = {
    schema: 1,
    runId: config.runId,
    mode: config.mode,
    seed,
    generatedUtc: new Date().toISOString(),
    config,
    validation: {
      ok: errors.length === 0 && invalid.length === 0 && missing.length === 0 && accuracy.length === 0,
      errors,
      invalid,
      missing,
      accuracyFailures: accuracy,
      warnings: warn,
      timingUsable,
    },
    scenarios,
    goals,
    totals: {
      observations: lines.length,
      expectedObservations: Array.from(declared.values()).reduce(
        (n, s) => n + s.samples * (config.mode === "paired" ? 2 : 1), 0),
    },
  };
  fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf-8");
  fs.writeFileSync(path.join(runDir, "report.md"), renderReport(summary), "utf-8");

  let exitCode = 0;
  if (errors.length || invalid.length || missing.length) exitCode = 2;
  return { summary, exitCode };
}

function readIfExists(file) {
  try { return fs.readFileSync(file, "utf-8"); } catch { return ""; }
}

function renderReport(s) {
  const out = [];
  out.push(`# one-shot v0.4 benchmark — ${s.runId}`);
  out.push("");
  out.push(`Mode: **${s.mode}** · seed ${s.seed} · observations ${s.totals.observations}/${s.totals.expectedObservations} · timing usable: ${s.validation.timingUsable}`);
  out.push("");
  const v = s.validation;
  out.push(`## Validation: ${v.ok ? "PASS" : "FAIL"}`);
  out.push("");
  if (!v.ok) {
    for (const e of v.errors) out.push(`- ERROR: ${e}`);
    for (const e of v.invalid) out.push(`- INVALID: ${e.sample ? `${e.sample} — ` : ""}${e.tags.join("; ")}`);
    for (const e of v.missing) out.push(`- MISSING: ${e}`);
  } else {
    out.push("Every raw sample is paired, digest-checked against its receipt/log artifact, and matches the independently declared expected verdict.");
  }
  out.push("");
  out.push("| Scenario | N | Base median ms | Base p95 | Cand median ms | Cand p95 | Speedup | Saved % | 95% CI (ratio) |");
  out.push("|---|---|---|---|---|---|---|---|---|");
  for (const [id, sc] of Object.entries(s.scenarios)) {
    out.push(`| ${id} | ${sc.n} | ${sc.base ? sc.base.median : "—"} | ${sc.base ? sc.base.p95 : "—"} | ${sc.candidate ? sc.candidate.median : "—"} | ${sc.candidate ? sc.candidate.p95 : "—"} | ${sc.ratio ?? "—"} | ${sc.timeSavedPct ?? "—"} | ${sc.ci95 ? `[${sc.ci95[0]}, ${sc.ci95[1]}]` : "—"} |`);
  }
  out.push("");
  out.push("## Goals (targets are fixed; misses are reported, not redefined)");
  out.push("");
  out.push("```json");
  out.push(JSON.stringify(s.goals, null, 2));
  out.push("```");
  out.push("");
  out.push("Speedup = baseline median / candidate median. Time saved = 100 × (1 − candidate/baseline). A 2x speedup saves 50% of elapsed time.");
  out.push("");
  out.push("A win is only claimed when the seeded 95% paired bootstrap interval excludes 1.");
  return out.join("\n") + "\n";
}

async function main() {
  const args = process.argv.slice(2);
  let runDir = null;
  let seed = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--run") runDir = path.resolve(args[++i]);
    else if (args[i] === "--seed") seed = Number(args[++i]);
    else throw new Error(`unknown argument: ${args[i]}`);
  }
  if (!runDir) throw new Error("--run is required");
  const { summary, exitCode } = compareRun(runDir, { seedOverride: seed });
  console.log(`validation: ${summary.validation.ok ? "PASS" : "FAIL"}`);
  for (const [id, sc] of Object.entries(summary.scenarios)) {
    console.log(`${id.padEnd(22)} n=${sc.n} base=${sc.base?.median ?? "—"} cand=${sc.candidate?.median ?? "—"} ratio=${sc.ratio ?? "—"} saved=${sc.timeSavedPct ?? "—"}%`);
  }
  console.log(`goals: ${JSON.stringify(summary.goals)}`);
  process.exitCode = exitCode;
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 2;
  });
}
