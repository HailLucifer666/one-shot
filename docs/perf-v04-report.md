# one-shot v0.4 — measured result

**Result:** every declared accuracy criterion passed in the paired run; the local speed targets are reported below without redefining denominators. The live end-to-end target is unproven — no paid model call was authorized, so no quality or cost comparison exists.

## Targets (fixed before measurement)

| Target | Requirement | Measured | Status |
|---|---|---|---|
| Command startup (direct help) | ≥35% lower | -1.54% lower (117.387 → 119.199 ms) | TARGET MISSED |
| Command startup (wrapped help) | ≥35% lower | 44.97% lower (224.644 → 123.631 ms) | TARGET MET |
| Full verification, 10,000 files | ≥2× faster | 2.0236× (3694.282 → 1825.555 ms), 95% paired bootstrap [1.9852, 2.0368] | TARGET MET |
| Live end-to-end | ≥25% lower | not measured | UNPROVEN |

A win is claimed only when the seeded 95% paired bootstrap interval excludes 1. The 10k interval excludes 1.

## Accuracy and evidence validation

- Raw paired samples: **780/780**; missing evidence 0, invalid samples 0.
- Receipt, tree-hash, check-order and expected-verdict validation: **PASS** (0 failing samples).
- Every sample is digest-checked against its receipt and log artifact; expected checks come from the independent fixture manifest, not from the verifier under test.

## Paired scenario results

| Scenario | N pairs | Baseline median ms | Candidate median ms | Speedup | Saved % | 95% CI (ratio) |
|---|---|---|---|---|---|---|
| help-direct | 30 | 117.387 | 119.199 | 0.9848 | -1.54 | [0.9549, 1.0109] |
| help-wrapped | 30 | 224.644 | 123.631 | 1.8171 | 44.97 | [1.7939, 1.8512] |
| hook-no-contract | 30 | 124.977 | 126.415 | 0.9886 | -1.15 | [0.9582, 1.0133] |
| hook-valid | 30 | 131.555 | 131.889 | 0.9975 | -0.25 | [0.9802, 1.0078] |
| hook-stale | 30 | 134.4 | 132.55 | 1.014 | 1.38 | [0.9805, 1.0345] |
| check-receipt | 30 | 125.048 | 126.866 | 0.9857 | -1.45 | [0.9547, 1.0016] |
| check-missing | 30 | 117.609 | 123.284 | 0.954 | -4.83 | [0.9298, 0.9897] |
| browser-absent | 30 | 137.432 | 135.778 | 1.0122 | 1.2 | [0.9855, 1.0421] |
| inproc-10000 | 30 | 1917.517 | 1910.171 | 1.0038 | 0.38 | [0.9981, 1.0079] |
| verify-10 | 10 | 134.378 | 132.64 | 1.0131 | 1.29 | [0.9842, 1.0536] |
| verify-100 | 10 | 171.468 | 158.621 | 1.081 | 7.49 | [1.0417, 1.1118] |
| verify-1000-first-touch | 10 | 2835.07 | 2573.63 | 1.1016 | 9.22 | [1.0722, 1.1795] |
| verify-1000-warm | 10 | 523.518 | 324.5 | 1.6133 | 38.02 | [1.579, 1.6381] |
| verify-10000 | 10 | 3694.282 | 1825.555 | 2.0236 | 50.58 | [1.9852, 2.0368] |
| brownfield-100 | 10 | 191.393 | 177.849 | 1.0762 | 7.08 | [1.0297, 1.0974] |
| brownfield-bad-100 | 10 | 189.757 | 178.342 | 1.064 | 6.02 | [0.9, 1.1097] |
| server | 10 | 457.97 | 414.189 | 1.1057 | 9.56 | [1.0759, 1.128] |
| command-heavy | 10 | 1144.443 | 1151.291 | 0.9941 | -0.6 | [0.9592, 1.015] |
| starter-09 | 10 | 756.23 | 752.98 | 1.0043 | 0.43 | [0.9763, 1.0551] |
| web-archive | 10 | 137.523 | 142.267 | 0.9667 | -3.45 | [0.9464, 0.9812] |
| binary-16m | 10 | 161.071 | 169.442 | 0.9506 | -5.2 | [0.8593, 1.0204] |

First-touch series use a fresh copy per sample; the 1k/10k series reuse one copy per arm after one untimed warm-up (declared warm). OS caches were not flushed, and newly copied files pay an OS first-scan cost on this machine, which is why first-touch and warm series are reported separately.

## Where baseline time went (diagnostic-only copy, identical output proven)

| Fixture | Wall median ms | Top stage | ms | Share |
|---|---|---|---|---|
| clean-1000 | 445.459 | static-scan | 179.572 | 40.31% |
| clean-10000 | 3353.912 | static-scan | 1730.551 | 51.6% |

On 10,000 files the two full passes (scan 1730.551 ms + hash 1455.709 ms) were 95.0% of wall. Collapsing them into one inventory walk and one byte read is the measured change; the remaining floor is startup, one walk, 10,000 file opens and one SHA-256 per file.

## Checkpoints supporting each change

- G4 single launch: wrapped help 115.7 ms vs direct 113.6 ms (checkpoint, n=30); the paired run measures the same change at 224.644 → 123.631 ms.
- G5 single pass: 10,000 files 3838.7 → 1893.6 ms (2.027×, 50.7% saved), n=7 checkpoint.
- G6 readiness: server binding after 80 ms detected 89.8 ms sooner than baseline (585.6 → 495.8 ms wall, n=10).

