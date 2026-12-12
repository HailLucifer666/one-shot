# one-shot v0.4 — live evaluation protocol (G8)

Status: **BLOCKED — no paid model calls authorized.** This document is the
frozen protocol and a dry-run manifest only. No prompt was sent, no credential
was used, and no spend occurred.

## 1. Comparison

- Baseline arm: frozen v0.3.0 export `_runs-v04/baseline` (tree from commit
  `9c17f2f0f2ed3bad617c7048221c1b56772f7130`).
- Candidate arm: exported v0.4.0 tree recorded in `_runs-v04/STATE.json`
  (`candidateTree`), rebuilt after the final runtime edit and verified by
  SHA-256 manifest.
- Never compare the skill against an unrelated no-skill baseline.

## 2. Frozen scenarios (from the existing benchmark-v3 prompt pack)

Scenarios 06–10 are frozen by reference, not rewritten:

| ID | Source | Notes |
|---|---|---|
| 06 | `benchmark-v3/PROMPTS.md` cell 06 | unchanged prompt text |
| 07 | `benchmark-v3/PROMPTS.md` cell 07 | unchanged prompt text |
| 08 | `benchmark-v3/PROMPTS.md` cell 08 | unchanged prompt text |
| 09 | `benchmark-v3/PROMPTS.md` cell 09 + `benchmark-v3/starters/09-notes-app` | starter bytes pinned by `manifest.json` (7/7 byte-identical, rechecked 2026-12-12) |
| 10 | `benchmark-v3/PROMPTS.md` cell 10 | unchanged prompt text |

`benchmark-v3` is preserved unchanged. Its older Markdown artifact requirements
conflict with the current single-contract workflow; rubrics must be behavioural
(deliverable present, API responds, tests pass, gate receipt status) rather than
artifact-shaped.

## 3. Dry-run manifest (no calls made)

- Arms: 2 (frozen v0.3.0, exported v0.4.0)
- Scenarios: 5 (06–10)
- Pairs per scenario: 3
- Planned runs: 5 × 3 × 2 = 30, plus at most 1 permitted retry per run (≤ 60)
- Per-run ceilings: wall time 20 min, input+output tokens 400k, tool fees as
  actually billed by the provider.
- Estimated maximum: 30 runs × $0.50 + 30 retries × $0.50 = **$30.00**; the
  operator must approve a specific ceiling and provider before any call.
- Prices and model revision must be recorded at approval time, not inferred
  from this estimate.

## 4. Procedure (when and only when approved)

1. Fresh isolated session per arm; verify the loaded skill digest equals the
   expected export digest before generation starts.
2. Record contract, domain packs loaded, timestamps, model identifier and
   revision, input/output/cache tokens, retries, gate receipt and final tree.
3. Alternate arm order per pair; keep evaluator answers hidden from generation.
4. Charge failed attempts to the budget. Do not start a pair unless both arms
   fit the remaining authorized amount.
5. Score every criterion independently with matched evidence. Report lost and
   gained passes separately, first-pass completion, failures and totals.
   Any lost pass blocks the parity claim; missing evidence is inconclusive.
6. Three pairs are a pilot, not proof of universal equivalence. Extend only
   within the authorized cap.

## 5. Local evidence that does not substitute for this protocol

`_runs-v04/runs/paired-*` measures wall time, CPU and accuracy of the local
verifier only. A local timing cannot establish the live end-to-end target, and
no quality or cost claim is made until this protocol is executed with a
separate spending approval.
