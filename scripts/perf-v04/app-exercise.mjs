#!/usr/bin/env node
/**
 * scripts/perf-v04/app-exercise.mjs — end-to-end exercise of the real app and
 * the installed verifier against the reviewed 09-notes-app starter.
 *
 * Steps: copy the starter, scaffold a contract with the real init command,
 * exercise the documented API, run the verifier, run hook-check fresh / stale /
 * restored, and verify that the owned server process is gone.
 *
 * Usage:
 *   node scripts/perf-v04/app-exercise.mjs --lab <lab> --runtime <export-dir> \
 *     --starter benchmark-v3/starters/09-notes-app --out <lab>/app-exercise
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const opts = { lab: null, runtime: null, starter: null, out: null };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--lab") opts.lab = path.resolve(args[++i]);
  else if (args[i] === "--runtime") opts.runtime = path.resolve(args[++i]);
  else if (args[i] === "--starter") opts.starter = path.resolve(args[++i]);
  else if (args[i] === "--out") opts.out = path.resolve(args[++i]);
  else throw new Error(`unknown argument: ${args[i]}`);
}
if (!opts.lab || !opts.runtime || !opts.starter) throw new Error("--lab, --runtime and --starter are required");
const outDir = opts.out || path.join(opts.lab, "app-exercise");
const app = path.join(outDir, "notes-app");
const evidence = { steps: [], startedUtc: new Date().toISOString() };
const record = (step, data) => {
  evidence.steps.push({ step, ...data });
  console.log(`${step}: ${JSON.stringify(data)}`);
};
const run = (program, argv, cwd = outDir, env = {}) => {
  const res = spawnSync(program, argv, {
    cwd, encoding: "utf-8", timeout: 180_000, input: "",
    env: { ...process.env, ...env },
  });
  return { exit: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
};

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
fs.cpSync(opts.starter, app, { recursive: true });

const cli = path.join(opts.runtime, "bin", "one-shot.mjs");
const verify = path.join(opts.runtime, "one-shot", "scripts", "verify.mjs");

const init = run(process.execPath, [cli, "init", "--dir", app]);
record("init", { exit: init.exit, out: (init.stdout + init.stderr).trim().split("\n")[0] });

const manifestFile = path.join(opts.starter, "manifest.json");
const deliverables = Object.keys(JSON.parse(fs.readFileSync(manifestFile, "utf-8")));
const contractPath = path.join(app, "one-shot-work", "contract.json");
fs.writeFileSync(contractPath, JSON.stringify({
  deliverables,
  criteria: [],
  testCmd: `"${process.execPath}" --test tests/notes.test.js`,
  startCmd: `"${process.execPath}" server.js`,
  healthPath: "/",
}, null, 2) + "\n");

// Exercise the documented workflow against a real server on an ephemeral port.
const port = 39000 + (process.pid % 500);
const server = spawn(process.execPath, ["server.js"], {
  cwd: app,
  env: { ...process.env, PORT: String(port), DATA_FILE: path.join(outDir, "data.json") },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverUp = false;
for (let i = 0; i < 100; i++) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/notes`);
    if (res.status === 200) { serverUp = true; break; }
  } catch { /* retry */ }
  await new Promise((r) => setTimeout(r, 50));
}
record("server-start", { pid: server.pid, up: serverUp, port });
if (!serverUp) throw new Error("notes app did not become ready");

const created = await fetch(`http://127.0.0.1:${port}/api/notes`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: "Exercise note", body: "workflow check" }),
});
const createdBody = await created.json();
record("post-note", { status: created.status, id: createdBody.id ?? null });

const list = await fetch(`http://127.0.0.1:${port}/api/notes`);
const listBody = await list.json();
record("list-notes", { status: list.status, groups: Array.isArray(listBody) ? listBody.length : null });

const search = await fetch(`http://127.0.0.1:${port}/api/notes/search?q=Exercise`);
const searchBody = await search.json();
record("search-notes", { status: search.status, hits: Array.isArray(searchBody) ? searchBody.length : null });

const deleted = await fetch(`http://127.0.0.1:${port}/api/notes/${createdBody.id}`, { method: "DELETE" });
record("delete-note", { status: deleted.status });

spawnSync("taskkill", ["/pid", String(server.pid), "/T", "/F"], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 300));
let alive = false;
try { process.kill(server.pid, 0); alive = true; } catch { alive = false; }
record("server-cleanup", { pid: server.pid, alive, taskkillIssued: true });

// Verifier on the same project, then the hook contract fresh/stale/restored.
const gate = run(process.execPath, [verify, "--dir", app, "--skip-browser"]);
const receiptPath = path.join(app, "one-shot-work", "GATE-RECEIPT.json");
const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf-8"));
record("verify", {
  exit: gate.exit, status: receipt.status, summary: receipt.summary,
  treeHash: receipt.treeHash.slice(0, 12),
  stdoutTail: gate.stdout.trim().split(/\r?\n/).slice(-1)[0],
});

const hookFresh = run(process.execPath, [cli, "hook-check", "--dir", app]);
record("hook-fresh", { exit: hookFresh.exit, stderr: hookFresh.stderr.trim() });

const target = path.join(app, "public", "app.js");
const original = fs.readFileSync(target);
fs.appendFileSync(target, "\n// stale marker\n");
const hookStale = run(process.execPath, [cli, "hook-check", "--dir", app]);
record("hook-stale", { exit: hookStale.exit, stderr: hookStale.stderr.trim().split("\n")[0] });

fs.writeFileSync(target, original);
const hookRestored = run(process.execPath, [cli, "hook-check", "--dir", app]);
record("hook-restored", { exit: hookRestored.exit, stderr: hookRestored.stderr.trim() });

fs.writeFileSync(path.join(outDir, "app-exercise.json"), JSON.stringify(evidence, null, 2) + "\n");
const failed = evidence.steps.filter((s) => s.exit !== undefined && ![0, 1, 2].includes(s.exit));
console.log(`evidence -> ${path.join(outDir, "app-exercise.json")}`);
if (!serverUp || alive || receipt.status !== "PASS" || hookFresh.exit !== 0 || hookStale.exit !== 2 || hookRestored.exit !== 0) {
  console.error("APP EXERCISE FAILED");
  process.exitCode = 1;
}
