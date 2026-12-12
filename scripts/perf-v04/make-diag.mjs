#!/usr/bin/env node
/**
 * scripts/perf-v04/make-diag.mjs — build a diagnostic-only copy of verify.mjs with
 * monotonic stage marks. The copy is never used as a timing reference for the
 * public command; it produces the per-stage table G1 requires.
 *
 * Every insertion is anchored to an exact baseline string and must apply exactly
 * once, otherwise this script fails loudly (a silent no-op looks like a working
 * instrument).
 *
 * Usage:
 *   node scripts/perf-v04/make-diag.mjs --src <verify.mjs> --out <verify-diag.mjs> [--diff <file>]
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const INSERTIONS = [
  {
    id: "imports",
    anchor: 'import { fileURLToPath, pathToFileURL } from "node:url";\n',
    replacement: 'import { fileURLToPath, pathToFileURL } from "node:url";\nimport { performance } from "node:perf_hooks";\n',
  },
  {
    id: "start",
    anchor: "  let contract = null;\n  const checks = [];\n",
    replacement: "  let contract = null;\n  const checks = [];\n  const __marks = [];\n  const __mark = (id) => __marks.push([id, performance.now()]);\n  __mark(\"start\");\n",
  },
  {
    id: "walk",
    anchor: "  const allFiles = walkFiles(root, symlinkIssues);\n",
    replacement: "  const allFiles = walkFiles(root, symlinkIssues);\n  __mark(\"walk\");\n",
  },
  {
    id: "deliverables",
    anchor: "  // Slice 2: Brownfield diff-scope & test-count floor\n",
    replacement: "  __mark(\"deliverables\");\n  // Slice 2: Brownfield diff-scope & test-count floor\n",
  },
  {
    id: "scope",
    anchor: "  // 2. Contract acceptance criteria commands\n",
    replacement: "  __mark(\"scope\");\n  // 2. Contract acceptance criteria commands\n",
  },
  {
    id: "criteria",
    anchor: "  // 3. Project build & test commands\n",
    replacement: "  __mark(\"criteria\");\n  // 3. Project build & test commands\n",
  },
  {
    id: "buildTests",
    anchor: "  // Load optional Playwright once if browser check is enabled\n",
    replacement: "  __mark(\"build-tests\");\n  // Load optional Playwright once if browser check is enabled\n",
  },
  {
    id: "server",
    anchor: "  // 5. Static security & hygiene checks (.env at root or nested, secrets, visible HTML placeholders)\n",
    replacement: "  __mark(\"server\");\n  // 5. Static security & hygiene checks (.env at root or nested, secrets, visible HTML placeholders)\n",
  },
  {
    id: "staticScan",
    anchor: "  // 6. Optional browser check (for static HTML when no live server ran)\n",
    replacement: "  __mark(\"static-scan\");\n  // 6. Optional browser check (for static HTML when no live server ran)\n",
  },
  {
    id: "browserStatic",
    anchor: "  const { treeHash, fileCount } = computeTreeHash(root, { contractPath });\n",
    replacement: "  __mark(\"browser-static\");\n  const { treeHash, fileCount } = computeTreeHash(root, { contractPath });\n  __mark(\"tree-hash\");\n",
  },
  {
    id: "receiptWrite",
    anchor: "  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2) + \"\\n\", \"utf-8\");\n",
    replacement: "  fs.writeFileSync(outPath, JSON.stringify(receipt, null, 2) + \"\\n\", \"utf-8\");\n  __mark(\"receipt-write\");\n",
  },
  {
    id: "flush",
    anchor: "  return { receipt, outPath };\n",
    replacement: "  if (process.env.V04_DIAG_OUT) {\n    fs.writeFileSync(process.env.V04_DIAG_OUT, JSON.stringify(__marks) + \"\\n\");\n  }\n  return { receipt, outPath };\n",
  },
];

function main() {
  const args = process.argv.slice(2);
  let src = null;
  let out = null;
  let diff = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--src") src = path.resolve(args[++i]);
    else if (args[i] === "--out") out = path.resolve(args[++i]);
    else if (args[i] === "--diff") diff = path.resolve(args[++i]);
    else throw new Error(`unknown argument: ${args[i]}`);
  }
  if (!src || !out) throw new Error("--src and --out are required");
  const CR = String.fromCharCode(13);
  const LF = String.fromCharCode(10);
  const rawOriginal = fs.readFileSync(src, "utf-8");
  const usedCrlf = rawOriginal.includes(CR + LF);
  const original = rawOriginal.split(CR + LF).join(LF);
  let text = original;
  const applied = [];
  for (const ins of INSERTIONS) {
    const count = text.split(ins.anchor).length - 1;
    if (count !== 1) throw new Error(`anchor ${ins.id} matched ${count} times (must be exactly 1)`);
    text = text.replace(ins.anchor, ins.replacement);
    applied.push(ins.id);
  }
  const output = usedCrlf ? text.split(LF).join(CR + LF) : text;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, output, "utf-8");

  if (diff) {
    const res = spawnSync("git", ["diff", "--no-index", "--", src, out], { encoding: "utf-8" });
    if (res.status !== 1 && res.status !== 0) throw new Error(`git diff failed: ${res.stderr}`);
    fs.writeFileSync(diff, res.stdout, "utf-8");
  }
  console.log(`diag copy written: ${out} (${applied.length} insertions)`);
}

main();
