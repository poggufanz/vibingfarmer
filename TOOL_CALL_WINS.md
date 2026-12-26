# Tool call wins

Audit date 2026-12-26. This audit used the repository's recorded Playwright artifacts, source-level timing paths, and GitHub Actions run history.

## Waiting time observed

- `.playwright-mcp` contains 111 timestamped artifacts spanning several sessions. Treating gaps over five minutes as session breaks, consecutive artifact gaps total about **41.2 minutes**. Gaps of at most 60 seconds account for **12.5 minutes**. The largest within-session gaps are 289s, 158s, 152s, 145s, 136s, 125s, 115s, and 104s.
- `console-2026-06-01T05-28-40-457Z.log` records Vite reconnect failures every roughly 3.3 seconds from 102.8s through 139.7s after the server stopped accepting connections. This is about **37 seconds of repeated dev-server waiting** in one trace, and the session continued beyond that range.
- `console-2026-05-29T08-09-22-836Z.log` records an AI strategy request aborted at **148.273 seconds**. Current strategist code already has a bounded AI timeout, so this trace is retained as an operational failure signal rather than changed blindly.
- Recent frontend GitHub Actions runs took **5m09s**, **6m17s**, and **7m26s**. The last 100 runs consumed 223.1 minutes of wall time, and overlapping runs show why cancellation matters.

The multi-day gaps in the artifact timestamps are excluded from the waiting total because they are separate sessions, not tool-call latency.

## Ranked wins

| Rank | Win | Expected size | Risk | Status |
| --- | --- | --- | --- | --- |
| 1 | Deduplicate concurrent DeFiLlama requests | High during startup/page-transition bursts | Low-medium | PR [#96](https://github.com/poggufanz/vibingfarmer/pull/96) |
| 2 | Elide duplicate RPC poll sleeps | Medium on slow RPCs, up to the full poll interval per attempt | Low | PR [#95](https://github.com/poggufanz/vibingfarmer/pull/95) |
| 3 | Elide redundant worker dispatch sleeps | Medium on slow worker runs, up to 2s per worker boundary | Low | PR [#94](https://github.com/poggufanz/vibingfarmer/pull/94) |
| 4 | Cancel superseded CI runs | High for repeated PR/dev pushes, typically several minutes per canceled run | Low | Already merged in [#92](https://github.com/poggufanz/vibingfarmer/pull/92) |
| 5 | Bounded parallel worker dispatch | Potentially 3–10x for large agent counts | Medium-high | Follow-up design, not shipped |
| 6 | Event/receipt-based transaction confirmation | Potentially 5–10x versus fixed polling | High | Follow-up design, not shipped |
| 7 | Faster Vite failure detection and AI provider hedging | Can remove minute-scale failures | Medium-high | Requires product and development-environment policy decisions |

## What changed

The three new PRs preserve existing safety and pacing contracts. They remove only time that was already spent waiting inside a preceding operation, or duplicate work from concurrent callers. The larger parallel-dispatch and event-driven confirmation ideas need rate-limit and on-chain correctness testing before implementation.
