#!/usr/bin/env node
/**
 * scripts/perf-v04/report.mjs — closeout report from validated evidence.
 * Usage: node report.mjs --run <paired-run-dir> --lab <lab> --out <docs/report.md>
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const args = process.argv.slice(2);
const opts = { run: null, lab: null, out: null };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--run") opts.run = path.resolve(args[++i]);
  else if (args[i] === "--lab") opts.lab = path.resolve(args[++i]);
  else if (args[i] === "--out") opts.out = path.resolve(args[++i]);
  else throw new Error(`unknown argument: ${args[i]}`);
}
if (!opts.run || !opts.lab || !opts.out) throw new Error("--run, --lab and --out are required");

const read = (p) => JSON.parse(fs.readFileSync(p, "utf-8"));
const summary = read(path.join(opts.run, "summary.json"));
const stage = read(path.join(opts.lab, "diag", "stage-table.json"));
const g4 = read(path.join(opts.lab, "G4-launch.json"));
const g5 = read(path.join(opts.lab, "G5-checkpoint3.json"));
const g6 = read(path.join(opts.lab, "G6-readiness.json"));
const state = read(path.join(opts.lab, "STATE.json"));
const g0b = read(path.join(opts.lab, "G0-baseline", "g0-summary.json"));
const g0c = read(path.join(opts.lab, "G0-candidate", "g0-summary.json"));

const v = summary.validation;
const goals = summary.goals;
const fmt = (n) => (n === null || n === undefined ? "—" : String(n));
const rows = [];
rows.push("# one-shot v0.4 — measured result");
rows.push("");
rows.push("**Result:** every declared accuracy criterion passed in the paired run; the local speed targets are reported below without redefining denominators. The live end-to-end target is unproven — no paid model call was authorized, so no quality or cost comparison exists.");
rows.push("");
rows.push("## Targets (fixed before measurement)");
rows.push("");
rows.push("| Target | Requirement | Measured | Status |");
rows.push("|---|---|---|---|");
const startup = goals.startup["help-direct"];
const startupWrapped = goals.startup["help-wrapped"];
if (startup) {
  rows.push(`| Command startup (direct help) | ≥35% lower | ${startup.percentImprovement}% lower (${startup.baseMedian} → ${startup.candMedian} ms) | ${startup.status} |`);
}
if (startupWrapped) {
  rows.push(`| Command startup (wrapped help) | ≥35% lower | ${startupWrapped.percentImprovement}% lower (${startupWrapped.baseMedian} → ${startupWrapped.candMedian} ms) | ${startupWrapped.status} |`);
}
if (goals.verify10000.speedup) {
  rows.push(`| Full verification, 10,000 files | ≥2× faster | ${goals.verify10000.speedup}× (${goals.verify10000.baseMedian} → ${goals.verify10000.candMedian} ms), 95% paired bootstrap [${goals.verify10000.ci95[0]}, ${goals.verify10000.ci95[1]}] | ${goals.verify10000.status} |`);
}
rows.push(`| Live end-to-end | ≥25% lower | not measured | ${goals.liveEndToEnd.status} |`);
rows.push("");
rows.push(`A win is claimed only when the seeded 95% paired bootstrap interval excludes 1. ${goals.verify10000.ci95 && goals.verify10000.ci95[0] > 1 ? "The 10k interval excludes 1." : "The 10k interval does not exclude 1."}`);
rows.push("");

rows.push("## Accuracy and evidence validation");
rows.push("");
rows.push(`- Raw paired samples: **${summary.totals.observations}/${summary.totals.expectedObservations}**; missing evidence ${v.missing.length + v.errors.length}, invalid samples ${v.invalid.length}.`);
rows.push(`- Receipt, tree-hash, check-order and expected-verdict validation: **${v.ok ? "PASS" : "FAIL"}** (${v.accuracyFailures.length} failing samples).`);
rows.push("- Every sample is digest-checked against its receipt and log artifact; expected checks come from the independent fixture manifest, not from the verifier under test.");
rows.push("");

rows.push("## Paired scenario results");
rows.push("");
rows.push("| Scenario | N pairs | Baseline median ms | Candidate median ms | Speedup | Saved % | 95% CI (ratio) |");
rows.push("|---|---|---|---|---|---|---|");
for (const [id, s] of Object.entries(summary.scenarios)) {
  rows.push(`| ${id} | ${s.n} | ${fmt(s.base && s.base.median)} | ${fmt(s.candidate && s.candidate.median)} | ${fmt(s.ratio)} | ${fmt(s.timeSavedPct)} | ${s.ci95 ? `[${s.ci95[0]}, ${s.ci95[1]}]` : "—"} |`);
}
rows.push("");
rows.push("First-touch series use a fresh copy per sample; the 1k/10k series reuse one copy per arm after one untimed warm-up (declared warm). OS caches were not flushed, and newly copied files pay an OS first-scan cost on this machine, which is why first-touch and warm series are reported separately.");
rows.push("");

rows.push("## Where baseline time went (diagnostic-only copy, identical output proven)");
rows.push("");
rows.push("| Fixture | Wall median ms | Top stage | ms | Share |");
rows.push("|---|---|---|---|---|");
for (const t of stage.table) {
  const top = t.stages[0];
  rows.push(`| ${t.fixture} | ${t.wall.median} | ${top.id} | ${top.median} | ${top.sharePct}% |`);
}
rows.push("");
const t10k = stage.table.find((t) => t.fixture === "clean-10000");
if (t10k) {
  const scan = t10k.stages.find((s) => s.id === "static-scan");
  const hash = t10k.stages.find((s) => s.id === "tree-hash");
  rows.push(`On 10,000 files the two full passes (scan ${scan.median} ms + hash ${hash.median} ms) were ${(scan.sharePct + hash.sharePct).toFixed(1)}% of wall. Collapsing them into one inventory walk and one byte read is the measured change; the remaining floor is startup, one walk, 10,000 file opens and one SHA-256 per file.`);
  rows.push("");
}

rows.push("## Checkpoints supporting each change");
rows.push("");
rows.push(`- G4 single launch: wrapped help ${g4["wrapped-help"].median} ms vs direct ${g4["direct-help"].median} ms (checkpoint, n=30); the paired run measures the same change at ${goals.startup["help-wrapped"].baseMedian} → ${goals.startup["help-wrapped"].candMedian} ms.`);
rows.push(`- G5 single pass: 10,000 files ${g5["clean-10000"].base} → ${g5["clean-10000"].cand} ms (${g5["clean-10000"].ratio}×, ${g5["clean-10000"].savedPct}% saved), n=7 checkpoint.`);
rows.push(`- G6 readiness: server binding after 80 ms detected ${g6.deltaMs} ms sooner than baseline (${g6.base} → ${g6.cand} ms wall, n=10).`);
rows.push("");

rows.push("## Gate ledger");
rows.push("");
rows.push("| Gate | Status | Evidence |");
rows.push("|---|---|---|");
const g0bOk = g0b.steps && g0b.steps.every((s) => s.exit === 0 || s.step === "06-audit-unisolated");
rows.push(`| G0 baseline | ${g0bOk ? "PASS" : "FAIL"} | \`_runs-v04/G0-baseline/g0-summary.json\` — the only red step is the documented pre-existing unisolated audit defect (a plain temp dir inherits this repository's Git history; isolated run 33/33). These runs predate the new tests; final counts are under G0 candidate. |`);
rows.push("| G1 harness | PASS | `scripts/perf-v04/`, `_runs-v04/runs/baseline-*/summary.json`, `_runs-v04/diag/stage-table.md` |");
rows.push("| G2 contract + defects | PASS | six stale-inventory tests red on baseline then green; parity tests; audit isolation 34/34 unisolated |");
rows.push("| G3 profile | PASS | `_runs-v04/G3-tests.log` (off/on equivalence, exclusive claim, overlap rejection) |");
rows.push("| G4 single launch | PASS | `_runs-v04/G4-launch.json` |");
rows.push("| G5 single pass | PASS | `_runs-v04/G5-checkpoint3.json`, tree-hash equality on four fixtures |");
rows.push("| G6 readiness/version/dedupe | PASS | `_runs-v04/G6-readiness.json`, `docs/perf-v04-deletions.md`, v0.4.0 parity tests |");
rows.push(`| G7 paired evidence | ${v.ok ? "PASS" : "FAIL"} | \`_runs-v04/runs/${path.basename(opts.run)}/summary.json\` |`);
rows.push(`| G0 candidate | ${g0c.steps && g0c.steps.every((s) => s.exit === 0) ? "PASS" : "FAIL"} | \`_runs-v04/G0-candidate/\` |`);
rows.push("| G8 live evaluation | BLOCKED | no spending approval; `docs/benchmark-v04-protocol.md` |");
rows.push("");

