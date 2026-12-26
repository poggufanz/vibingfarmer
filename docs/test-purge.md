# Test purge audit

This audit used the same pinned main commit for the before run and the PR head for the after run.
Each suite ran ten sequential trials on hosted Ubuntu runners. The measurement workflow is temporary
and is removed from the final PR.

## Baseline and after numbers

The corrected baseline is run [51966223217](https://github.com/poggufanz/vibingfarmer/actions/runs/51966223217).
The after run is [51970910803](https://github.com/poggufanz/vibingfarmer/actions/runs/51970910803).
Durations below are the sum of the ten command durations reported by the harness.

| suite | before | after | before time | after time | trial results |
| --- | --- | --- | ---: | ---: | --- |
| Frontend Vitest | 388 files, 6,937 tests | 387 files, 6,935 tests | 1,582.1s | 1,270.0s | 9/10, then 10/10 |
| Browser visual | 325 passed per trial | 247 passed per trial | 2,183.3s | 2,343.5s | 9/10, then 10/10 |
| Relayer, keeper, CI, deployment, replay | 38, 8, 111, 147, and 1 file | same suites | 195.5s | 268.4s | 10/10, 10/10 |
| Soroban | contract tests | contract tests | 108.4s | 81.7s | 10/10, 10/10 |
| Foundry non-fork and fork | 128 non-fork tests plus 3 fork tests | same | 263.9s | 289.6s | non-fork 10/10, fork 0/10 then 8/10 |
| **All measured commands** |  |  | **4,311.6s** | **4,253.2s** | **1.35% less** |

The browser time increased because the removed cases were fast synthetic controls and the retained
cases exercise full real-page flows. The aggregate still fell. The more important merge-path result is
the required CI wall. The base run's release-gate completion was 361 seconds. The after run completed
the gate in 229 seconds, a 36.6% reduction. Before the change, Playwright was the longest required job.
After sharding, Soroban is the longest job at about 211 seconds.

The first measurement attempt was excluded. It used a shallow checkout and caused the history-based
claim-evidence test to fail in every package trial. The corrected run uses full history. Foundry fork
trials remain an external measurement. The non-fork suite passed every trial. The after fork failures
were one live Aave rounding assertion and one public-RPC block lookup failure. Normal PR CI does not
run the fork suite.

## Flake baseline

The 30-day GitHub Actions search covered 68 runs and 23 PR runs from 17 PRs. Of the 21 completed PR
results, none failed for an unexplained reason. Across all 36 completed PR and push workflows, one
failure was likely infrastructure noise, which is 2.78%. The historical successful PR wall-time median
was 377 seconds, with a mean of 423 seconds and a range of 309 to 776 seconds.

The ten-trial baseline found two repeatable test-environment flakes. One frontend trial hit the
durable receipt rate limit after the real clock crossed a minute during the test. The retained test
now injects a fixed clock. One browser trial failed the old CSS mutation probe with `1px -> 14px`.
That probe mutated the page under test and is deleted. The real Settings style restoration assertion
remains. The after frontend and browser groups passed all ten trials.

## Orca classification

Four Orca reviewers audited all 463 baseline test files in four areas. Their file-level decisions were
432 keep, 30 trim, and one delete. Keep is the default for every file without an explicit trim or
delete entry in the review outputs.

Trim decisions removed duplicate assertions, repeated source scans, synthetic selector controls,
duplicate wallet layout loops, repeated strategy stage fixtures, redundant agent-index fixtures,
duplicate orchestrator timing setup, and one vacuous Docker probe. Security boundaries, migration
failure behavior, protocol parsing, fail-closed disabled paths, and real browser layout checks were
kept. No contract, keeper rescue, relay recovery, allowance, or scope-boundary suite was deleted.

The deleted file is `frontend/extension/legacyAcidGuard.test.js`. It only grepped for tokens from a
retired shell. One matching `HomePage is retired` source assertion was also removed from
`frontend/src/app/__tests__/app.money.test.jsx`. Neither exercised live behavior or a supported
compatibility contract.

## Good tests

These tests are purge anchors because a real PR or local agent run showed that they catch mistakes.

- `frontend/src/stellar/__tests__/events.test.js`, `keeper/test/chain.test.js`, and
  `relayer/test/cctp/forward.test.mjs` cover protocol 30 header handling.
- `soroban/contracts/agent_account/src/test.rs`,
  `frontend/src/stellar/__tests__/agentCache.test.js`, and
  `frontend/src/strategy/__tests__/reusePreflight.test.js` cover allowance and scoped-agent rules.
- `keeper/test/lifeboat.test.js`, `keeper/test/radar.test.js`, keeper chain tests,
  autofarm vault tests, and blend strategy tests cover rescue, retry, and partial-exit fixes.
- `frontend/src/strategy/__tests__/poolSafety.test.js`, the testnet pool routing and gate tests,
  and related Pool Safety UI tests cover stale-pool and fail-closed routing fixes.
- `frontend/src/strategy/__tests__/defiLlama.test.js`,
  `frontend/src/strategy/__tests__/marketSearch.test.js`, and the agent-index indexer and store
  tests cover recent performance and persistence regressions.
- Relay allowlist and auth tests, recovery and evidence outbox tests, migration tests, and the
  active-account and Settings revoke tests remain as security and state-boundary coverage.

The local red-to-green checks independently reproduced failures in worker polling, orchestrator
dispatch spacing, keeper rescue, allowance reuse, Settings revoke, agent-index persistence, and
market-search caching on earlier commits. Those tests are retained.

## CI change

The frontend unit and build job now has two required shards. The Playwright job also has two required
shards. Static checks run once on their assigned shard, and every shard still reports independently
to the release gate. This addresses the former Playwright bottleneck without dropping the real browser
coverage.
