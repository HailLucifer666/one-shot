#!/usr/bin/env node
/**
 * scripts/perf-v04/preload.mjs — diagnostic-only process counters.
 * Loaded with NODE_OPTIONS=--import only for diagnostic benchmark children.
 * Never used in primary timing runs.
 *
 * Writes one JSON object to $PERF_PROBE_OUT on exit.
 */

import fs from "node:fs";
import process from "node:process";

const out = process.env.PERF_PROBE_OUT;
if (!out) process.exit(0);

const counters = {
  readFileSync: 0,
  readFileSyncBytes: 0,
  readdirSync: 0,
  statSync: 0,
  existsSync: 0,
  realpathSync: 0,
  openSync: 0,
  copyFileSync: 0,
  spawn: 0,
  spawnSync: 0,
  httpRequest: 0,
};

function wrap(obj, name, key) {
  const original = obj[name];
  if (typeof original !== "function") return;
  obj[name] = function (...args) {
    counters[key]++;
    return original.apply(this, args);
  };
}

wrap(fs, "readFileSync", "readFileSync");
wrap(fs, "readdirSync", "readdirSync");
wrap(fs, "statSync", "statSync");
wrap(fs, "existsSync", "existsSync");
wrap(fs, "realpathSync", "realpathSync");
wrap(fs, "openSync", "openSync");
wrap(fs, "copyFileSync", "copyFileSync");

const originalRead = fs.readFileSync;
fs.readFileSync = function (...args) {
  const value = originalRead.apply(this, args);
  counters.readFileSyncBytes += Buffer.isBuffer(value) ? value.length : Buffer.byteLength(String(value));
  return value;
};

// Default import is the mutable CommonJS export object; the namespace object
// from a named import is read-only and assignment throws under --import.
import cp from "node:child_process";
import module from "node:module";
for (const name of ["spawn", "spawnSync"]) {
  const original = cp[name];
  if (typeof original !== "function") continue;
  cp[name] = function (...args) {
    counters[name === "spawn" ? "spawn" : "spawnSync"]++;
    return original.apply(this, args);
  };
}
// ESM named imports snapshot the CJS exports at instantiation; resync them so a
// consumer using `import { spawnSync }` sees the counting wrapper.
module.syncBuiltinESMExports();

process.on("exit", () => {
  try {
    const cpu = process.cpuUsage();
    const usage = process.resourceUsage();
    fs.writeFileSync(out, JSON.stringify({
      pid: process.pid,
      counters,
      cpuUserMicros: cpu.user,
      cpuSystemMicros: cpu.system,
      maxRssKiB: usage.maxRSS,
      exitCode: process.exitCode ?? null,
    }) + "\n");
  } catch { /* diagnostic only */ }
});