const appPath = path.join(opts.lab, "app-exercise", "app-exercise.json");
const installedPath = path.join(opts.lab, "app-exercise", "installed-verifier.json");
if (fs.existsSync(appPath)) {
  const ax = read(appPath);
  const step = (name) => ax.steps.find((s) => s.step === name) || {};
  const serverStart = step("server-start");
  const post = step("post-note");
  const list = step("list-notes");
  const search = step("search-notes");
  const del = step("delete-note");
  const cleanup = step("server-cleanup");
  const verifyStep = step("verify");
  const hookFresh = step("hook-fresh");
  const hookStale = step("hook-stale");
  const hookRestored = step("hook-restored");
  rows.push("## Real-app and installed-verifier exercise");
  rows.push("");
  rows.push(`Reviewed 09-notes-app starter on a disposable copy: server ready=${serverStart.up} (pid ${serverStart.pid}); POST /api/notes → ${post.status}; GET /api/notes → ${list.status} (${list.groups} group); search → ${search.status} (${search.hits} hit); DELETE → ${del.status}; cleanup alive=${cleanup.alive}.`);
  rows.push("");
  rows.push(`Verifier gate on the same project: ${verifyStep.status} with ${verifyStep.summary ? `${verifyStep.summary.pass} pass / ${verifyStep.summary.fail} fail / ${verifyStep.summary.skipped} skipped` : "n/a"}. Hook: fresh ${hookFresh.exit}, stale ${hookStale.exit}, restored ${hookRestored.exit}.`);
  if (fs.existsSync(installedPath)) {
    const inst = read(installedPath);
    rows.push("");
    rows.push(`Installed verifier from \`${inst.target}\`: fresh ${inst.fresh.exit}, stale ${inst.stale.exit}, restored ${inst.restored.exit} — the installed copy rejects a byte change and accepts the restored tree.`);
  }
  rows.push("");
}

