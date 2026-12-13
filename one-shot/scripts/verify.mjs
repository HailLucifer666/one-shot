#!/usr/bin/env node
/**
 * one-shot v0.4.0 executable release-gate verifier.
 * Zero external dependencies — Node 20+ built-ins only.
 *
 * Produces a tamper-proof GATE-RECEIPT.json (with SHA-256 treeHash) and exits:
 *   0 = PASS (all executed checks passed, or --check-receipt verified fresh PASS)
 *   1 = BLOCKED (one or more checks failed, or receipt missing/stale/forged)
 *   2 = Operational / CLI usage error
 */

import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const VERSION = "0.4.0";
const PROFILE_SCHEMA = 1;

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", ".venv", "venv",
  "__pycache__", "one-shot-work", ".cache", "coverage",
]);

const CODE_AND_CONFIG_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".py", ".html", ".htm",
  ".vue", ".svelte", ".css", ".json", ".yaml", ".yml", ".toml", ".ini",
  ".cfg", ".sql", ".sh",
]);

const TEST_FILE_RE = /(?:^|\/)(?:test_|tests?\/)|(?:_test|\.test|\.spec)\./i;

const SECRET_RE = new RegExp(
  [
    "-----BEGIN [A-Z ]*PRIVATE KEY-----",
    "\\bAKIA[0-9A-Z]{16}\\b",
    "\\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\\b",
    "\\bsk_live_[A-Za-z0-9]{16,}\\b",
    "\\bgh[po]_[A-Za-z0-9]{36}\\b",
    "\\bgithub_pat_[A-Za-z0-9_]{30,}\\b",
    "\\bglpat-[A-Za-z0-9_-]{20,}\\b",
    "\\bAIza[0-9A-Za-z_\\-]{35}\\b",
    "\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b",
  ].join("|")
);

const BANNED_HTML_PHRASES = [
  "lorem ipsum",
  "todo: implement",
  "fixme: stub",
  "[placeholder]",
];

const STACK_TRACE_RE = /(?:Traceback \(most recent call last\):|\n\s+at\s+\S+\s+\([^)]+:\d+:\d+\)|SyntaxError:[^\n]+\n\s+at\s)/;
const SQL_ERROR_RE = /(?:SQLITE_ERROR|syntax error at or near|PG::SyntaxError|mysql_fetch|ORA-\d{5}|OperationalError:)/i;

const JS_TOKEN_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|(\/\*[\s\S]*?\*\/|\/\/[^\n]*)/g;
const CSS_TOKEN_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(\/\*[\s\S]*?\*\/)/g;
const SQL_TOKEN_RE = /'(?:''|\\.|[^'])*'|"(?:""|\\.|[^"])*"|(\/\*[\s\S]*?\*\/|--[^\n]*)/g;
const HASH_TOKEN_RE = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(#[^\n]*)/g;
const HASH_COMMENT_EXTS = new Set([".py", ".yaml", ".yml", ".ini", ".cfg", ".toml", ".sh"]);
const MAX_SCAN_FILE_BYTES = 5 * 1024 * 1024;

export function stripComments(text, ext) {
  if (ext === ".html" || ext === ".htm" || ext === ".vue" || ext === ".svelte") {
    let out = text.replace(/<!--[\s\S]*?-->/g, " ");
    out = out.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (_, a, b, c) =>
      a + b.replace(JS_TOKEN_RE, (m, comment) => (comment ? " " : m)) + c
    );
    out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, a, b, c) =>
      a + b.replace(CSS_TOKEN_RE, (m, comment) => (comment ? " " : m)) + c
    );
    return out;
  }
  if (ext === ".css") {
    return text.replace(CSS_TOKEN_RE, (m, comment) => (comment ? " " : m));
  }
  if (ext === ".sql") {
    return text.replace(SQL_TOKEN_RE, (m, comment) => (comment ? " " : m));
  }
  if (HASH_COMMENT_EXTS.has(ext)) {
    return text.replace(HASH_TOKEN_RE, (m, comment) => (comment ? " " : m));
  }
  return text.replace(JS_TOKEN_RE, (m, comment) => (comment ? " " : m));
}

export function gitignoreIgnoresEnv(text) {
  let ignored = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^(?:\*\*\/)?\/?\.env(?:\.\*)?\*?$/.test(line)) ignored = true;
    else if (/^!(?:\*\*\/)?\/?\.env(?:\.\*)?\*?$/.test(line)) ignored = false;
  }
  return ignored;
}

export function visibleHtmlText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function isInsideRoot(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function profileError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function canonicalPath(p) {
  const abs = path.resolve(p);
  return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
}

function isInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/**
 * Claim a fresh profile file exclusively before any command runs.
 * Relative paths resolve against the caller's cwd (same rule as --out).
 */
function startProfile(rawPath, { root, contractPath, outPath }) {
  if (rawPath === null || rawPath === undefined) return null;
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw profileError("missing value for --profile", "PROFILE_INVALID");
  }
  const target = path.resolve(rawPath);
  const dir = path.dirname(target);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw profileError(`profile directory does not exist: ${dir}`, "PROFILE_INVALID");
  }
  const canonical = path.join(fs.realpathSync(dir), path.basename(target));
  if (isInsideOrEqual(fs.realpathSync(root), canonical)) {
    throw profileError("profile path must be outside the measured project", "PROFILE_INVALID");
  }
  for (const [label, candidate] of [["contract", contractPath], ["receipt", outPath]]) {
    if (!candidate) continue;
    let canonCandidate;
    try {
      canonCandidate = canonicalPath(candidate);
    } catch {
      continue;
    }
    if (canonCandidate === canonical) throw profileError(`profile path overlaps the ${label} path`, "PROFILE_INVALID");
  }
  let fd;
  try {
    fd = fs.openSync(canonical, "wx");
  } catch (err) {
    if (err.code === "EEXIST") throw profileError(`profile file already exists: ${canonical}`, "PROFILE_EXISTS");
    throw profileError(`cannot create profile: ${err.message}`, "PROFILE_INVALID");
  }
  return {
    target: canonical,
    fd,
    schema: PROFILE_SCHEMA,
    startedAt: new Date().toISOString(),
    started: performance.now(),
    spans: [],
    counters: { commands: 0, files: 0, bytesScanned: 0 },
    server: null,
    browser: null,
  };
}

function profileSpan(profile, id, ms, meta = {}) {
  if (!profile) return;
  profile.spans.push({
    id,
    occurrence: meta.occurrence ?? 1,
    ms: Math.max(0, Number(ms.toFixed(3))),
    outcome: meta.outcome ?? null,
    skipped: Boolean(meta.skipped),
    nested: Boolean(meta.nested),
    checkId: meta.checkId ?? null,
  });
}

function measuredSync(profile, id, work, meta = {}) {
  if (!profile) return work();
  const start = performance.now();
  let threw = true;
  try {
    const value = work();
    threw = false;
    return value;
  } finally {
    profileSpan(profile, id, performance.now() - start, { ...meta, outcome: meta.outcome ?? (threw ? "threw" : "ok") });
  }
}

async function measured(profile, id, work, meta = {}) {
  if (!profile) return work();
  const start = performance.now();
  let threw = true;
  try {
    const value = await work();
    threw = false;
    return value;
  } finally {
    profileSpan(profile, id, performance.now() - start, { ...meta, outcome: meta.outcome ?? (threw ? "threw" : "ok") });
  }
}

