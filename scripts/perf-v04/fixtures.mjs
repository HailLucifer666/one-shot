#!/usr/bin/env node
/**
 * scripts/perf-v04/fixtures.mjs — deterministic fixture trees for the v0.4 benchmark.
 *
 * Generation is byte-stable: fixed payload sizes, no clocks or random names inside
 * fixture content. Every tree gets an independent expectation record (sorted
 * relative paths, exact byte counts, SHA-256 digests) and an independently
 * computed tree hash that follows the verifier's documented digest format.
 *
 * Usage:
 *   node scripts/perf-v04/fixtures.mjs --lab <lab-dir> [--runtime <export-dir>] [--force]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export const PAYLOAD_BYTES = 1024;
export const SIZES = [10, 100, 1000, 10000];
const TYPES = [".js", ".html", ".json", ".css", ".bin"];
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", ".venv", "venv",
  "__pycache__", "one-shot-work", ".cache", "coverage",
]);

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function exactBytes(text, size = PAYLOAD_BYTES) {
  const buf = Buffer.from(text, "utf-8");
  if (buf.length > size) throw new Error(`payload overflow: ${buf.length} > ${size}`);
  const out = Buffer.alloc(size, 0x20); // spaces; valid trailing whitespace for text types
  buf.copy(out, 0);
  out[size - 1] = 0x0a; // exactly one trailing newline
  return out;
}

function payloadFor(index, ext) {
  const id = String(index).padStart(5, "0");
  if (ext === ".js") {
    return exactBytes(
      `export const id = "f${id}";\nexport function add(a, b) { return a + b; }\n` +
      `// deterministic fixture payload ${id}\n`
    );
  }
  if (ext === ".html") {
    return exactBytes(
      `<!doctype html><html><body><h1>Fixture ${id}</h1>` +
      `<p>Deterministic content for gate timing.</p></body></html>`
    );
  }
  if (ext === ".json") {
    return exactBytes(
      JSON.stringify({ id: `f${id}`, tags: ["alpha", "beta"], note: "deterministic payload" })
    );
  }
  if (ext === ".css") {
    return exactBytes(`.row-${id} { color: #112233; }\n/* deterministic fixture payload ${id} */\n`);
  }
  // .bin — deterministic non-text bytes; never scanned as text, always hashed
  const out = Buffer.alloc(PAYLOAD_BYTES);
  for (let i = 0; i < PAYLOAD_BYTES; i++) out[i] = (i * 37 + index * 11) % 256;
  return out;
}

function writeFile(root, rel, buf) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buf);
}

function writeJson(root, rel, value) {
  writeFile(root, rel, Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf-8"));
}

/** Independent walker — deliberately not the verifier's implementation. */
function independentWalk(root) {
  const out = [];
  function visit(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  visit(root);
  return out.sort();
}

export function independentTreeHash(root, contractPath = null) {
  const files = independentWalk(root);
  const extras = [];
  const resolvedContract = contractPath
    ? path.resolve(contractPath)
    : path.join(root, "one-shot-work", "contract.json");
  if (fs.existsSync(resolvedContract) && fs.statSync(resolvedContract).isFile()) extras.push(resolvedContract);
  const baselineFile = path.join(root, "one-shot-work", "baseline.json");
  if (fs.existsSync(baselineFile) && fs.statSync(baselineFile).isFile()) extras.push(baselineFile);

  const hash = crypto.createHash("sha256");
  for (const full of [...files, ...extras]) {
    const rel = path.relative(root, full).split(path.sep).join("/");
    hash.update(rel + "\0" + sha256(fs.readFileSync(full)) + "\n");
  }
  return { treeHash: hash.digest("hex"), fileCount: files.length };
}

export function manifestOf(root) {
  const files = independentWalk(root).map((full) => {
    const rel = path.relative(root, full).split(path.sep).join("/");
    const buf = fs.readFileSync(full);
    return { rel, bytes: buf.length, sha256: sha256(buf) };
  });
  const metadataBytes = files.reduce((n, f) => n + Buffer.byteLength(f.rel, "utf-8") + 64, 0);
  const digest = crypto.createHash("sha256");
  for (const f of files) digest.update(`${f.rel}\0${f.bytes}\0${f.sha256}\n`);
  return { files, metadataBytes, manifestSha256: digest.digest("hex") };
}

/**
 * Cheap copy-integrity check: paths + exact byte sizes, no content read.
 * Used for large copied fixtures where a byte-level read of every file would
 * trigger OS first-touch scanning and dominate the untimed preparation phase.
 */
export function sizeManifestOf(root) {
  const files = independentWalk(root);
  const digest = crypto.createHash("sha256");
  for (const full of files) {
    const rel = path.relative(root, full).split(path.sep).join("/");
    digest.update(`${rel}\0${fs.statSync(full).size}\n`);
  }
  return digest.digest("hex");
}

function cleanTree(root, size) {
  for (let i = 0; i < size; i++) {
    const dirName = `d${String(Math.floor(i / 100)).padStart(3, "0")}`;
    const file = `f${String(i).padStart(5, "0")}${TYPES[i % TYPES.length]}`;
    writeFile(root, `${dirName}/${file}`, payloadFor(i, TYPES[i % TYPES.length]));
  }
  writeJson(root, "one-shot-work/contract.json", { deliverables: [], criteria: [] });
}

const TEST_TWO = `import test from "node:test";
import assert from "node:assert/strict";

