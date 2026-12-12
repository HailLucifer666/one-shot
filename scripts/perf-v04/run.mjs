#!/usr/bin/env node
/**
 * scripts/perf-v04/run.mjs — sampling runner for the one-shot v0.4 benchmark.
 *
 * Modes:
 *   baseline    — measure one immutable runtime export (the frozen baseline)
 *   paired      — alternate AB/BA between --base and --candidate on identical fixtures
 *   diagnostic  — instrumented run (NODE_OPTIONS preload); never a timing reference
 *
 * Every observation gets a fresh fixture copy (unless the scenario declares a
 * warm-up series), is executed sequentially, and writes one JSON line to
 * raw.jsonl plus its receipt/log artifacts. Fixture preparation and validation
 * stay outside the clock.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { manifestOf, sizeManifestOf } from "./fixtures.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const HARNESS_FILES = ["fixtures.mjs", "inproc.mjs", "preload.mjs", "run.mjs", "compare.mjs", "test_perf.mjs"];
const RUNTIME_ROOTS = ["package.json", "bin", "one-shot", "install.sh"];

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function listFiles(root, rel, out) {
  const full = path.join(root, rel);
  if (!fs.existsSync(full)) return;
  const st = fs.statSync(full);
  if (st.isFile()) { out.push(rel); return; }
  for (const entry of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    listFiles(root, path.join(rel, entry.name), out);
  }
}

function runtimeFingerprint(runtimeDir) {
  const files = [];
  for (const root of RUNTIME_ROOTS) listFiles(runtimeDir, root, files);
  const hash = crypto.createHash("sha256");
  for (const rel of files.sort()) {
    hash.update(`${rel.replace(/\\/g, "/")}\0${sha256(fs.readFileSync(path.join(runtimeDir, rel)))}\n`);
  }
  return { files: files.length, sha256: hash.digest("hex") };
}

function harnessFingerprint() {
  const hash = crypto.createHash("sha256");
  for (const name of HARNESS_FILES) {
    const full = path.join(__dirname, name);
    if (!fs.existsSync(full)) { hash.update(`${name}\0missing\n`); continue; }
    hash.update(`${name}\0${sha256(fs.readFileSync(full))}\n`);
  }
  return hash.digest("hex");
}

function assertNoOverlap(runDir, others) {
  for (const [label, dir] of others) {
    if (!dir) continue;
    const a = path.resolve(runDir);
    const b = path.resolve(dir);
    const inside = (x, y) => x === y || x.startsWith(y + path.sep);
    if (inside(a, b) || inside(b, a)) throw new Error(`run directory overlaps ${label}: ${a} vs ${b}`);
  }
}

function runSample(entry, args, cwd, { timeout, env, stdinClosed }) {
  const startedUtc = new Date().toISOString();
  const start = performance.now();
  const p = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    stdio: [stdinClosed ? "ignore" : "pipe", "pipe", "pipe"],
    input: stdinClosed ? undefined : "",
    env,
  });
  const wallMs = performance.now() - start;
  return {
    startedUtc,
    finishedUtc: new Date().toISOString(),
    wallMs,
    exit: p.status,
    signal: p.signal,
    error: p.error?.code ?? null,
    stdout: p.stdout || "",
    stderr: p.stderr || "",
  };
}

function parseArgs(argv) {
  const opts = {
    base: null, candidate: null, lab: null, seed: 404, mode: "baseline",
    scenarios: null, keep: false, timeout: 180_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") opts.base = path.resolve(argv[++i]);
    else if (a === "--candidate") opts.candidate = path.resolve(argv[++i]);
    else if (a === "--lab") opts.lab = path.resolve(argv[++i]);
    else if (a === "--seed") opts.seed = Number(argv[++i]);
    else if (a === "--mode") opts.mode = argv[++i];
    else if (a === "--scenarios") opts.scenarios = argv[++i].split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--keep") opts.keep = true;
    else if (a === "--timeout") opts.timeout = Number(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!["baseline", "paired", "diagnostic"].includes(opts.mode)) throw new Error(`invalid --mode ${opts.mode}`);
  if (!opts.base) throw new Error("--base is required");
  if (!opts.lab) throw new Error("--lab is required");
  if (opts.mode === "paired" && !opts.candidate) throw new Error("--mode paired requires --candidate");
  if (!Number.isFinite(opts.seed)) throw new Error("--seed must be numeric");
  return opts;
}

function loadManifest(lab) {
  const file = path.join(lab, "perf", "fixtures-manifest.json");
  if (!fs.existsSync(file)) throw new Error(`fixtures manifest missing: ${file} (run fixtures.mjs)`);
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

function pickScenarios(manifest, filter) {
  const all = Object.entries(manifest.scenarios.cheap)
    .concat(Object.entries(manifest.scenarios.full))
    .map(([id, s]) => ({ id, ...s }));
  if (!filter) return all;
  const known = new Set(all.map((s) => s.id));
  for (const id of filter) if (!known.has(id)) throw new Error(`unknown scenario: ${id}`);
  return all.filter((s) => filter.includes(s.id));
}

function copyTemplate(templateDir, workDir) {
  if (fs.existsSync(workDir)) fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(workDir), { recursive: true });
  fs.cpSync(templateDir, workDir, { recursive: true });
}

function verifyCopy(workDir, fixture) {
  if (fixture.fileCount > 200) {
    const actual = sizeManifestOf(workDir);
    if (actual !== fixture.sizeManifestSha256) throw new Error(`size manifest mismatch on copy of ${fixture.fileCount} files`);
    return "size";
  }
  const actual = manifestOf(workDir).manifestSha256;
  if (actual !== fixture.manifestSha256) throw new Error(`byte manifest mismatch on copy of ${fixture.fileCount} files`);
  return "bytes";
}

function killOwnedPid(pidFile) {
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf-8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { alive = false; }
    if (!alive) return { pid, killed: false };
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return { pid, killed: true };
  } catch {
    return null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = loadManifest(opts.lab);
  const fixtureRoot = path.join(opts.lab, "perf", "fixtures");
  const runsDir = path.join(opts.lab, "runs");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const runDir = path.join(runsDir, `${opts.mode}-${opts.seed}-${stamp}`);

  assertNoOverlap(runDir, [
    ["base", opts.base],
    ["candidate", opts.candidate],
    ["fixtures", fixtureRoot],
  ]);
  for (const [label, dir] of [["base", opts.base], ["candidate", opts.candidate]]) {
    if (!dir) continue;
    const verify = path.join(dir, "one-shot", "scripts", "verify.mjs");
    const cli = path.join(dir, "bin", "one-shot.mjs");
    for (const f of [verify, cli]) if (!fs.existsSync(f)) throw new Error(`${label} runtime missing ${f}`);
  }
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(runDir);

  const baseFp = runtimeFingerprint(opts.base);
  const candFp = opts.candidate ? runtimeFingerprint(opts.candidate) : null;
  if (opts.mode === "paired" && baseFp.sha256 === candFp.sha256) {
    throw new Error("candidate runtime is byte-identical to baseline; nothing to compare");
  }

  const scenarios = pickScenarios(manifest, opts.scenarios);
  const config = {
    schema: 1,
    runId: path.basename(runDir),
    mode: opts.mode,
    seed: opts.seed,
    startedUtc: new Date().toISOString(),
    lab: opts.lab,
    base: opts.base,
    candidate: opts.candidate,
    runtimeFingerprints: { base: baseFp, candidate: candFp },
    harnessSha256: harnessFingerprint(),
    fixtureManifest: path.join(opts.lab, "perf", "fixtures-manifest.json").replace(/\\/g, "/"),
    fixtureManifestSha256: sha256(fs.readFileSync(path.join(opts.lab, "perf", "fixtures-manifest.json"))),
    scenarios: scenarios.map((s) => ({
      id: s.id, fixture: s.fixture, samples: s.samples, warmup: Boolean(s.warmup),
      inplace: Boolean(s.inplace), entry: s.entry, args: s.args, kind: s.kind,
    })),
    instrumented: opts.mode === "diagnostic",
    versions: {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      execPath: process.execPath,
    },
    inheritedNodeOptions: process.env.NODE_OPTIONS || null,
  };
  fs.writeFileSync(path.join(runDir, "config.json"), JSON.stringify(config, null, 2) + "\n", "utf-8");

  const rawPath = path.join(runDir, "raw.jsonl");
  const pidsDir = path.join(runDir, "pids");
  fs.mkdirSync(pidsDir, { recursive: true });
  fs.mkdirSync(path.join(runDir, "raw", "logs"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "raw", "receipts"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "probes"), { recursive: true });
  fs.mkdirSync(path.join(runDir, "tmp"), { recursive: true });

  const lines = [];
  const leaks = [];
  const startedMs = Date.now();

  for (const scenario of scenarios) {
    const fixture = scenario.fixture ? manifest.fixtures[scenario.fixture] : null;
    if (scenario.fixture && !fixture) throw new Error(`fixture not in manifest: ${scenario.fixture}`);
    const arms = opts.mode === "paired" ? ["base", "cand"] : ["base"];
    const runtimeFor = (arm) => (arm === "base" ? opts.base : opts.candidate);
    const warmDirs = new Map();

    const prepare = (arm, pair) => {
      if (!scenario.fixture) {
        const dir = path.join(runDir, "work", scenario.id, `${pair}-${arm}`);
        fs.mkdirSync(dir, { recursive: true });
        return dir;
      }
      if (scenario.inplace) {
        return path.join(fixtureRoot, scenario.fixture);
      }
      if (scenario.warmup) {
        if (!warmDirs.has(arm)) {
          const dir = path.join(runDir, "work", scenario.id, `warm-${arm}`);
          copyTemplate(path.join(fixtureRoot, scenario.fixture), dir);
          verifyCopy(dir, fixture);
          warmDirs.set(arm, dir);
        }
        return warmDirs.get(arm);
      }
      const dir = path.join(runDir, "work", scenario.id, `${pair}-${arm}`);
      copyTemplate(path.join(fixtureRoot, scenario.fixture), dir);
      verifyCopy(dir, fixture);
      return dir;
    };

    for (let pair = 1; pair <= scenario.samples; pair++) {
      const order = opts.mode === "paired"
        ? (pair % 2 === 1 ? ["base", "cand"] : ["cand", "base"])
        : ["base"];
      for (const arm of order) {
        const runtime = runtimeFor(arm);
        const workDir = prepare(arm, pair);
        if (scenario.warmup && !warmDirs.has(`warmup:${arm}`)) {
          // one untimed warm-up per arm; result discarded
          runSample(path.join(runtime, "one-shot", "scripts", "verify.mjs"),
            scenario.args.map((a) => (a === "{fixture}" ? workDir : a)), workDir,
            { timeout: opts.timeout, env: { ...process.env, TEMP: path.join(runDir, "tmp") }, stdinClosed: false });
          warmDirs.set(`warmup:${arm}`, true);
        }

        const entry = scenario.entry === "cli"
          ? path.join(runtime, "bin", "one-shot.mjs")
          : scenario.entry === "inproc"
            ? path.join(REPO_ROOT, "scripts", "perf-v04", "inproc.mjs")
            : path.join(runtime, "one-shot", "scripts", "verify.mjs");
        const args = scenario.args.map((a) => (a === "{fixture}" ? workDir : a));
        const finalArgs = scenario.entry === "inproc" ? ["--verify", path.join(runtime, "one-shot", "scripts", "verify.mjs"), ...args] : args;

        process.env.PERF_PID_DIR = pidsDir;
        const env = { ...process.env, TEMP: path.join(runDir, "tmp"), TMP: path.join(runDir, "tmp") };
        let probePath = null;
        if (opts.mode === "diagnostic") {
          probePath = path.join(runDir, "probes", `${scenario.id}-${pair}-${arm}.json`);
          env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + " " : ""}--import ${pathToFileURL(path.join(__dirname, "preload.mjs")).href}`;
          env.PERF_PROBE_OUT = probePath;
        }

        const pidFilesBefore = new Set(fs.readdirSync(pidsDir));
        const result = runSample(entry, finalArgs, workDir, {
          timeout: opts.timeout,
          env,
          stdinClosed: scenario.stdin === "ignore",
        });

        for (const name of fs.readdirSync(pidsDir)) {
          if (pidFilesBefore.has(name)) continue;
          const owned = killOwnedPid(path.join(pidsDir, name));
          if (owned && owned.killed) leaks.push({ scenario: scenario.id, pair, arm, ...owned });
        }

        const logBase = path.join(runDir, "raw", "logs", scenario.id);
        fs.mkdirSync(logBase, { recursive: true });
        const outRel = path.join("raw", "logs", scenario.id, `${pair}-${arm}.out.txt`).replace(/\\/g, "/");
        const errRel = path.join("raw", "logs", scenario.id, `${pair}-${arm}.err.txt`).replace(/\\/g, "/");
        fs.writeFileSync(path.join(runDir, outRel), result.stdout, "utf-8");
        fs.writeFileSync(path.join(runDir, errRel), result.stderr, "utf-8");

        const observed = {
          exit: result.exit,
          status: null,
          checks: null,
          treeHash: null,
          fileCount: null,
          stdoutSha256: sha256(Buffer.from(result.stdout, "utf-8")),
          stderrSha256: sha256(Buffer.from(result.stderr, "utf-8")),
          stdoutBytes: Buffer.byteLength(result.stdout, "utf-8"),
          stderrBytes: Buffer.byteLength(result.stderr, "utf-8"),
        };

        let receiptRel = null;
        const receiptPathRel = scenario.receipt || (scenario.kind === "verify" ? "one-shot-work/GATE-RECEIPT.json" : null);
        if (receiptPathRel) {
          const receiptFile = path.join(workDir, receiptPathRel);
          if (fs.existsSync(receiptFile)) {
            const bytes = fs.readFileSync(receiptFile);
            receiptRel = path.join("raw", "receipts", scenario.id, `${pair}-${arm}.json`).replace(/\\/g, "/");
            const dest = path.join(runDir, receiptRel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, bytes);
            try {
              const parsed = JSON.parse(bytes.toString("utf-8"));
              observed.status = parsed.status ?? null;
              observed.checks = Array.isArray(parsed.checks)
                ? parsed.checks.map((c) => [c.id, c.status])
                : null;
              observed.treeHash = parsed.treeHash ?? null;
              observed.fileCount = parsed.fileCount ?? null;
              observed.receiptVersion = parsed.version ?? null;
            } catch { /* comparator rejects unparsable receipts */ }
          }
        }

        let inprocMetrics = null;
        if (scenario.entry === "inproc" && result.exit === 0) {
          const lastLine = result.stdout.trim().split(/\r?\n/).pop();
          try {
            const parsed = JSON.parse(lastLine);
            if (Number.isFinite(parsed.walkMs) && Number.isFinite(parsed.hashMs)) inprocMetrics = parsed;
          } catch { /* comparator rejects missing metrics */ }
        }

        let probe = null;
        if (probePath && fs.existsSync(probePath)) {
          try { probe = JSON.parse(fs.readFileSync(probePath, "utf-8")); } catch { probe = null; }
        }

        const line = {
          schema: 1,
          runId: config.runId,
          scenario: scenario.id,
          pair,
          arm,
          order: order.map((a) => (a === "base" ? "A" : "B")).join(""),
          startedUtc: result.startedUtc,
          finishedUtc: result.finishedUtc,
          wallMs: result.wallMs,
          exit: result.exit,
          signal: result.signal,
          error: result.error,
          fixture: scenario.fixture
            ? { name: scenario.fixture, manifestSha256: fixture.manifestSha256, treeHash: fixture.treeHash, fileCount: fixture.fileCount }
            : null,
          access: {
            warmup: Boolean(scenario.warmup),
            inplace: Boolean(scenario.inplace),
            freshCopy: Boolean(scenario.fixture && !scenario.warmup && !scenario.inplace),
          },
          command: {
            entry: scenario.entry,
            args: finalArgs.map((a) => (a === workDir ? "{fixture}" : a)),
          },
          fingerprints: {
            harnessSha256: config.harnessSha256,
            runtimeSha256: arm === "base" ? baseFp.sha256 : candFp.sha256,
            node: process.version,
          },
          observed,
          receipt: receiptRel
            ? { path: receiptRel, sha256: sha256(fs.readFileSync(path.join(runDir, receiptRel))) }
            : null,
          inproc: inprocMetrics,
          probe,
          logs: { stdout: outRel, stderr: errRel },
        };
        fs.appendFileSync(rawPath, JSON.stringify(line) + "\n", "utf-8");
        lines.push({ scenario: scenario.id, pair, arm });
      }
    }
    if (!opts.keep && !scenario.warmup) {
      fs.rmSync(path.join(runDir, "work", scenario.id), { recursive: true, force: true });
    } else if (scenario.warmup) {
      // warm copies stay for reproduction; they are small (clean-1000)
    }
  }

  const summary = {
    schema: 1,
    runId: config.runId,
    mode: opts.mode,
    seed: opts.seed,
    startedUtc: config.startedUtc,
    finishedUtc: new Date().toISOString(),
    wallSeconds: Number(((Date.now() - startedMs) / 1000).toFixed(3)),
    observations: lines.length,
    scenarios: scenarios.map((s) => ({
      id: s.id, samples: s.samples, arms: opts.mode === "paired" ? 2 : 1,
      observations: lines.filter((l) => l.scenario === s.id).length,
    })),
    leakedProcesses: leaks.filter(Boolean),
    raw: "raw.jsonl",
  };
  fs.writeFileSync(path.join(runDir, "run-summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf-8");
  console.log(runDir);
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(2);
});
