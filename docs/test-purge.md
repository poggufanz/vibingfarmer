# Test purge audit

## Baseline

Measured on 2026-12-26 from this checkout with the repository's CI commands. The frontend suite ran ten times sequentially with a 240-second per-run ceiling. The first completed run took 147 seconds wall-clock and reported 386 files and 6,924 tests. Relayer and keeper were also measured once because their dependencies were absent from the checkout and had to be bootstrapped.

| suite | files | tests | wall time | result |
| --- | ---: | ---: | ---: | --- |
| frontend Vitest | 386 | 6,924 | 121–148s per run, 1,286s total across 10 runs | 10/10 pass |
| relayer Vitest | 38 | 1,680 | 32s | pass |
| keeper Vitest | 8 | 102 | 7s | pass |

GitHub Actions history for the last 30 days contained 68 workflow runs, 5 failures (7.35%) and 4 cancellations (13.24% including cancellations). The latest ten completed workflow wall times ranged from 254s to 757s, with a median of 417.5s and mean of 413.6s. The slowest required job was Playwright, followed by the frontend unit job and Soroban.

## Good tests

These tests are anchored to a real regression or a security boundary from recent PRs and remain required.

- `frontend/src/stellar/__tests__/events.test.js`, `keeper/test/chain.test.js`, and `relayer/test/cctp/forward.test.mjs` cover protocol 30 ledger headers from commit `34ce32f3`.
- `soroban/contracts/agent_account/src/test.rs` and the frontend reuse/allowance tests cover the allowance and scoped-agent regressions fixed in `162a3d9b`, `eda446a6`, and `430d6ecc`.
- `keeper/test/lifeboat.test.js`, `keeper/test/radar.test.js`, `soroban/contracts/autofarm_vault`, and blend strategy tests cover the partial-exit and retry fixes from `97bbaea2`, `39bf685d`, and `f7ad4b17`.
- `frontend/src/strategy/__tests__/baseFacts.test.js`, `basketFilter.test.js`, and related gate tests cover clock and stale-pool fixes from `87981756` and the subsequent strategy fixes.
- `frontend/e2e/pocket-crew.visual.spec.js` caught the Settings motion-safe restoration regression in CI run `51939093027`.
- Relay auth/allowlist, agent-index persistence, recovery, and migration tests remain because they protect fail-closed security and data invariants.

## Classification

The Orca review used four independent audit workers. The consensus was keep for security, protocol, keeper, relay, migration, and browser regression tests. Trim candidates are duplicated strategy stage fixtures, repeated agent-index end-to-end fixtures, and duplicate keeper threshold permutations. Those need coverage mapping and mutation evidence before removal.

Two tests were deleted in this change. `frontend/extension/legacyAcidGuard.test.js` only grepped source files for tokens from a retired visual shell. One `HomePage is retired` assertion in `frontend/src/app/__tests__/app.money.test.jsx` repeated the same removed-feature source check. Neither exercised live behavior or a supported compatibility contract.

The Base-unavailable, withdraw fence, relay guard, legacy migration, and other negative tests were deliberately kept. They enforce fail-closed behavior and are not junk simply because the feature is disabled.

## CI wall-time change

The Playwright job now runs two shards in parallel. Each shard installs the same pinned browser and runs half of the test matrix. This addresses the measured Playwright bottleneck without removing browser coverage. The PR's CI run will provide the after wall-time measurement.

## After numbers

The post-change local frontend run reports 385 files and 6,922 tests after the two deletions. Its wall time was 123 seconds (121.88 seconds Vitest duration). The ten-run baseline had zero flakes.

The sharded PR workflow run `51945490851` passed all required jobs. Its end-to-end wall time was 357 seconds. The prior ten completed workflow runs averaged 413.6 seconds with a 415-second median, so this run was 56.6 seconds faster than the prior mean, a 13.7% reduction. The two Playwright shards took 151 and 202 seconds independently, and the slowest remaining required job was frontend-unit-build at 337 seconds.

