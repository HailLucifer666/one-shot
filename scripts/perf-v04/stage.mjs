#!/usr/bin/env node
/**
 * scripts/perf-v04/stage.mjs — ranked stage table from the diagnostic-only copy.
 *
 * Builds verify-diag.mjs (make-diag.mjs), proves its output is identical to the
 * frozen verifier on the same fixture, then measures fresh-copy runs and reports
 * non-overlapping stage medians. The diagnostic copy is never a timing reference
 * for the public command.
 *
 * Usage:
 *   node scripts/perf-v04/stage.mjs --verify <arm>/one-shot/scripts/verify.mjs \
 *     --fixtures <lab>/perf/fixtures --out <lab>/diag [--runs 10] [--only clean-1000,clean-10000]
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function stats(values) {
  const a = [...values].sort((x, y) => x - y);
  const n = a.length;
  return {
    n,
    median: Number(((a[(n - 1) >> 1] + a[n >> 1]) / 2).toFixed(3)),
    p95: Number(a[Math.ceil(n * 0.95) - 1].toFixed(3)),
    max: Number(a[n - 1].toFixed(3)),
  };
}

function run(entry, args, cwd, env = {}) {
  const start = performance.now();
  const p = spawnSync(process.execPath, [entry, ...args], {
    cwd, encoding: "utf-8", timeout: 180_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    input: "", env: { ...process.env, ...env },
  });
  const wallMs = performance.now() - start;
  return { wallMs, status: p.status, stdout: p.stdout || "", stderr: p.stderr || "" };
}

function main() {
  const args = process.argv.slice(2);
  const opts = { verify: null, fixtures: null, out: null, runs: 10, only: null };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--verify") opts.verify = path.resolve(args[++i]);
    else if (args[i] === "--fixtures") opts.fixtures = path.resolve(args[++i]);
    else if (args[i] === "--out") opts.out = path.resolve(args[++i]);
    else if (args[i] === "--runs") opts.runs = Number(args[++i]);
    else if (args[i] === "--only") opts.only = args[++i].split(",");
    else throw new Error(`unknown argument: ${args[i]}`);
  }
  if (!opts.verify || !opts.fixtures || !opts.out) throw new Error("--verify, --fixtures and --out are required");
  fs.mkdirSync(opts.out, { recursive: true });

  const diag = path.join(opts.out, "verify-diag.mjs");
  const diff = path.join(opts.out, "verify-diag.diff");
  const made = spawnSync(process.execPath, [path.join(__dirname, "make-diag.mjs"),
    "--src", opts.verify, "--out", diag, "--diff", diff], { encoding: "utf-8" });
  if (made.status !== 0) throw new Error(`make-diag failed: ${made.stderr || made.stdout}`);

  const fixtures = (opts.only || ["clean-100", "clean-1000", "clean-10000"]).map((name) => ({
    name, dir: path.join(opts.fixtures, name),
  }));

  // Equivalence proof: frozen verifier vs diagnostic copy, same fixture bytes.
  const proof = [];
  for (const fx of fixtures) {
    const aDir = path.join(opts.out, "proof", `${fx.name}-frozen`);
    const bDir = path.join(opts.out, "proof", `${fx.name}-diag`);
    for (const dir of [aDir, bDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.cpSync(fx.dir, dir, { recursive: true });
    }
    const frozen = run(opts.verify, ["--dir", aDir, "--skip-browser"], aDir);
    const diagRun = run(diag, ["--dir", bDir, "--skip-browser"], bDir, {
      V04_DIAG_OUT: path.join(opts.out, "proof", `${fx.name}-marks.json`),
    });
    const readReceipt = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "one-shot-work", "GATE-RECEIPT.json"), "utf-8"));
    const a = readReceipt(aDir);
    const b = readReceipt(bDir);
    const comparable = (r) => JSON.stringify({ status: r.status, checks: r.checks, treeHash: r.treeHash, fileCount: r.fileCount, summary: r.summary });
    const sameReceipt = comparable(a) === comparable(b);
    const sameStdout = frozen.stdout.replaceAll(aDir, "<dir>") === diagRun.stdout.replaceAll(bDir, "<dir>");
    const sameExit = frozen.status === diagRun.status;
    proof.push({ fixture: fx.name, sameReceipt, sameStdout, sameExit });
    if (!(sameReceipt && sameStdout && sameExit)) throw new Error(`diagnostic copy diverged on ${fx.name}`);
  }

  // Startup floor, same Node runtime.
  const floor = [];
  for (let i = 0; i < 20; i++) floor.push(run("-e", ["process.exit(0)"], opts.out).wallMs);

  const table = [];
  const stageOrder = [
    "startup+import", "contract+walk", "deliverables", "scope+baseline", "criteria",
    "build+tests", "server-probe", "static-scan", "static-browser", "tree-hash", "receipt-write", "tail",
  ];
  for (const fx of fixtures) {
    const samples = [];
    const work = path.join(opts.out, "work", fx.name);
    fs.rmSync(work, { recursive: true, force: true });
    fs.cpSync(fx.dir, work, { recursive: true });
    // One untimed warm-up per fixture: OS first-touch scanning is not a stage.
    run(diag, ["--dir", work, "--skip-browser"], work, {
      V04_DIAG_OUT: path.join(opts.out, "marks", `${fx.name}-warmup.json`),
    });
    for (let i = 0; i < opts.runs; i++) {
      const marksFile = path.join(opts.out, "marks", `${fx.name}-${i}.json`);
      fs.mkdirSync(path.dirname(marksFile), { recursive: true });
      const res = run(diag, ["--dir", work, "--skip-browser"], work, { V04_DIAG_OUT: marksFile });
      if (res.status !== 0 && res.status !== 1) throw new Error(`diag run failed on ${fx.name}: exit ${res.status} ${res.stderr}`);
      const marks = JSON.parse(fs.readFileSync(marksFile, "utf-8"));
      const byId = Object.fromEntries(marks);
      const stages = {
        "startup+import": byId.start,
        "contract+walk": byId.walk - byId.start,
        "deliverables": byId.deliverables - byId.walk,
        "scope+baseline": byId.scope - byId.deliverables,
        "criteria": byId.criteria - byId.scope,
        "build+tests": byId["build-tests"] - byId.criteria,
        "server-probe": byId.server - byId["build-tests"],
        "static-scan": byId["static-scan"] - byId.server,
        "static-browser": byId["browser-static"] - byId["static-scan"],
        "tree-hash": byId["tree-hash"] - byId["browser-static"],
        "receipt-write": byId["receipt-write"] - byId["tree-hash"],
        "tail": res.wallMs - byId["receipt-write"],
      };
      samples.push({ wallMs: res.wallMs, stages });
    }
    fs.rmSync(work, { recursive: true, force: true });
    const wall = stats(samples.map((s) => s.wallMs));
    const rows = stageOrder.map((id) => {
      const st = stats(samples.map((s) => s.stages[id]));
      return { id, ...st, sharePct: Number((100 * st.median / wall.median).toFixed(2)) };
    }).sort((a, b) => b.median - a.median);
    table.push({ fixture: fx.name, runs: opts.runs, wall, startupFloor: stats(floor), stages: rows, proof: proof.find((p) => p.fixture === fx.name) });
  }

  const out = {
    schema: 1,
    generatedUtc: new Date().toISOString(),
    verify: opts.verify,
    diagCopy: diag,
    diff: diff,
    instrumented: true,
    note: "diagnostic-only copy; never used as a timing reference for the public command",
    table,
  };
  fs.writeFileSync(path.join(opts.out, "stage-table.json"), JSON.stringify(out, null, 2) + "\n", "utf-8");

  const md = ["# Diagnostic stage table (baseline, diagnostic-only copy)", ""];
  for (const t of table) {
    md.push(`## ${t.fixture} — wall median ${t.wall.median} ms (n=${t.runs})`);
    md.push("");
    md.push("| Stage | median ms | p95 | share of wall |");
    md.push("|---|---|---|---|");
    for (const s of t.stages) md.push(`| ${s.id} | ${s.median} | ${s.p95} | ${s.sharePct}% |`);
    md.push("");
    md.push(`Startup floor (node -e, n=20): median ${t.startupFloor.median} ms. Proof vs frozen: ${JSON.stringify(t.proof)}.`);
    md.push("");
  }
  fs.writeFileSync(path.join(opts.out, "stage-table.md"), md.join("\n") + "\n", "utf-8");
  console.log(`stage table -> ${path.join(opts.out, "stage-table.md")}`);
  for (const t of table) {
    console.log(`\n${t.fixture} wall=${t.wall.median}ms`);
    for (const s of t.stages.slice(0, 5)) console.log(`  ${s.id.padEnd(16)} ${String(s.median).padStart(8)}ms ${s.sharePct}%`);
  }
}

main();