function finishProfile(profile, { complete, error = null } = {}) {
  if (!profile) return null;
  const usage = process.cpuUsage();
  const resource = process.resourceUsage();
  const payload = {
    schema: profile.schema,
    verifierVersion: VERSION,
    complete: Boolean(complete),
    error: error ? String(error).slice(0, 300) : null,
    startedAt: profile.startedAt,
    totalMs: Number((performance.now() - profile.started).toFixed(3)),
    counters: profile.counters,
    spans: profile.spans,
    server: profile.server,
    browser: profile.browser,
    cpu: { userMicros: usage.user, systemMicros: usage.system, scope: "parent verifier process only; child commands not attributed" },
    memory: { maxRssKiB: resource.maxRSS, scope: "parent verifier process only" },
    limits: [
      "durations are monotonic and parent-process only",
      "nested spans are marked and must not be summed with their parents",
      "no commands, file contents, or environment values are recorded",
    ],
  };
  try {
    fs.writeSync(profile.fd, JSON.stringify(payload, null, 2) + "\n");
    fs.fsyncSync(profile.fd);
    fs.closeSync(profile.fd);
    return { writeError: null };
  } catch (err) {
    try { fs.closeSync(profile.fd); } catch { /* already closed */ }
    return { writeError: err.message };
  }
}

export function walkFiles(root, symlinkIssues = null, ioIssues = null) {
  const results = [];
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    realRoot = path.resolve(root);
  }
  function visit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // An unreadable directory must be loud: silently returning here would
      // certify a tree whose contents were never enumerated.
      if (ioIssues) ioIssues.push(`unreadable directory: ${path.relative(root, dir).replace(/\\/g, "/") || "."} (${err.code || err.message})`);
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(full);
      } else if (entry.isFile()) {
        results.push(full);
      } else if (entry.isSymbolicLink()) {
        try {
          const resolved = fs.realpathSync(full);
          if (!isInsideRoot(realRoot, resolved)) {
            if (symlinkIssues) symlinkIssues.push(`escaping symlink: ${relOf(root, full)}`);
            continue;
          }
          const st = fs.statSync(resolved);
          if (st.isFile()) results.push(full);
        } catch {
          if (symlinkIssues) symlinkIssues.push(`dangling symlink: ${relOf(root, full)}`);
        }
      }
    }
  }
  visit(root);
  return results.sort();
}

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function computeTreeHash(root, { contractPath = null } = {}) {
  const files = walkFiles(root);
  const extras = [];
  const defaultContract = path.join(root, "one-shot-work", "contract.json");
  const resolvedContract = contractPath ? path.resolve(contractPath) : defaultContract;
  if (fs.existsSync(resolvedContract) && fs.statSync(resolvedContract).isFile()) {
    extras.push(resolvedContract);
  }
  const baselineFile = path.join(root, "one-shot-work", "baseline.json");
  if (fs.existsSync(baselineFile) && fs.statSync(baselineFile).isFile()) {
    extras.push(baselineFile);
  }
  const all = [...files, ...extras];
  const hash = crypto.createHash("sha256");
  for (const full of all) {
    const rel = relOf(root, full);
    hash.update(rel + "\0" + sha256File(full) + "\n");
  }
  return { treeHash: hash.digest("hex"), fileCount: files.length };
}

function stripJsStrings(text) {
  return text.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, '""');
}

export function countTestDefinitions(root, allFiles = walkFiles(root)) {
  let total = 0;
  for (const file of allFiles) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const ext = path.extname(file).toLowerCase();
    if (!TEST_FILE_RE.test(rel)) continue;
    if (![".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".py"].includes(ext)) continue;
    const stripped = stripComments(fs.readFileSync(file, "utf-8"), ext);
    total += countTestsInText(stripped, ext);
  }
  return total;
}

export function checkReceipt(root, outPath, { contractPath = null, profile = null } = {}) {
  const receiptPath = outPath ? path.resolve(outPath) : path.join(root, "one-shot-work", "GATE-RECEIPT.json");
  if (!fs.existsSync(receiptPath)) {
    return { ok: false, code: "MISSING_RECEIPT", detail: `receipt not found at ${receiptPath}` };
  }
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptPath, "utf-8"));
  } catch (err) {
    return { ok: false, code: "INVALID_RECEIPT", detail: `unreadable receipt: ${err.message}` };
  }
  if (!receipt || typeof receipt !== "object") {
    return { ok: false, code: "INVALID_RECEIPT", detail: "receipt JSON is not an object" };
  }
  if (receipt.status !== "PASS") {
    const failing = Array.isArray(receipt.checks)
      ? receipt.checks.filter((c) => c.status === "FAIL").map((c) => c.id).join(", ")
      : "unknown";
    return { ok: false, code: "GATE_BLOCKED", detail: `receipt status is ${receipt.status} (failing: ${failing})` };
  }
  const { treeHash } = measuredSync(profile, "receipt-tree-hash", () => computeTreeHash(root, { contractPath }), { nested: true });
  if (!receipt.treeHash || receipt.treeHash !== treeHash) {
    return {
      ok: false,
      code: "STALE_OR_FORGED_RECEIPT",
      detail: `treeHash mismatch (receipt=${String(receipt.treeHash || "missing").slice(0, 12)}, live=${treeHash.slice(0, 12)}) — re-run verify.mjs`,
    };
  }
  if (!Array.isArray(receipt.checks) || receipt.checks.length === 0) {
    return { ok: false, code: "INVALID_RECEIPT", detail: "receipt is missing a non-empty checks array" };
  }
  const validStatuses = new Set(["PASS", "FAIL", "SKIPPED"]);
  for (const c of receipt.checks) {
    if (!c || typeof c.id !== "string" || !validStatuses.has(c.status)) {
      return { ok: false, code: "INVALID_RECEIPT", detail: "receipt contains malformed check entry" };
    }
  }
  const failingChecks = receipt.checks.filter((c) => c.status === "FAIL");
  if (failingChecks.length > 0 || (receipt.summary && receipt.summary.fail !== 0)) {
    const failing = failingChecks.map((c) => c.id).join(", ") || "unknown";
    return { ok: false, code: "GATE_BLOCKED", detail: `receipt contains failing check(s): ${failing}` };
  }
  return { ok: true, code: "OK", detail: `fresh PASS receipt verified (treeHash=${treeHash.slice(0, 12)})` };
}

function parseRgb(str) {
  const m = String(str || "").match(
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d*(?:\.\d+)?)(%)?)?\s*\)/i
  );
  if (!m) return null;
  let a = 1;
  if (m[4] !== undefined) {
    a = Number(m[4]);
    if (m[5] === "%") a /= 100;
    a = Math.max(0, Math.min(1, a));
  }
  return [Number(m[1]), Number(m[2]), Number(m[3]), a];
}

function compositeOver([fr, fg, fb, fa], [br, bg, bb]) {
  return [
    fr * fa + br * (1 - fa),
    fg * fa + bg * (1 - fa),
    fb * fa + bb * (1 - fa),
  ];
}

