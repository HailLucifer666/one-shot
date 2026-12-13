# one-shot v0.4 — deletion and duplication inventory (G6)

Every removal below was checked for consumers with `git grep`, the package test
suite, installer verification, hook strings and CI jobs. Nothing was deleted on
the strength of "no obvious caller" alone; symbols with no internal caller but a
public or test caller were kept.

## Removed

| Removed | Consumers checked | Replacement | Regression coverage |
|---|---|---|---|
| `VERIFY_SCRIPT` constant (`bin/one-shot.mjs`) | Only `cmdVerify` referenced it (`git grep VERIFY_SCRIPT`) | In-process `runVerifyCli(rest)` | G4 launch parity (wrapped help 245 → 116 ms), CLI tests |
| `cmdVerify()` (spawned a second Node process) | Only the `verify` dispatch in `main()` | `process.exitCode = await runVerifyCli(rest)` | G2 parity tests (stdout, ordered checks, exit codes), G4 measurements |
| Old inline deliverables / diff-scope / test-count blocks | `deliverables`, `diff-scope`, `test-count-floor` receipts | Shared `deliverablesCheck` / `diffScopeCheck` / `testFloorCheck`, called pre- and post-commands | Existing V6/V16/Slice-2 tests + six G2 stale-inventory tests |
| Single pre-command symlink push block | `symlink-safety` receipt | `symlinkCheck` merged from pre and final walks | G2 escaping-symlink test |
| Pre-command static scan loop (`env`, secrets, placeholders) that read post-command bytes | `env-gitignore`, `secrets-scan`, `placeholders-scan` | `scanTextOnly` (pre, writers only) + `readHashScan` (final, single pass) | V2/V8/V13 scan tests, G2 generated-HTML and cleared-failure tests |
| Second `walkFiles` inside the old `computeTreeHash` call at the end of `runVerify` | `treeHash`, `fileCount` | One final walk feeding `readHashScan`; public `computeTreeHash` unchanged for independent callers | Independent tree-hash comparison on four fixtures; `--check-receipt` tests |
| Duplicate line-ending-dependent parser in `make-diag` (diagnostic only) | n/a (harness) | CRLF-aware transform with anchor-count assertions | Proof vs frozen output is part of `stage.mjs` |

## Kept deliberately (public or test surface)

| Symbol | Internal callers | Why kept |
|---|---|---|
| `gitignoreIgnoresEnv` | 1 (verify) | Exported and exercised directly by tests; part of the documented surface |
| `detectTargets`, `verifyInstall` | CLI `install` + tests | Installer surface; `install.sh`/CI rely on verification semantics |
| `walkFiles`, `sha256File`, `computeTreeHash`, `checkReceipt` | CLI + tests + harness | Public API; freshness checks must stay independent of `runVerify` |
| `contrastRatio`, `auditDomElements` | browser audit + tests | Unit-tested DOM contract |

The independent audit follow-up added shared guards and their tests; it removed no export and no check.

No public export was removed. No historical benchmark, starter or user file was
modified; `benchmark-v3/starters/09-notes-app` still verifies 7/7 byte-identical.

## Line accounting (tracked diff vs `9c17f2f`, plus new harness/docs)

| Category | Added | Deleted | Net |
|---|---|---|---|
| Production runtime (`bin/one-shot.mjs`, `one-shot/scripts/verify.mjs`) | 670 | 206 | +464 |
| Skill text / packaging / docs (SKILL.md, gate.md, package.json, README, CI) | 13 | 10 | +3 |
| Tests (`bin/test_cli.mjs`, `test_verify.mjs`, validator + audit tests) | 632 | 10 | +622 |
| Harness (new `scripts/perf-v04/*.mjs`) | 2596 | 0 | +2596 |
| New docs (protocol, deletions inventory, report) | 203 | 0 | +203 |

Net production lines (runtime + skill/packaging): **+467**. Most of the runtime
increase is the shared check functions and the opt-in profile collector; the
duplicated scan/hash logic it replaced accounts for the deletions.