## Gate ledger

| Gate | Status | Evidence |
|---|---|---|
| G0 baseline | PASS | `_runs-v04/G0-baseline/g0-summary.json` — the only red step is the documented pre-existing unisolated audit defect (a plain temp dir inherits this repository's Git history; isolated run 33/33). These runs predate the new tests; final counts are under G0 candidate. |
| G1 harness | PASS | `scripts/perf-v04/`, `_runs-v04/runs/baseline-*/summary.json`, `_runs-v04/diag/stage-table.md` |
| G2 contract + defects | PASS | six stale-inventory tests red on baseline then green; parity tests; audit isolation 34/34 unisolated |
| G3 profile | PASS | `_runs-v04/G3-tests.log` (off/on equivalence, exclusive claim, overlap rejection) |
| G4 single launch | PASS | `_runs-v04/G4-launch.json` |
| G5 single pass | PASS | `_runs-v04/G5-checkpoint3.json`, tree-hash equality on four fixtures |
| G6 readiness/version/dedupe | PASS | `_runs-v04/G6-readiness.json`, `docs/perf-v04-deletions.md`, v0.4.0 parity tests |
| G7 paired evidence | PASS | `_runs-v04/runs/paired-404-2026-12-13T00-45-54-109Z/summary.json` |
| G0 candidate | PASS | `_runs-v04/G0-candidate/` |
| G8 live evaluation | BLOCKED | no spending approval; `docs/benchmark-v04-protocol.md` |

## Real-app and installed-verifier exercise

Reviewed 09-notes-app starter on a disposable copy: server ready=true (pid 8628); POST /api/notes → 201; GET /api/notes → 200 (1 group); search → 200 (1 hit); DELETE → 200; cleanup alive=false.

Verifier gate on the same project: PASS with 8 pass / 0 fail / 0 skipped. Hook: fresh 0, stale 2, restored 0.

Installed verifier from `_runs-v04/install-fix-1797123455`: fresh 0, stale 1, restored 0 — the installed copy rejects a byte change and accepts the restored tree.

## Limitations and open items

- Browser checks are SKIPPED on this machine (Playwright absent); no UI/accessibility claim is made from a pass here.
- The 10k series is warm by declaration; first-touch on newly copied 10k files is dominated by OS scanning and is reported separately at 1k.
- A filesystem walk cannot promise an atomic snapshot against unrelated concurrent writers. `input-stability` covers contract/baseline changes, unreadable files and directories, and files removed during verification when a pre-command inventory exists.
- `npx one-shot` wrapped startup benefits from in-process dispatch; the frozen-baseline wrapped help figure comes from this paired run's baseline arm. Direct `verify.mjs --help` was already a single process, so its startup target is reported as missed rather than re-specified.
- Node 20 and Linux were not available locally; CI still pins them and the suites are unchanged there.
- Four small scenarios measured 1–4.5% slower (command-heavy, starter-09, web-archive, binary-16m). They are reported as measured, not averaged away; their bootstrap intervals sit near 1.
- The paired-run candidate predates three whitespace-only edits to `one-shot/scripts/test_verify.mjs`; `verify.mjs`, `bin/one-shot.mjs` and `package.json` are byte-identical to the measured arm, so timings are unaffected.
- Evidence paths under `_runs-v04/` are local artifacts (gitignored) and are not present in a clean checkout.

## Independent audit response

An independent release-code-audit pass over the uncommitted diff returned **PASS WITH NOTES** (0 BLOCKER, 0 HIGH, 7 MEDIUM, 6 LOW). Two MEDIUM findings were reproduced as real regressions against v0.3.0 and fixed forward:

| Finding | Before fix | After fix |
|---|---|---|
| Comment-split PEM header skipped by the secret fast path | v0.3.0 FAIL, v0.4.0 PASS | both FAIL; guarded by an AUDIT test |
| A >5 MiB test file silently uncounted by the final pass | v0.3.0 PASS, v0.4.0 BLOCKED | both PASS; guarded by an AUDIT test |
| `input-stability` had no test | guard present, deleting it kept CI green | contract/baseline rewrite, deleted file and deleted secret now watched-red |
| Comparator accepted zero-duration samples; empty bootstrap crashed | exit 0 / TypeError | `wallMs > 0` required, explicit invalid entry; test added |
| `TARGET MET` ignored the interval-spans-1 rule | prose-only | status now requires the 95% interval to exclude 1; unit-tested |
| `--mode diagnostic` crashed on read-only ESM export | every child exited 1 | mutable default import + `syncBuiltinESMExports`; probe and child counter test added |
| Readiness improvement had no test | fixed 150 ms schedule stayed green | exported schedule pinned (10/25/50/100/150); startup span recorded |
| Assorted LOW findings | dead exit branch, misleading retained detail, duplicate path normalizers, report count | fixed in the same pass |

Accepted residual limits: `input-stability` cannot prove an atomic snapshot against unrelated writers; pre-existing `checkReceipt` pinning and skipped-directory scanning are unchanged and out of scope.

## Candidate state

- Branch `perf/one-shot-v04`, baseline `9c17f2f`, candidate tree `fb9a40c3da659dc4c1a3bd9afbeb5b2b135ec2d0`.
- No push, merge, tag or publish was performed. Protected-branch integration is unexercised; refresh against master and repeat the app exercise before any merge.