function relativeLuminance([r, g, b]) {
  const f = (v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(fgStr, bgStr) {
  const fg = parseRgb(fgStr);
  const bg = parseRgb(bgStr);
  if (!fg || !bg) return null;
  const solidBg = bg[3] < 1 ? compositeOver(bg, [255, 255, 255]) : [bg[0], bg[1], bg[2]];
  const effectiveFg = fg[3] < 1 ? compositeOver(fg, solidBg) : [fg[0], fg[1], fg[2]];
  const l1 = relativeLuminance(effectiveFg);
  const l2 = relativeLuminance(solidBg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function auditDomElements({ textNodes = [], controls = [], images = [] } = {}) {
  const contrastFails = [];
  for (const node of textNodes) {
    const ratio = contrastRatio(node.fg, node.bg);
    if (ratio === null) continue;
    const isLarge = node.fontSizePx >= 24 || (node.fontSizePx >= 18.66 && Number(node.fontWeight) >= 700);
    const minRatio = isLarge ? 3.0 : 4.5;
    if (ratio < minRatio) {
      contrastFails.push(`${node.selector || "text"} (${ratio.toFixed(2)}:1 < ${minRatio}:1)`);
    }
  }

  const deadControls = [];
  for (const ctrl of controls) {
    const href = ctrl.href === null || ctrl.href === undefined ? null : String(ctrl.href).trim();
    const isDeadHref = ctrl.tag === "a" && (href === "" || href === "#" || /^javascript:/i.test(href));
    const isZeroSized = typeof ctrl.width === "number" && typeof ctrl.height === "number" && (ctrl.width <= 0 || ctrl.height <= 0);
    if (isDeadHref) deadControls.push(`<a href="${href}"> "${(ctrl.text || "").slice(0, 24)}"`);
    else if (isZeroSized) deadControls.push(`<${ctrl.tag}> 0x0 "${(ctrl.text || "").slice(0, 24)}"`);
  }

  const assetFails = [];
  for (const img of images) {
    if (img.alt === null || img.alt === undefined) {
      assetFails.push(`missing alt on ${img.src || "<img>"}`);
    }
    if (!img.complete || img.naturalWidth === 0) {
      assetFails.push(`broken/unloaded image ${img.src || "<img>"}`);
    }
  }

  return [
    {
      id: "browser-contrast",
      status: contrastFails.length === 0 ? "PASS" : "FAIL",
      detail: contrastFails.length === 0
        ? `all ${textNodes.length} checked text node(s) meet WCAG AA contrast`
        : `low contrast: ${contrastFails.slice(0, 3).join("; ")}`,
    },
    {
      id: "browser-dead-controls",
      status: deadControls.length === 0 ? "PASS" : "FAIL",
      detail: deadControls.length === 0
        ? `all ${controls.length} interactive control(s) wired and sized`
        : `dead control(s): ${deadControls.slice(0, 3).join("; ")}`,
    },
    {
      id: "browser-assets",
      status: assetFails.length === 0 ? "PASS" : "FAIL",
      detail: assetFails.length === 0
        ? `all ${images.length} image(s) loaded with alt text`
        : `asset issue(s): ${assetFails.slice(0, 3).join("; ")}`,
    },
  ];
}

function runShell(cmd, cwd, timeoutMs = 120_000, profile = null) {
  if (profile) profile.counters.commands += 1;
  const res = spawnSync(cmd, {
    cwd,
    shell: true,
    encoding: "utf-8",
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    exitCode: res.status ?? (res.error ? 1 : 0),
    stdout: (res.stdout || "").slice(-2000),
    stderr: (res.stderr || "").slice(-2000),
    error: res.error ? res.error.message : null,
  };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function httpRequest(port, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: urlPath, method, headers, timeout: 5000 },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// Fast first retries, then the original 150 ms cap. Exported so a test can pin
// the schedule without depending on wall-clock timing.
export const READINESS_DELAYS = Object.freeze([10, 25, 50, 100, 150]);

async function waitForServer(port, healthPath, child = null, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "no response";
  let attempt = 0;
  const delays = READINESS_DELAYS;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`server exited immediately with code ${child.exitCode} before becoming ready`);
    }
    try {
      const res = await httpRequest(port, "GET", healthPath);
      return res;
    } catch (err) {
      lastErr = err.message;
      const delay = delays[Math.min(attempt, delays.length - 1)];
      attempt += 1;
      const remaining = deadline - Date.now();
      if (remaining > 0) await new Promise((r) => setTimeout(r, Math.max(1, Math.min(delay, remaining))));
    }
  }
  throw new Error(`server did not become ready on 127.0.0.1:${port}${healthPath} within ${timeoutMs}ms (${lastErr})`);
}

function killProcessTree(child) {
  if (!child || child.killed || child.exitCode !== null || !child.pid) return false;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
    }
    return true;
  } catch {
    try { child.kill(); return true; } catch { return false; }
  }
}

async function runBrowserCheck(pw, targetUrl, checks, profile = null) {
  let browser;
  const browserTiming = { launches: 0, navigations: 0, snapshots: 0, closed: false };
  if (profile) profile.browser = browserTiming;
  try {
    browser = await measured(profile, "browser-launch", () => pw.chromium.launch({ headless: true }));
    browserTiming.launches += 1;
    const page = await browser.newPage();
    const consoleErrors = [];
    const networkErrors = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 400) networkErrors.push(`${res.status()} ${res.url()}`);
    });
    page.on("requestfailed", (req) => {
      networkErrors.push(`FAILED ${req.url()} (${req.failure()?.errorText || "network error"})`);
    });

    const snapshotDom = () => page.evaluate(() => {
      function parseBg(str) {
        const m = String(str || "").match(/rgba?\(\s*(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)[,\s]+(\d+(?:\.\d+)?)(?:[,/\s]+(\d*(?:\.\d+)?))?/i);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
      }
      function effectiveBg(el) {
        const layers = [];
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const parsed = parseBg(getComputedStyle(cur).backgroundColor);
          if (parsed && parsed[3] > 0) {
            layers.push(parsed);
            if (parsed[3] >= 1) break;
          }
          cur = cur.parentElement;
        }
        let acc = [255, 255, 255];
        for (let i = layers.length - 1; i >= 0; i--) {
          const [r, g, b, a] = layers[i];
          acc = [r * a + acc[0] * (1 - a), g * a + acc[1] * (1 - a), b * a + acc[2] * (1 - a)];
        }
        return `rgb(${Math.round(acc[0])}, ${Math.round(acc[1])}, ${Math.round(acc[2])})`;
      }
      const textNodes = [];
      for (const el of Array.from(document.querySelectorAll("h1,h2,h3,p,a,button,label,li,span")).slice(0, 80)) {
        const txt = (el.textContent || "").trim();
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        if (!txt || r.width === 0 || r.height === 0 || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
        const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/)[0] : "";
        textNodes.push({
          selector: el.tagName.toLowerCase() + (cls ? "." + cls : ""),
          fg: st.color,
          bg: effectiveBg(el),
          fontSizePx: parseFloat(st.fontSize) || 16,
          fontWeight: parseInt(st.fontWeight, 10) || 400,
        });
      }
      const controls = Array.from(document.querySelectorAll("a,button")).slice(0, 80).map((el) => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          href: el.getAttribute("href"),
          text: (el.textContent || "").trim(),
          width: r.width,
          height: r.height,
        };
      });
      const images = Array.from(document.querySelectorAll("img")).slice(0, 50).map((img) => ({
        src: img.getAttribute("src"),
        alt: img.getAttribute("alt"),
        complete: img.complete,
        naturalWidth: img.naturalWidth,
      }));
      return { textNodes, controls, images };
    });

    const overflows = [];
    const combinedSnapshot = { textNodes: [], controls: [], images: [] };
    for (const width of [360, 768, 1280]) {
      await measured(profile, "browser-navigate", async () => {
        await page.setViewportSize({ width, height: 800 });
        await page.goto(targetUrl, { waitUntil: "load", timeout: 15_000 });
      }, { occurrence: width, checkId: `viewport-${width}` });
      browserTiming.navigations += 1;
      const hasOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth
      );
      if (hasOverflow) overflows.push(`${width}px`);
      if (width === 360 || width === 1280) {
        const snap = await measured(profile, "browser-snapshot", () => snapshotDom(), { occurrence: width, nested: true });
        browserTiming.snapshots += 1;
        combinedSnapshot.textNodes.push(...snap.textNodes);
        combinedSnapshot.controls.push(...snap.controls);
        if (width === 1280) combinedSnapshot.images.push(...snap.images);
      }
    }

    checks.push({
      id: "browser-console",
      status: consoleErrors.length === 0 ? "PASS" : "FAIL",
      detail: consoleErrors.length === 0
        ? `0 console/page errors on ${targetUrl}`
        : `${consoleErrors.length} error(s): ${consoleErrors.slice(0, 2).join("; ").slice(0, 200)}`,
    });
    checks.push({
      id: "browser-network",
      status: networkErrors.length === 0 ? "PASS" : "FAIL",
      detail: networkErrors.length === 0
        ? `0 failed asset/network requests on ${targetUrl}`
        : `${networkErrors.length} failed request(s): ${networkErrors.slice(0, 2).join("; ").slice(0, 200)}`,
    });
    checks.push({
      id: "browser-overflow",
      status: overflows.length === 0 ? "PASS" : "FAIL",
      detail: overflows.length === 0
        ? "no horizontal overflow at 360/768/1280px"
        : `horizontal overflow detected at ${overflows.join(", ")}`,
    });
    checks.push(...auditDomElements(combinedSnapshot));
  } catch (err) {
    checks.push({
      id: "browser-check",
      status: "FAIL",
      detail: `browser check failed: ${err.message}`,
    });
  } finally {
    if (browser) {
      browserTiming.closed = false;
      await measured(profile, "browser-close", async () => {
        try {
          await browser.close();
          browserTiming.closed = true;
        } catch { /* close failed; flag stays false */ }
      });
    }
  }
}