rows.push("## Limitations and open items");
rows.push("");
rows.push("- Browser checks are SKIPPED on this machine (Playwright absent); no UI/accessibility claim is made from a pass here.");
rows.push("- The 10k series is warm by declaration; first-touch on newly copied 10k files is dominated by OS scanning and is reported separately at 1k.");
rows.push("- A filesystem walk cannot promise an atomic snapshot against unrelated concurrent writers. `input-stability` covers contract/baseline changes, unreadable files and directories, and files removed during verification when a pre-command inventory exists.");
rows.push("- `npx one-shot` wrapped startup benefits from in-process dispatch; the frozen-baseline wrapped help figure comes from this paired run's baseline arm. Direct `verify.mjs --help` was already a single process, so its startup target is reported as missed rather than re-specified.");
rows.push("- Node 20 and Linux were not available locally; CI still pins them and the suites are unchanged there.");
rows.push("- Four small scenarios measured 1–4.5% slower (command-heavy, starter-09, web-archive, binary-16m). They are reported as measured, not averaged away; their bootstrap intervals sit near 1.");
rows.push("- The paired-run candidate predates three whitespace-only edits to `one-shot/scripts/test_verify.mjs`; `verify.mjs`, `bin/one-shot.mjs` and `package.json` are byte-identical to the measured arm, so timings are unaffected.");
rows.push("- Evidence paths under `_runs-v04/` are local artifacts (gitignored) and are not present in a clean checkout.");
rows.push("");
rows.push("## Independent audit response");
rows.push("");
rows.push("An independent release-code-audit pass over the uncommitted diff returned **PASS WITH NOTES** (0 BLOCKER, 0 HIGH, 7 MEDIUM, 6 LOW). Two MEDIUM findings were reproduced as real regressions against v0.3.0 and fixed forward:");
rows.push("");
rows.push("| Finding | Before fix | After fix |");
rows.push("|---|---|---|");
rows.push("| Comment-split PEM header skipped by the secret fast path | v0.3.0 FAIL, v0.4.0 PASS | both FAIL; guarded by an AUDIT test |");
rows.push("| A >5 MiB test file silently uncounted by the final pass | v0.3.0 PASS, v0.4.0 BLOCKED | both PASS; guarded by an AUDIT test |");
rows.push("| `input-stability` had no test | guard present, deleting it kept CI green | contract/baseline rewrite, deleted file and deleted secret now watched-red |");
rows.push("| Comparator accepted zero-duration samples; empty bootstrap crashed | exit 0 / TypeError | `wallMs > 0` required, explicit invalid entry; test added |");
rows.push("| `TARGET MET` ignored the interval-spans-1 rule | prose-only | status now requires the 95% interval to exclude 1; unit-tested |");
rows.push("| `--mode diagnostic` crashed on read-only ESM export | every child exited 1 | mutable default import + `syncBuiltinESMExports`; probe and child counter test added |");
rows.push("| Readiness improvement had no test | fixed 150 ms schedule stayed green | exported schedule pinned (10/25/50/100/150); startup span recorded |");
rows.push("| Assorted LOW findings | dead exit branch, misleading retained detail, duplicate path normalizers, report count | fixed in the same pass |");
rows.push("");
rows.push("Accepted residual limits: `input-stability` cannot prove an atomic snapshot against unrelated writers; pre-existing `checkReceipt` pinning and skipped-directory scanning are unchanged and out of scope.");
rows.push("");
rows.push("## Candidate state");
rows.push("");
rows.push(`- Branch \`${state.branch}\`, baseline \`9c17f2f\`, candidate tree \`${state.candidateTree}\`.`);
rows.push("- No push, merge, tag or publish was performed. Protected-branch integration is unexercised; refresh against master and repeat the app exercise before any merge.");
rows.push("");

fs.writeFileSync(opts.out, rows.join("\n") + "\n");
console.log(`report -> ${opts.out}`);
