# one-shot v0.4 — measured result

**Result:** every declared accuracy criterion passed in the paired run; the local speed targets are reported below without redefining denominators. The live end-to-end target is unproven — no paid model call was authorized, so no quality or cost comparison exists.

## Targets (fixed before measurement)

| Target | Requirement | Measured | Status |
|---|---|---|---|
| Command startup (direct help) | ≥35% lower | -2.74% lower (98.07 → 100.754 ms) | TARGET MISSED |
| Command startup (wrapped help) | ≥35% lower | 45.28% lower (190.684 → 104.345 ms) | TARGET MET |
| Full verification, 10,000 files | ≥2× faster | 2.0261× (3612.239 → 1782.869 ms), 95% paired bootstrap [1.9707, 2.0534] | TARGET MET |
| Live end-to-end | ≥25% lower | not measured | UNPROVEN |

A win is claimed only when the seeded 95% paired bootstrap interval excludes 1. The 10k interval excludes 1.

## Accuracy and evidence validation

- Raw paired samples: **780/780**; duplicate/missing/unpaired samples: 0.
- Receipt, tree-hash, check-order and expected-verdict validation: **PASS** (0 failing samples).
- Every sample is digest-checked against its receipt and log artifact; expected checks come from the independent fixture manifest, not from the verifier under test.

## Paired scenario results

| Scenario | N pairs | Baseline median ms | Candidate median ms | Speedup | Saved % | 95% CI (ratio) |
|---|---|---|---|---|---|---|
| help-direct | 30 | 98.07 | 100.754 | 0.9734 | -2.74 | [0.9625, 0.9903] |
| help-wrapped | 30 | 190.684 | 104.345 | 1.8274 | 45.28 | [1.8005, 1.9092] |
| hook-no-contract | 30 | 105.407 | 106.705 | 0.9878 | -1.23 | [0.9698, 1.006] |
| hook-valid | 30 | 114.428 | 115.342 | 0.9921 | -0.8 | [0.9693, 1.0152] |
| hook-stale | 30 | 114.219 | 113.745 | 1.0042 | 0.41 | [0.981, 1.0201] |
| check-receipt | 30 | 106.984 | 109.984 | 0.9727 | -2.8 | [0.9485, 0.997] |
| check-missing | 30 | 102.396 | 102.771 | 0.9964 | -0.37 | [0.968, 1.0152] |
| browser-absent | 30 | 115.934 | 115.972 | 0.9997 | -0.03 | [0.9757, 1.028] |
| inproc-10000 | 30 | 1673.759 | 1669.119 | 1.0028 | 0.28 | [0.9961, 1.0131] |
| verify-10 | 10 | 114.538 | 113.188 | 1.0119 | 1.18 | [0.984, 1.0461] |
| verify-100 | 10 | 156.889 | 131.43 | 1.1937 | 16.23 | [1.115, 1.3347] |
| verify-1000-first-touch | 10 | 2337.676 | 2146.661 | 1.089 | 8.17 | [1.0341, 1.1608] |
| verify-1000-warm | 10 | 463.465 | 285.511 | 1.6233 | 38.4 | [1.611, 1.6686] |
| verify-10000 | 10 | 3612.239 | 1782.869 | 2.0261 | 50.64 | [1.9707, 2.0534] |
| brownfield-100 | 10 | 179.024 | 161.464 | 1.1088 | 9.81 | [1.0673, 1.154] |
| brownfield-bad-100 | 10 | 177.792 | 161.657 | 1.0998 | 9.08 | [1.0751, 1.3111] |
| server | 10 | 419.889 | 381.501 | 1.1006 | 9.14 | [1.0891, 1.1308] |
| command-heavy | 10 | 1055.956 | 1065.045 | 0.9915 | -0.86 | [0.9791, 0.9972] |
| starter-09 | 10 | 740.961 | 769.026 | 0.9635 | -3.79 | [0.9075, 1.0531] |
| web-archive | 10 | 124.065 | 129.677 | 0.9567 | -4.52 | [0.9238, 0.9832] |
| binary-16m | 10 | 151.677 | 154.798 | 0.9798 | -2.06 | [0.9452, 0.9952] |

First-touch series use a fresh copy per sample; the 1k/10k series reuse one copy per arm after one untimed warm-up (declared warm). OS caches were not flushed, and newly copied files pay an OS first-scan cost on this machine, which is why first-touch and warm series are reported separately.

## Where baseline time went (diagnostic-only copy, identical output proven)

| Fixture | Wall median ms | Top stage | ms | Share |
|---|---|---|---|---|
| clean-1000 | 445.459 | static-scan | 179.572 | 40.31% |
| clean-10000 | 3353.912 | static-scan | 1730.551 | 51.6% |

On 10,000 files the two full passes (scan 1730.551 ms + hash 1455.709 ms) were 95.0% of wall. Collapsing them into one inventory walk and one byte read is the measured change; the remaining floor is startup, one walk, 10,000 file opens and one SHA-256 per file.

## Checkpoints supporting each change

- G4 single launch: wrapped help 115.7 ms vs direct 113.6 ms (checkpoint, n=30); the paired run measures the same change at 190.684 → 104.345 ms.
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
| G7 paired evidence | PASS | `_runs-v04/runs/paired-404-2026-12-12T22-05-47-361Z/summary.json` |
| G0 candidate | PASS | `_runs-v04/G0-candidate/` |
| G8 live evaluation | BLOCKED | no spending approval; `docs/benchmark-v04-protocol.md` |

## Real-app and installed-verifier exercise

Reviewed 09-notes-app starter on a disposable copy: server ready=true (pid 20852); POST /api/notes → 201; GET /api/notes → 200 (1 group); search → 200 (1 hit); DELETE → 200; cleanup alive=false.

Verifier gate on the same project: PASS with 8 pass / 0 fail / 0 skipped. Hook: fresh 0, stale 2, restored 0.

Installed verifier from `_runs-v04/install-3f1eed92108c4e31b6b0eda003ec8f7f`: fresh 0, stale 1, restored 0 — the installed copy rejects a byte change and accepts the restored tree.

## Limitations and open items

- Browser checks are SKIPPED on this machine (Playwright absent); no UI/accessibility claim is made from a pass here.
- The 10k series is warm by declaration; first-touch on newly copied 10k files is dominated by OS scanning and is reported separately at 1k.
- A filesystem walk cannot promise an atomic snapshot against unrelated concurrent writers; `input-stability` covers contract/baseline changes and vanished/unreadable files only.
- `npx one-shot` wrapped startup benefits from in-process dispatch; the frozen-baseline wrapped help figure comes from this paired run's baseline arm. Direct `verify.mjs --help` was already a single process, so its startup target is reported as missed rather than re-specified.
- Node 20 and Linux were not available locally; CI still pins them and the suites are unchanged there.
- Four small scenarios measured 1–4.5% slower (command-heavy, starter-09, web-archive, binary-16m). They are reported as measured, not averaged away; their bootstrap intervals sit near 1.

## Candidate state

- Branch `perf/one-shot-v04`, baseline `9c17f2f`, candidate tree `42a19f14a45c31cbc3e46979404c4038427efdb4`.
- No push, merge, tag or publish was performed. Protected-branch integration is unexercised; refresh against master and repeat the app exercise before any merge.