async function probeServer(opts, checks, pw = null, profile = null) {
  const port = await getFreePort();
  const healthPath = opts.healthPath || "/";
  const serverTiming = { startupMs: null, readyHttp: null, requests: 0, cleanupMs: null, cleanupOk: false };
  if (profile) profile.server = serverTiming;
  const spawnStart = performance.now();
  const child = spawn(opts.startCmd, {
    cwd: opts.dir,
    shell: true,
    detached: process.platform !== "win32",
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderrTail = "";
  child.stderr.on("data", (d) => { stderrTail = (stderrTail + d.toString("utf-8")).slice(-1000); });
  const request = async (...args) => {
    serverTiming.requests += 1;
    const start = performance.now();
    try {
      return await httpRequest(...args);
    } finally {
      profileSpan(profile, "server-request", performance.now() - start, {
        occurrence: serverTiming.requests,
        nested: true,
      });
    }
  };
  try {
    const health = await measured(profile, "server-startup", () => waitForServer(port, healthPath, child), {
      checkId: "server-health",
      meta: undefined,
    });
    serverTiming.startupMs = Number((performance.now() - spawnStart).toFixed(3));
    serverTiming.readyHttp = health.status;
    const okHealth = health.status >= 200 && health.status < 400 && !STACK_TRACE_RE.test(health.body);
    checks.push({
      id: "server-health",
      status: okHealth ? "PASS" : "FAIL",
      detail: `GET ${healthPath} -> HTTP ${health.status}` +
        (STACK_TRACE_RE.test(health.body) ? " (stack trace leaked in body)" : ""),
    });

    // Malformed JSON probe: must not 500 or leak stack traces
    const jsonPath = opts.malformedJsonPath || opts.protectedPath || healthPath;
    const bad = await measured(profile, "server-malformed-json", () =>
      request(port, "POST", jsonPath, "{not-valid-json", {
        "Content-Type": "application/json",
      }), { checkId: "server-malformed-json" });
    const okMalformed = bad.status !== 500 && !STACK_TRACE_RE.test(bad.body);
    checks.push({
      id: "server-malformed-json",
      status: okMalformed ? "PASS" : "FAIL",
      detail: `POST ${jsonPath} (malformed JSON) -> HTTP ${bad.status}` +
        (STACK_TRACE_RE.test(bad.body) ? " (stack trace leaked)" : ""),
    });

    // Protected route probe: unauthenticated access must return 401 or 403
    if (opts.protectedPath) {
      const unauth = await measured(profile, "server-auth-guard", () =>
        request(port, "GET", opts.protectedPath), { checkId: "server-auth-guard" });
      const okAuth = unauth.status === 401 || unauth.status === 403;
      checks.push({
        id: "server-auth-guard",
        status: okAuth ? "PASS" : "FAIL",
        detail: `unauthenticated GET ${opts.protectedPath} -> HTTP ${unauth.status} (expected 401 or 403)`,
      });
    }

    // Slice 3: Hostile payload fuzzing (XSS reflection, SQL error leaks, 5xx crashes)
    if (Array.isArray(opts.fuzzPaths) && opts.fuzzPaths.length > 0) {
      const payloads = [
        { name: "xss", body: JSON.stringify({ title: '"><script>alert(1)</script>', q: '"><img src=x onerror=alert(1)>' }) },
        { name: "sqli", body: JSON.stringify({ title: "' OR '1'='1", q: "' UNION SELECT null--" }) },
        { name: "proto", body: '{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"isAdmin":true}}}' },
      ];
      const fuzzFails = [];
      for (const p of opts.fuzzPaths) {
        for (const payload of payloads) {
          const res = await request(port, "POST", p, payload.body, { "Content-Type": "application/json" });
          const ctype = String(res.headers["content-type"] || "").toLowerCase();
          const htmlSniffable = ctype === "" || ctype.includes("text/html") || ctype.includes("application/xhtml+xml");
          if (res.status >= 500) {
            fuzzFails.push(`${p} [${payload.name}] -> HTTP ${res.status}`);
          } else if (STACK_TRACE_RE.test(res.body) || SQL_ERROR_RE.test(res.body)) {
            fuzzFails.push(`${p} [${payload.name}] leaked internal error`);
          } else if (htmlSniffable && (res.body.includes("<script>alert(1)</script>") || res.body.includes("onerror=alert(1)"))) {
            fuzzFails.push(`${p} [${payload.name}] reflected unescaped HTML`);
          }
        }
      }
      checks.push({
        id: "server-fuzz",
        status: fuzzFails.length === 0 ? "PASS" : "FAIL",
        detail: fuzzFails.length === 0
          ? `${opts.fuzzPaths.length} endpoint(s) passed XSS-reflection/SQL-error/5xx fuzzing`
          : `fuzz failure(s): ${fuzzFails.slice(0, 3).join("; ")}`,
      });
    }

    // Slice 3: Declarative multi-user IDOR probe (with User-A control + GET/DELETE checks)
    if (opts.idorProbe && opts.idorProbe.createPath && opts.idorProbe.resourcePathTemplate) {
      const ip = opts.idorProbe;
      if (!String(ip.resourcePathTemplate).includes("{id}")) {
        checks.push({
          id: "server-idor",
          status: "FAIL",
          detail: `idorProbe.resourcePathTemplate must contain "{id}" (got ${ip.resourcePathTemplate})`,
        });
      } else {
        const created = await request(
          port,
          ip.method || "POST",
          ip.createPath,
          JSON.stringify(ip.body || { title: "idor-probe" }),
          { "Content-Type": "application/json", ...(ip.userAHeaders || {}) }
        );
        let createdId = null;
        try {
          const parsed = JSON.parse(created.body);
          createdId = parsed?.id ?? parsed?.data?.id ?? parsed?.item?.id ?? null;
        } catch { /* handled below */ }
        if (created.status < 200 || created.status >= 300 || createdId === null) {
          checks.push({
            id: "server-idor",
            status: "FAIL",
            detail: `User A create at ${ip.createPath} failed (HTTP ${created.status}, id=${createdId})`,
          });
        } else {
          const targetPath = ip.resourcePathTemplate.replace("{id}", encodeURIComponent(String(createdId)));
          const ownerCheck = await request(port, "GET", targetPath, null, ip.userAHeaders || {});
          if (ownerCheck.status < 200 || ownerCheck.status >= 300) {
            checks.push({
              id: "server-idor",
              status: "FAIL",
              detail: `User A control GET ${targetPath} failed (HTTP ${ownerCheck.status}, expected 2xx)`,
            });
          } else {
            const methods = Array.isArray(ip.probeMethods) && ip.probeMethods.length > 0 ? ip.probeMethods : ["GET", "DELETE"];
            const idorFails = [];
            for (const m of methods) {
              const cross = await request(port, m, targetPath, null, ip.userBHeaders || {});
              const blocked = cross.status === 401 || cross.status === 403 || cross.status === 404 || cross.status === 405;
              if (!blocked) {
                idorFails.push(`User B ${m} ${targetPath} -> HTTP ${cross.status} (expected 401/403/404)`);
              }
            }
            checks.push({
              id: "server-idor",
              status: idorFails.length === 0 ? "PASS" : "FAIL",
              detail: idorFails.length === 0
                ? `User A control 2xx verified; User B blocked on ${methods.join("/")} ${targetPath}`
                : idorFails.join("; "),
            });
          }
        }
      }
    }

    if (pw && !opts.skipBrowser) {
      await runBrowserCheck(pw, `http://127.0.0.1:${port}${healthPath}`, checks, profile);
    }
  } catch (err) {
    checks.push({
      id: "server-boot",
      status: "FAIL",
      detail: `${err.message}${stderrTail ? ` | stderr: ${stderrTail.trim()}` : ""}`,
    });
  } finally {
    const cleanupStart = performance.now();
    serverTiming.cleanupOk = killProcessTree(child);
    serverTiming.cleanupMs = Number((performance.now() - cleanupStart).toFixed(3));
    profileSpan(profile, "server-cleanup", serverTiming.cleanupMs, { checkId: "server-cleanup" });
  }
}

function parseArgs(argv) {
  const opts = {
    dir: ".",
    contract: null,
    out: null,
    profile: null,
    testCmd: null,
    buildCmd: null,
    startCmd: null,
    healthPath: null,
    protectedPath: null,
    malformedJsonPath: null,
    skipBrowser: false,
    checkReceipt: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") { opts.help = true; continue; }
    if (arg === "--skip-browser") { opts.skipBrowser = true; continue; }
    if (arg === "--check-receipt") { opts.checkReceipt = true; continue; }
    const next = argv[i + 1];
    if (next === undefined) throw new Error(`missing value for ${arg}`);
    if (arg === "--dir") { opts.dir = next; i++; }
    else if (arg === "--contract") { opts.contract = next; i++; }
    else if (arg === "--out") { opts.out = next; i++; }
    else if (arg === "--profile") { opts.profile = next; i++; }
    else if (arg === "--test-cmd") { opts.testCmd = next; i++; }
    else if (arg === "--build-cmd") { opts.buildCmd = next; i++; }
    else if (arg === "--start-cmd") { opts.startCmd = next; i++; }
    else if (arg === "--health-path") { opts.healthPath = next; i++; }
    else if (arg === "--protected-path") { opts.protectedPath = next; i++; }
    else if (arg === "--malformed-json-path") { opts.malformedJsonPath = next; i++; }
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function usage() {
  return [
    `one-shot verify v${VERSION} — executable release-gate verifier`,
    "",
    "Usage: node verify.mjs [options]",
    "  --dir <path>                Project directory (default: .)",
    "  --contract <path>           Contract JSON path (default: <dir>/one-shot-work/contract.json)",
    "  --out <path>                Receipt output path (default: <dir>/one-shot-work/GATE-RECEIPT.json)",
    "  --profile <path>            Write an opt-in JSON timing profile (fresh file, outside the project)",
    "  --check-receipt             Fast tamper/freshness check of existing GATE-RECEIPT.json against treeHash",
    "  --test-cmd <cmd>            Test command to execute",
    "  --build-cmd <cmd>           Build command to execute",
    "  --start-cmd <cmd>           Server start command (receives random PORT env)",
    "  --health-path <path>        Health endpoint path for server probe (default: /)",
    "  --protected-path <path>     Protected endpoint that must reject unauth with 401/403",
    "  --malformed-json-path <p>   Endpoint to probe with malformed JSON (default: protected or health)",
    "  --skip-browser              Skip optional Playwright browser check",
    "  -h, --help                  Show this help and exit 0",
  ].join("\n");
}

/**
 * Shared structural checks (G5). Each returns null when not configured, so the
 * receipt keeps exactly the check IDs the contract asks for.
 */
function deliverablesCheck(root, contract) {
  if (!Array.isArray(contract?.deliverables) || contract.deliverables.length === 0) return null;
  const badDeliverables = [];
  const realRoot = fs.realpathSync(root);
  for (const rel of contract.deliverables) {
    const full = path.resolve(root, String(rel));
    if (!fs.existsSync(full)) {
      badDeliverables.push(String(rel));
      continue;
    }
    let realFull;
    try {
      realFull = fs.realpathSync(full);
    } catch {
      badDeliverables.push(String(rel));
      continue;
    }
    if (!isInsideRoot(realRoot, realFull) || !fs.statSync(realFull).isFile()) {
      badDeliverables.push(String(rel));
    }
  }
  return {
    id: "deliverables",
    status: badDeliverables.length === 0 ? "PASS" : "FAIL",
    detail: badDeliverables.length === 0
      ? `${contract.deliverables.length}/${contract.deliverables.length} deliverable(s) present on disk`
      : `missing or invalid deliverable(s): ${badDeliverables.join(", ")}`,
  };
}

function symlinkCheck(issues) {
  if (!issues || issues.length === 0) return null;
  return { id: "symlink-safety", status: "FAIL", detail: issues.slice(0, 3).join("; ") };
}

function diffScopeCheck(contract, baseline, baselineError, digestsByRel) {
  const configured = Array.isArray(contract?.allowedFiles) || Array.isArray(contract?.protectedFiles);
  if (!configured) return null;
  if (baselineError) return { id: "diff-scope", status: "FAIL", detail: baselineError };
  if (!baseline || !baseline.files) {
    return {
      id: "diff-scope",
      status: "FAIL",
      detail: "allowedFiles/protectedFiles configured but one-shot-work/baseline.json is missing",
    };
  }
  const normRel = (p) => path.posix.normalize(String(p).replace(/\\/g, "/")).replace(/^\.\//, "");
  const allowed = Array.isArray(contract.allowedFiles) ? new Set(contract.allowedFiles.map(normRel)) : null;
  const protectedSet = new Set((contract.protectedFiles || []).map(normRel));
  const violations = [];
  for (const [rel, origSha] of Object.entries(baseline.files)) {
    const curSha = digestsByRel.get(rel);
    const changed = curSha !== origSha;
    if (changed && protectedSet.has(rel)) violations.push(`protected file modified: ${rel}`);
    else if (changed && allowed && !allowed.has(rel)) violations.push(`unwhitelisted edit: ${rel}`);
  }
  for (const rel of digestsByRel.keys()) {
    if (!(rel in baseline.files)) {
      if (protectedSet.has(rel)) violations.push(`protected file created: ${rel}`);
      else if (allowed && !allowed.has(rel)) violations.push(`unwhitelisted new file: ${rel}`);
    }
  }
  return {
    id: "diff-scope",
    status: violations.length === 0 ? "PASS" : "FAIL",
    detail: violations.length === 0
      ? "all changes stay within allowedFiles / protectedFiles stay byte-identical"
      : violations.slice(0, 3).join("; "),
  };
}

function testFloorCheck(contract, baseline, baselineError, actual) {
  const configured = typeof contract?.minTestCount === "number" || typeof contract?.minTestDelta === "number";
  if (!configured) return null;
  if (typeof contract.minTestDelta === "number" && (baselineError || typeof baseline?.testCount !== "number")) {
    return {
      id: "test-count-floor",
      status: "FAIL",
      detail: baselineError || "minTestDelta configured but one-shot-work/baseline.json (testCount) is missing",
    };
  }
  const required = Math.max(
    typeof contract.minTestCount === "number" ? contract.minTestCount : 0,
    (typeof baseline?.testCount === "number" ? baseline.testCount : 0) +
      (typeof contract.minTestDelta === "number" ? contract.minTestDelta : 0)
  );
  return {
    id: "test-count-floor",
    status: actual >= required ? "PASS" : "FAIL",
    detail: `${actual} non-commented test definition(s) found (required >= ${required})`,
  };
}

/** A pre-command failure survives; a later failure replaces an earlier pass. */
function mergeCheck(pre, post) {
  if (!pre) return post;
  if (!post) return pre;
  if (pre.status === "FAIL" && post.status !== "FAIL") {
    return { ...pre, detail: `before commands: ${pre.detail}` };
  }
  if (post.status === "FAIL") return post;
  return pre;
}

function relOf(root, full) {
  // One normalization for every digest and report path: computeTreeHash,
  // checkReceipt and readHashScan must agree byte-for-byte, including on POSIX
  // filenames that contain a literal backslash.
  return path.relative(root, full).replace(/\\/g, "/");
}

function countTestsInText(stripped, ext) {
  if (ext === ".py") {
    const m = stripped.match(/^\s*(?:async\s+)?def\s+test_\w+\s*\(/gm);
    return m ? m.length : 0;
  }
  const noStrings = stripJsStrings(stripped);
  const m = noStrings.match(/(?:^|[^\w$.])(?:test|it)(?:\.only)?\s*\(/gm);
  return m ? m.length : 0;
}

/**
 * Pre-command content scan: only run when at least one command or probe could
 * write, so a legitimate fix is not certified by post-command bytes alone and an
 * earlier failure is retained. Read-only trees skip this pass.
 */
function scanTextOnly(root, files) {
  const secretHits = [];
  const placeholderHits = [];
  let bytesRead = 0;
  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!CODE_AND_CONFIG_EXTS.has(ext)) continue;
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    if (stat.size > MAX_SCAN_FILE_BYTES) continue;
    let raw;
    try {
      raw = fs.readFileSync(file, "utf-8");
    } catch {
      continue;
    }
    bytesRead += Buffer.byteLength(raw, "utf-8");
    const rel = relOf(root, file);
    // Fast path: stripping cannot create a new secret-shaped token except for
    // the PEM header, whose character class allows spaces — a block comment
    // spliced inside the header becomes a space and completes the match. Any
    // file mentioning a PEM header therefore takes the slow path.
    if (SECRET_RE.test(raw) || raw.includes("-----BEGIN")) {
      const m = SECRET_RE.exec(stripComments(raw, ext));
      if (m) secretHits.push(`${rel}: ${m[0].slice(0, 12)}...`);
    }
    if (ext === ".html" || ext === ".htm") {
      const vis = visibleHtmlText(raw);
      for (const phrase of BANNED_HTML_PHRASES) {
        if (vis.includes(phrase)) placeholderHits.push(`${rel}: "${phrase}"`);
      }
    }
  }
  return { secretHits, placeholderHits, bytesRead };
}

/**
 * Final stable pass: enumerate once, read each file once as bytes, compute the
 * per-file SHA-256 (and the receipt tree hash from those same bytes), decode only
 * for the checks that need text, and count tests from the same decoded text.
 * Extras (contract, baseline) are appended after the file list in the original order.
 */
function readHashScan(root, files, { contractPath, baselinePath }) {
  const digests = new Map();
  const secretHits = [];
  const placeholderHits = [];
  const errors = [];
  let envFiles = 0;
  let testCount = 0;
  let bytesRead = 0;
  const hash = crypto.createHash("sha256");
  for (const file of files) {
    const rel = relOf(root, file);
    let bytes;
    try {
      bytes = fs.readFileSync(file);
    } catch (err) {
      errors.push(`unreadable during verification: ${rel} (${err.code || err.message})`);
      continue;
    }
    digests.set(rel, crypto.createHash("sha256").update(bytes).digest("hex"));
    hash.update(rel + "\0" + digests.get(rel) + "\n");
    const ext = path.extname(file).toLowerCase();
    if (path.basename(file) === ".env") envFiles += 1;
    // Test counting happens before the scan size cap: a large test file must
    // still satisfy the floor (countTestDefinitions has no cap either).
    if (TEST_FILE_RE.test(rel) && [".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".py"].includes(ext)) {
      testCount += countTestsInText(stripComments(bytes.toString("utf-8"), ext), ext);
    }
    if (!CODE_AND_CONFIG_EXTS.has(ext) || bytes.length > MAX_SCAN_FILE_BYTES) continue;
    bytesRead += bytes.length;
    const raw = bytes.toString("utf-8");
    // PEM headers can be completed by comment-stripping (space class), so they
    // always take the slow path; other patterns cannot be created by removal.
    const stripped = (SECRET_RE.test(raw) || raw.includes("-----BEGIN")) ? stripComments(raw, ext) : raw;
    const m = SECRET_RE.exec(stripped);
    if (m) secretHits.push(`${rel}: ${m[0].slice(0, 12)}...`);
    if (ext === ".html" || ext === ".htm") {
      const vis = visibleHtmlText(raw);
      for (const phrase of BANNED_HTML_PHRASES) {
        if (vis.includes(phrase)) placeholderHits.push(`${rel}: "${phrase}"`);
      }
    }
  }
  const extras = [];
  for (const [label, p] of [["contract", contractPath], ["baseline", baselinePath]]) {
    if (!p) continue;
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        const bytes = fs.readFileSync(p);
        extras.push({ label, path: p, bytes });
      }
    } catch (err) {
      errors.push(`unreadable ${label} during verification (${err.code || err.message})`);
    }
  }
  for (const extra of extras) {
    hash.update(relOf(root, extra.path) + "\0" +
      crypto.createHash("sha256").update(extra.bytes).digest("hex") + "\n");
  }
  return {
    treeHash: hash.digest("hex"),
    fileCount: files.length,
    digests,
    secretHits,
    placeholderHits,
    envFiles,
    testCount,
    errors,
    bytesRead,
    extras,
  };
}

export async function runVerify(rawOpts) {
  const root = path.resolve(rawOpts.dir || ".");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`project directory not found: ${root}`);
  }

  const contractPath = rawOpts.contract
    ? path.resolve(rawOpts.contract)
    : path.join(root, "one-shot-work", "contract.json");
  const outPath = rawOpts.out
    ? path.resolve(rawOpts.out)
    : path.join(root, "one-shot-work", "GATE-RECEIPT.json");
  const profile = startProfile(rawOpts.profile ?? null, { root, contractPath, outPath });
  try {
  let contract = null;
  const checks = [];

  let preContractBytes = null;
  if (fs.existsSync(contractPath)) {
    try {
      preContractBytes = fs.readFileSync(contractPath);
      contract = JSON.parse(preContractBytes.toString("utf-8"));
      checks.push({ id: "contract-parse", status: "PASS", detail: `loaded ${path.relative(root, contractPath)}` });
    } catch (err) {
      checks.push({ id: "contract-parse", status: "FAIL", detail: `invalid JSON in ${contractPath}: ${err.message}` });
    }
  }

  const opts = {
    dir: root,
    testCmd: rawOpts.testCmd ?? contract?.testCmd ?? null,
    buildCmd: rawOpts.buildCmd ?? contract?.buildCmd ?? null,
    startCmd: rawOpts.startCmd ?? contract?.startCmd ?? null,
    healthPath: rawOpts.healthPath ?? contract?.healthPath ?? "/",
    protectedPath: rawOpts.protectedPath ?? contract?.protectedPath ?? null,
    malformedJsonPath: rawOpts.malformedJsonPath ?? contract?.malformedJsonPath ?? null,
    fuzzPaths: contract?.fuzzPaths ?? null,
    idorProbe: contract?.idorProbe ?? null,
    skipBrowser: Boolean(rawOpts.skipBrowser),
  };

  const hasWriters = Boolean(
    (Array.isArray(contract?.criteria) && contract.criteria.length > 0) ||
    opts.buildCmd || opts.testCmd || opts.startCmd
  );
  // A digest-based pre-check needs the pre-command inventory. A read-only tree
  // with no such check needs exactly one walk, in the final phase.
  const wantsPreDigests = Array.isArray(contract?.allowedFiles) || Array.isArray(contract?.protectedFiles) ||
    typeof contract?.minTestCount === "number" || typeof contract?.minTestDelta === "number";
  const needPreWalk = hasWriters || wantsPreDigests;
  const symlinkIssues = [];
  const preIoIssues = [];
  const preFiles = needPreWalk
    ? measuredSync(profile, "walk", () => walkFiles(root, symlinkIssues, preIoIssues))
    : null;
  if (profile && preFiles) profile.counters.files = preFiles.length;

  // Pre-command inventory checks: structural findings are retained, not reset.
  const preChecks = [needPreWalk ? symlinkCheck(symlinkIssues) : null, deliverablesCheck(root, contract)];
  const baselinePath = path.join(root, "one-shot-work", "baseline.json");
  let baseline = null;
  let baselineError = null;
  let baselineBytes = null;
  if (fs.existsSync(baselinePath)) {
    try {
      baselineBytes = fs.readFileSync(baselinePath);
      baseline = JSON.parse(baselineBytes.toString("utf-8"));
    } catch (err) {
      baselineError = `invalid JSON in baseline.json: ${err.message}`;
    }
  }
  if (wantsPreDigests && preFiles) {
    if (Array.isArray(contract?.allowedFiles) || Array.isArray(contract?.protectedFiles)) {
      const preDigests = new Map(preFiles.map((f) => [relOf(root, f), sha256File(f)]));
      preChecks.push(diffScopeCheck(contract, baseline, baselineError, preDigests));
    }
    if (typeof contract?.minTestCount === "number" || typeof contract?.minTestDelta === "number") {
      preChecks.push(testFloorCheck(contract, baseline, baselineError, countTestDefinitions(root, preFiles)));
    }
  }
  const preById = new Map();
  for (const check of preChecks) {
    if (!check) continue;
    checks.push(check);
    preById.set(check.id, check);
  }

  // Content checks before commands only when something could write. A read-only
  // tree needs exactly one pass and cannot clear an earlier failure.
  const preContent = hasWriters && preFiles
    ? measuredSync(profile, "pre-content-scan", () => scanTextOnly(root, preFiles))
    : null;

  // 2. Contract acceptance criteria commands
  if (Array.isArray(contract?.criteria)) {
    for (let __i = 0; __i < contract.criteria.length; __i++) {
      const item = contract.criteria[__i];
      if (!item || typeof item !== "object" || typeof item.check !== "string" || !item.check.trim()) {
        checks.push({
          id: `criterion-${item?.id || "unnamed"}`,
          status: "FAIL",
          detail: `${item?.criterion || "criterion"} is missing a non-empty 'check' command`,
        });
        continue;
      }
      const r = measuredSync(profile, "criterion", () => runShell(item.check, root, 120_000, profile), {
        occurrence: __i + 1,
        checkId: `criterion-${item.id || "unnamed"}`,
      });
      checks.push({
        id: `criterion-${item.id || "unnamed"}`,
        status: r.exitCode === 0 ? "PASS" : "FAIL",
        detail: r.exitCode === 0
          ? `${item.criterion || item.check} (exit 0)`
          : `${item.criterion || item.check} failed (exit ${r.exitCode}): ${(r.stderr || r.stdout || r.error || "").trim().slice(0, 200)}`,
      });
    }
  }

  // 3. Project build & test commands
  if (opts.buildCmd) {
    const r = measuredSync(profile, "build", () => runShell(opts.buildCmd, root, 120_000, profile));
    checks.push({
      id: "build",
      status: r.exitCode === 0 ? "PASS" : "FAIL",
      detail: r.exitCode === 0
        ? `build command exited 0`
        : `build failed (exit ${r.exitCode}): ${(r.stderr || r.stdout || r.error || "").trim().slice(0, 200)}`,
    });
  }
  if (opts.testCmd) {
    const r = measuredSync(profile, "tests", () => runShell(opts.testCmd, root, 120_000, profile));
    checks.push({
      id: "tests",
      status: r.exitCode === 0 ? "PASS" : "FAIL",
      detail: r.exitCode === 0
        ? `test command exited 0`
        : `tests failed (exit ${r.exitCode}): ${(r.stderr || r.stdout || r.error || "").trim().slice(0, 200)}`,
    });
  }

  // Load optional Playwright once if browser check is enabled
  let pw = null;
  if (!opts.skipBrowser) {
    pw = await measured(profile, "playwright-import", async () => {
      try { return await import("playwright"); } catch { return null; }
    });
  }

  // 4. Live server probe (also runs fuzz/IDOR + Playwright against live URL if available)
  if (opts.startCmd) {
    await probeServer(opts, checks, pw, profile);
  }

  // 5. Final phase: every writer has run. Enumerate again, read each file once,
  // and resolve receipt checks against the final tree.
  const postSymlink = [];
  const postIoIssues = [];
  const postFiles = measuredSync(profile, "final-walk", () => walkFiles(root, postSymlink, postIoIssues));
  const pass = measuredSync(profile, "final-pass", () =>
    readHashScan(root, postFiles, { contractPath, baselinePath }));
  if (profile) {
    profile.counters.files = postFiles.length;
    profile.counters.bytesScanned = pass.bytesRead;
  }

  const stability = [...pass.errors, ...preIoIssues, ...postIoIssues];
  if (preFiles) {
    // Files present before the commands and absent afterwards were removed by a
    // writer; the final tree no longer contains what the pre-checks certified.
    const postSet = new Set(postFiles.map((f) => relOf(root, f)));
    for (const file of preFiles) {
      const rel = relOf(root, file);
      if (!postSet.has(rel)) stability.push(`removed during verification: ${rel}`);
    }
  }
  const contractBytesFinal = fs.existsSync(contractPath) && fs.statSync(contractPath).isFile()
    ? fs.readFileSync(contractPath) : null;
  if ((preContractBytes === null) !== (contractBytesFinal === null) ||
      (preContractBytes && contractBytesFinal && !preContractBytes.equals(contractBytesFinal))) {
    stability.push("contract.json changed during verification");
  }
  const baselineBytesFinal = fs.existsSync(baselinePath) && fs.statSync(baselinePath).isFile()
    ? fs.readFileSync(baselinePath) : null;
  if ((baselineBytes === null) !== (baselineBytesFinal === null) ||
      (baselineBytes && baselineBytesFinal && !baselineBytes.equals(baselineBytesFinal))) {
    stability.push("baseline.json changed during verification");
  }

  const postChecks = [
    symlinkCheck(postSymlink),
    deliverablesCheck(root, contract),
    Array.isArray(contract?.allowedFiles) || Array.isArray(contract?.protectedFiles)
      ? diffScopeCheck(contract, baseline, baselineError, pass.digests) : null,
    typeof contract?.minTestCount === "number" || typeof contract?.minTestDelta === "number"
      ? testFloorCheck(contract, baseline, baselineError, pass.testCount) : null,
  ];
  for (const post of postChecks) {
    if (!post) continue;
    const pre = preById.get(post.id);
    if (!pre) {
      // A check that only the final tree can trip (for example a symlink created
      // by the build) is inserted in its canonical position.
      const anchor = checks.findIndex((c) => c.id === "contract-parse");
      checks.splice(anchor + 1, 0, post);
      preById.set(post.id, post);
      continue;
    }
    const merged = mergeCheck(pre, post);
    pre.status = merged.status;
    pre.detail = merged.detail;
  }

  const gitignorePath = path.join(root, ".gitignore");
  const gitignoreText = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, "utf-8") : "";
  const envIgnored = gitignoreIgnoresEnv(gitignoreText);
  if (pass.envFiles > 0 && !envIgnored) {
    const rels = postFiles.filter((f) => path.basename(f) === ".env").map((f) => relOf(root, f));
    checks.push({
      id: "env-gitignore",
      status: "FAIL",
      detail: `${rels.slice(0, 3).join(", ")} exists but .gitignore does not ignore .env`,
    });
  } else {
    checks.push({
      id: "env-gitignore",
      status: "PASS",
      detail: pass.envFiles > 0 ? ".env is ignored by .gitignore" : "no unignored .env in project",
    });
  }

  const secretFail = (preContent && preContent.secretHits.length > 0) || pass.secretHits.length > 0;
  const secretDetail = preContent && preContent.secretHits.length > 0
    ? `secret literal(s) found before commands: ${preContent.secretHits.slice(0, 3).join("; ")}`
    : `secret literal(s) found: ${pass.secretHits.slice(0, 3).join("; ")}`;
  checks.push({
    id: "secrets-scan",
    status: secretFail ? "FAIL" : "PASS",
    detail: secretFail ? secretDetail : `no secret literals found across ${postFiles.length} file(s)`,
  });

  const placeholderFail = (preContent && preContent.placeholderHits.length > 0) || pass.placeholderHits.length > 0;
  const placeholderDetail = preContent && preContent.placeholderHits.length > 0
    ? `banned placeholder(s) found before commands: ${preContent.placeholderHits.slice(0, 3).join("; ")}`
    : `banned placeholder(s) in visible HTML: ${pass.placeholderHits.slice(0, 3).join("; ")}`;
  checks.push({
    id: "placeholders-scan",
    status: placeholderFail ? "FAIL" : "PASS",
    detail: placeholderFail ? placeholderDetail : "no banned placeholder copy in visible HTML",
  });

  // 6. Optional browser check (for static HTML when no live server ran)
  const __browserStart = profile ? performance.now() : 0;
  if (!opts.skipBrowser) {
    if (!pw) {
      checks.push({
        id: "browser-check",
        status: "SKIPPED",
        detail: "playwright not installed in this environment",
      });
    } else if (!opts.startCmd) {
      const indexHtml = postFiles.find((f) => path.basename(f).toLowerCase() === "index.html");
      if (indexHtml) {
        await runBrowserCheck(pw, pathToFileURL(indexHtml).href, checks, profile);
      } else {
        checks.push({
          id: "browser-check",
          status: "SKIPPED",
          detail: "no startCmd or index.html to open in browser",
        });
      }
    }
  }
  profileSpan(profile, "static-browser", performance.now() - __browserStart, { skipped: Boolean(opts.skipBrowser) });

  if (stability.length > 0) {
    checks.push({
      id: "input-stability",
      status: "FAIL",
      detail: stability.slice(0, 3).join("; "),
    });
  }

  const treeHash = pass.treeHash;
  const fileCount = pass.fileCount;

  const summary = {
    pass: checks.filter((c) => c.status === "PASS").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
    skipped: checks.filter((c) => c.status === "SKIPPED").length,
  };
  const receipt = {
    version: VERSION,
    status: summary.fail === 0 ? "PASS" : "BLOCKED",
    timestamp: new Date().toISOString(),
    projectDir: root,
    treeHash,
    fileCount,
    summary,
    checks,
  };

  measuredSync(profile, "receipt-write", () => {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2) + "\n", "utf-8");
  });

  const finished = profile ? finishProfile(profile, { complete: true }) : null;
  if (finished && finished.writeError) {
    throw profileError(`profile write failed: ${finished.writeError}`, "PROFILE_WRITE");
  }
  return { receipt, outPath };
  } catch (err) {
    if (profile) finishProfile(profile, { complete: false, error: err.message });
    throw err;
  }
}

