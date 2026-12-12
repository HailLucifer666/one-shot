#!/usr/bin/env node
/**
 * scripts/perf-v04/inproc.mjs — in-process walk/hash/test-count timing for one arm.
 * Usage: node inproc.mjs --verify <arm>/one-shot/scripts/verify.mjs --dir <fixture>
 * Prints one JSON line with monotonic durations.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

function parse(argv) {
  const out = { verify: null, dir: "." };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--verify") out.verify = path.resolve(argv[++i]);
    else if (argv[i] === "--dir") out.dir = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return out;
}

const opts = parse(process.argv.slice(2));
if (!opts.verify) throw new Error("--verify is required");
if (!fs.existsSync(opts.verify)) throw new Error(`verify script not found: ${opts.verify}`);

const mod = await import(pathToFileURL(opts.verify).href);

const t0 = performance.now();
const files = mod.walkFiles(opts.dir);
const walkMs = performance.now() - t0;

const t1 = performance.now();
const { treeHash, fileCount } = mod.computeTreeHash(opts.dir);
const hashMs = performance.now() - t1;

const t2 = performance.now();
const tests = mod.countTestDefinitions(opts.dir, files);
const countMs = performance.now() - t2;

console.log(JSON.stringify({
  walkMs: Number(walkMs.toFixed(3)),
  hashMs: Number(hashMs.toFixed(3)),
  countMs: Number(countMs.toFixed(3)),
  files: files.length,
  fileCount,
  tests,
  treeHash,
}));