test("unit one holds", () => { assert.equal(1 + 1, 2); });
test("unit two holds", () => { assert.equal(2 * 2, 4); });
`;

const TEST_ADDED = `import test from "node:test";
import assert from "node:assert/strict";

test("added one holds", () => { assert.equal("a" + "b", "ab"); });
test("added two holds", () => { assert.equal([1, 2, 3].length, 3); });
`;

function brownfieldTree(root) {
  cleanTree(root, 100);
  writeFile(root, "allowed.js", Buffer.from("export const value = 1;\n"));
  writeFile(root, "protected.txt", Buffer.from("protected baseline content\n"));
  writeFile(root, "tests/unit.test.js", Buffer.from(TEST_TWO));
}

const SERVER_FIXTURE = `import fs from "node:fs";
import path from "node:path";
import http from "node:http";

const pidDir = process.env.PERF_PID_DIR;
if (pidDir) {
  try { fs.writeFileSync(path.join(pidDir, "server-" + process.pid + ".pid"), String(process.pid)); } catch { /* probe only */ }
}
const s = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/health") {
      if (req.method === "POST") {
        try { JSON.parse(body); } catch { res.writeHead(400); res.end("bad json"); return; }
      }
      res.writeHead(200); res.end("ok"); return;
    }
    if (req.url === "/api/private") { res.writeHead(401); res.end("unauthorized"); return; }
    res.writeHead(404); res.end("not found");
  });
});
s.listen(Number(process.env.PORT), "127.0.0.1");
`;

function serverTree(root) {
  writeFile(root, "server.mjs", Buffer.from(SERVER_FIXTURE));
  writeJson(root, "one-shot-work/contract.json", {
    deliverables: [],
    criteria: [],
    startCmd: `"${process.execPath}" server.mjs`,
    healthPath: "/health",
    protectedPath: "/api/private",
  });
}

function commandHeavyTree(root) {
  writeFile(root, "index.html", Buffer.from("<!doctype html><html><body><h1>Command heavy</h1></body></html>\n"));
  const criteria = [];
  for (let i = 1; i <= 12; i++) {
    criteria.push({
      id: `c${String(i).padStart(2, "0")}`,
      criterion: `criterion ${i} holds`,
      check: `"${process.execPath}" -e "process.exit(0)"`,
    });
  }
  writeJson(root, "one-shot-work/contract.json", {
    deliverables: ["index.html"],
    criteria,
    buildCmd: `"${process.execPath}" -e "process.exit(0)"`,
    testCmd: `"${process.execPath}" -e "process.exit(0)"`,
  });
}

function starterTree(root) {
  const src = path.join(REPO_ROOT, "benchmark-v3", "starters", "09-notes-app");
  for (const rel of walkRel(src)) {
    const to = path.join(root, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, rel), to);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(src, "manifest.json"), "utf-8"));
  writeJson(root, "one-shot-work/contract.json", {
    deliverables: Object.keys(manifest),
    criteria: [],
    testCmd: `"${process.execPath}" --test tests/notes.test.js`,
  });
}

function webArchiveTree(root) {
  const src = path.join(REPO_ROOT, "benchmark-hard", "runs", "glm-5.3-flash", "baseline", "H1-vague-coffee-shop", "run1");
  for (const rel of walkRel(src)) {
    const to = path.join(root, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, rel), to);
  }
  writeJson(root, "one-shot-work/contract.json", {
    deliverables: ["index.html", "about.html", "menu.html", "visit.html", "css/style.css", "js/main.js"],
    criteria: [],
  });
}

function binaryTree(root, bytes = 16 * 1024 * 1024) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = (i * 131 + 7) % 256;
  writeFile(root, "data.bin", buf);
  writeJson(root, "one-shot-work/contract.json", { deliverables: ["data.bin"], criteria: [] });
}

function walkRel(root) {
  const out = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
  visit(root);
  return out.sort();
}

function runNode(args, cwd) {
  const p = spawnSync(process.execPath, args, { cwd, encoding: "utf-8", timeout: 120_000 });
  if (p.status !== 0) {
    throw new Error(`node ${args.join(" ")} failed (exit ${p.status}): ${p.stderr || p.stdout}`);
  }
  return p;
}

export async function generate(labDir, { runtimeDir, force = false } = {}) {
  const perfDir = path.join(labDir, "perf");
  const fixtureDir = path.join(perfDir, "fixtures");
  if (fs.existsSync(fixtureDir)) {
    if (!force) throw new Error(`fixtures already exist at ${fixtureDir} (pass --force to regenerate)`);
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
  fs.mkdirSync(fixtureDir, { recursive: true });

  const add = (name, builder) => {
    const root = path.join(fixtureDir, name);
    fs.mkdirSync(root, { recursive: true });
    builder(root);
    return root;
  };

  for (const size of SIZES) {
    add(`clean-${size}`, (r) => cleanTree(r, size));
  }

  const brownfield = add("brownfield-100", brownfieldTree);
  if (!runtimeDir) throw new Error("--runtime is required to create the brownfield baseline with the real init command");
  runNode([path.join(runtimeDir, "bin", "one-shot.mjs"), "init", "--dir", brownfield, "--brownfield", "--force"], REPO_ROOT);
  writeJson(brownfield, "one-shot-work/contract.json", {
    deliverables: [],
    criteria: [],
    allowedFiles: ["allowed.js", "tests/added.test.js", "tests/unit.test.js"],
    protectedFiles: ["protected.txt"],
    minTestCount: 4,
  });
  // Permitted changes applied AFTER the real baseline snapshot.
  writeFile(brownfield, "allowed.js", Buffer.from("export const value = 2;\n"));
  writeFile(brownfield, "tests/added.test.js", Buffer.from(TEST_ADDED));

  const brownfieldBad = add("brownfield-bad-100", (r) => {
    for (const rel of walkRel(brownfield)) {
      const to = path.join(r, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(brownfield, rel), to);
    }
    fs.appendFileSync(path.join(r, "protected.txt"), "illegal edit\n");
  });
  void brownfieldBad;

  add("server", serverTree);
  add("command-heavy", commandHeavyTree);
  add("starter-09", starterTree);
  add("web-archive", webArchiveTree);
  add("binary-16m", (r) => binaryTree(r));

  // Receipt-bearing copies for hook / --check-receipt scenarios.
  const receiptFresh = add("clean-10-receipt", (r) => cleanTree(r, 10));
  runNode([path.join(runtimeDir, "one-shot", "scripts", "verify.mjs"), "--dir", receiptFresh, "--skip-browser"], REPO_ROOT);
  const receiptStale = add("clean-10-stale", (r) => {
    for (const rel of walkRel(receiptFresh)) {
      const to = path.join(r, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(receiptFresh, rel), to);
    }
    fs.writeFileSync(path.join(r, "d000", "f00000.js"), 'export const id = "tampered";\n');
  });
  void receiptStale;

  add("no-contract", (r) => writeFile(r, "app.js", Buffer.from("console.log(1);\n")));

  // Assert included counts with the ORIGINAL walkFiles from the baseline runtime.
  const verifyMod = await import(pathToFileURL(path.join(runtimeDir, "one-shot", "scripts", "verify.mjs")).href);
  for (const [name, root] of Object.entries(listTemplates(fixtureDir))) {
    const expect = independentTreeHash(root);
    const actual = verifyMod.walkFiles(root).length;
    if (actual !== expect.fileCount) {
      throw new Error(`walkFiles mismatch on ${name}: verifier=${actual} independent=${expect.fileCount}`);
    }
  }

  const fixtures = {};
  for (const [name, root] of Object.entries(listTemplates(fixtureDir))) {
    const manifest = manifestOf(root);
    const expected = independentTreeHash(root);
    fixtures[name] = {
      fileCount: manifest.files.length,
      treeHash: expected.treeHash,
      metadataBytes: manifest.metadataBytes,
      manifestSha256: manifest.manifestSha256,
      sizeManifestSha256: sizeManifestOf(root),
      files: manifest.files,
    };
  }

  const receiptPath = path.join(fixtureDir, "clean-10-receipt", "one-shot-work", "GATE-RECEIPT.json");
  fixtures["clean-10-receipt"].receiptSha256 = sha256(fs.readFileSync(receiptPath));

  const scenarios = buildScenarios(fixtures);
  const out = {
    schema: 1,
    generatedUtc: new Date().toISOString(),
    payloadBytes: PAYLOAD_BYTES,
    sizes: SIZES,
    fixtures,
    scenarios,
  };
  fs.writeFileSync(path.join(perfDir, "fixtures-manifest.json"), JSON.stringify(out, null, 2) + "\n", "utf-8");
  return out;
}

const PASS = "PASS";
const FAIL = "FAIL";
const SKIPPED = "SKIPPED";

function scanChecks() {
  return [["contract-parse", PASS], ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS]];
}

function buildScenarios(fixtures) {
  const full = (o) => ({ samples: 10, ...o });
  const cheap = (o) => ({ samples: 30, ...o });
  const verifyScenario = (id, fixture, samples, checks, extraArgs = [], warmup = false) => ({
    id,
    kind: "verify",
    fixture,
    entry: "verify",
    args: ["--dir", "{fixture}", "--skip-browser", ...extraArgs],
    samples,
    warmup,
    expected: {
      exit: checks.some(([, s]) => s === FAIL) ? 1 : 0,
      status: checks.some(([, s]) => s === FAIL) ? "BLOCKED" : "PASS",
      checks,
      treeHash: fixtures[fixture].treeHash,
      fileCount: fixtures[fixture].fileCount,
    },
  });

  return {
    cheap: {
      "help-direct": cheap({
        kind: "help", entry: "verify", args: ["--help"], fixture: null,
        expected: { exit: 0, checks: [], stdoutRe: "one-shot verify v\\d+\\.\\d+\\.\\d+" },
      }),
      "help-wrapped": cheap({
        kind: "help", entry: "cli", args: ["verify", "--help"], fixture: null,
        expected: { exit: 0, checks: [], stdoutRe: "one-shot verify v\\d+\\.\\d+\\.\\d+" },
      }),
      "hook-no-contract": cheap({
        kind: "hook", entry: "cli", args: ["hook-check", "--dir", "{fixture}"], fixture: "no-contract",
        stdin: "ignore",
        expected: { exit: 0, checks: [] },
      }),
      "hook-valid": cheap({
        kind: "hook", entry: "cli", args: ["hook-check", "--dir", "{fixture}"], fixture: "clean-10-receipt",
        stdin: "ignore", receipt: "one-shot-work/GATE-RECEIPT.json",
        expected: { exit: 0, checks: [], receiptSha256: fixtures["clean-10-receipt"].receiptSha256 },
      }),
      "hook-stale": cheap({
        kind: "hook", entry: "cli", args: ["hook-check", "--dir", "{fixture}"], fixture: "clean-10-stale",
        stdin: "ignore", receipt: "one-shot-work/GATE-RECEIPT.json",
        expected: { exit: 2, checks: [] },
      }),
      "check-receipt": cheap({
        kind: "check-receipt", entry: "verify", args: ["--dir", "{fixture}", "--check-receipt"],
        fixture: "clean-10-receipt", receipt: "one-shot-work/GATE-RECEIPT.json",
        expected: { exit: 0, checks: [], stdoutRe: "RECEIPT: OK", receiptSha256: fixtures["clean-10-receipt"].receiptSha256 },
      }),
      "check-missing": cheap({
        kind: "check-receipt", entry: "verify", args: ["--dir", "{fixture}", "--check-receipt"],
        fixture: "clean-10",
        expected: { exit: 1, checks: [], stderrRe: "MISSING_RECEIPT" },
      }),
      "browser-absent": cheap({
        kind: "verify", entry: "verify", args: ["--dir", "{fixture}"], fixture: "clean-10",
        expected: {
          exit: 0,
          status: "PASS",
          checks: [...scanChecks(), ["browser-check", SKIPPED]],
          treeHash: fixtures["clean-10"].treeHash,
          fileCount: fixtures["clean-10"].fileCount,
        },
      }),
      "inproc-10000": cheap({
        kind: "inproc", entry: "inproc", args: ["--dir", "{fixture}"], fixture: "clean-10000",
        inplace: true,
        expected: { exit: 0, checks: [] },
      }),
    },
    full: {
      "verify-10": verifyScenario("verify-10", "clean-10", 10, scanChecks()),
      "verify-100": verifyScenario("verify-100", "clean-100", 10, scanChecks()),
      "verify-1000-first-touch": verifyScenario("verify-1000-first-touch", "clean-1000", 10, scanChecks()),
      "verify-1000-warm": verifyScenario("verify-1000-warm", "clean-1000", 10, scanChecks(), [], true),
      "verify-10000": verifyScenario("verify-10000", "clean-10000", 10, scanChecks(), [], true),
      "brownfield-100": verifyScenario("brownfield-100", "brownfield-100", 10, [
        ["contract-parse", PASS], ["diff-scope", PASS], ["test-count-floor", PASS],
        ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS],
      ]),
      "brownfield-bad-100": verifyScenario("brownfield-bad-100", "brownfield-bad-100", 10, [
        ["contract-parse", PASS], ["diff-scope", FAIL], ["test-count-floor", PASS],
        ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS],
      ]),
      "server": verifyScenario("server", "server", 10, [
        ["contract-parse", PASS], ["server-health", PASS], ["server-malformed-json", PASS],
        ["server-auth-guard", PASS], ["env-gitignore", PASS], ["secrets-scan", PASS],
        ["placeholders-scan", PASS],
      ]),
      "command-heavy": verifyScenario("command-heavy", "command-heavy", 10, [
        ["contract-parse", PASS], ["deliverables", PASS],
        ["criterion-c01", PASS], ["criterion-c02", PASS], ["criterion-c03", PASS], ["criterion-c04", PASS],
        ["criterion-c05", PASS], ["criterion-c06", PASS], ["criterion-c07", PASS], ["criterion-c08", PASS],
        ["criterion-c09", PASS], ["criterion-c10", PASS], ["criterion-c11", PASS], ["criterion-c12", PASS],
        ["build", PASS], ["tests", PASS],
        ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS],
      ]),
      "starter-09": verifyScenario("starter-09", "starter-09", 10, [
        ["contract-parse", PASS], ["deliverables", PASS], ["tests", PASS],
        ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS],
      ]),
      "web-archive": verifyScenario("web-archive", "web-archive", 10, [
        ["contract-parse", PASS], ["deliverables", PASS],
        ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS],
      ]),
      "binary-16m": verifyScenario("binary-16m", "binary-16m", 10, [
        ["contract-parse", PASS], ["deliverables", PASS],
        ["env-gitignore", PASS], ["secrets-scan", PASS], ["placeholders-scan", PASS],
      ]),
    },
    goals: {
      startupPercent: 35,
      verify10000Speedup: 2,
      liveEndToEndPercent: 25,
    },
  };
}

function listTemplates(fixtureDir) {
  const out = {};
  for (const entry of fs.readdirSync(fixtureDir, { withFileTypes: true })) {
    if (entry.isDirectory()) out[entry.name] = path.join(fixtureDir, entry.name);
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  let lab = null;
  let runtime = null;
  let force = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--lab") lab = path.resolve(args[++i]);
    else if (args[i] === "--runtime") runtime = path.resolve(args[++i]);
    else if (args[i] === "--force") force = true;
    else throw new Error(`unknown argument: ${args[i]}`);
  }
  if (!lab) throw new Error("--lab is required");
  const manifest = await generate(lab, { runtimeDir: runtime, force });
  for (const [name, fx] of Object.entries(manifest.fixtures)) {
    console.log(`${name.padEnd(22)} files=${String(fx.fileCount).padStart(6)} treeHash=${fx.treeHash.slice(0, 12)} manifest=${fx.manifestSha256.slice(0, 12)}`);
  }
}

if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message}`);
    process.exit(2);
  });
}