export async function runVerifyCli(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    console.error(usage());
    return 2;
  }
  if (opts.help) {
    console.log(usage());
    return 0;
  }
  if (opts.checkReceipt) {
    const root = path.resolve(opts.dir || ".");
    const contractPath = opts.contract
      ? path.resolve(opts.contract)
      : path.join(root, "one-shot-work", "contract.json");
    const receiptPath = opts.out
      ? path.resolve(opts.out)
      : path.join(root, "one-shot-work", "GATE-RECEIPT.json");
    let profile;
    try {
      profile = startProfile(opts.profile ?? null, { root, contractPath, outPath: receiptPath });
    } catch (err) {
      console.error(`ERROR: ${err.message}`);
      return 2;
    }
    const r = measuredSync(profile, "receipt-validate", () =>
      checkReceipt(root, opts.out, { contractPath: opts.contract, profile }), { checkId: "check-receipt" });
    const finished = profile ? finishProfile(profile, { complete: true }) : null;
    if (finished && finished.writeError) {
      console.error(`ERROR: profile write failed: ${finished.writeError}`);
      return 2;
    }
    if (r.ok) {
      console.log(`RECEIPT: ${r.code} — ${r.detail}`);
      return 0;
    }
    console.error(`RECEIPT: ${r.code} — ${r.detail}`);
    return 1;
  }
  try {
    const { receipt, outPath } = await runVerify(opts);
    for (const c of receipt.checks) {
      console.log(`${c.status.padEnd(7)} ${c.id}: ${c.detail}`);
    }
    console.log(`GATE: ${receipt.status} (${receipt.summary.pass} pass, ${receipt.summary.fail} fail, ${receipt.summary.skipped} skipped, treeHash=${receipt.treeHash.slice(0, 12)}) -> ${outPath}`);
    return receipt.status === "PASS" ? 0 : 1;
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    return 2;
  }
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
if (isMainModule(import.meta.url)) {
  process.exitCode = await runVerifyCli(process.argv.slice(2));
}
