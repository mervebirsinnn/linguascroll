# Token workflow audit — 2026-12-03

Run `python tools/token-benchmark.py` to repeat the three task-shaped investigations. The script performs an incremental index build for **each** simulated new session and counts its output, then measures symbol, dependency, bounded source, test discovery, and `git status --short` output. The comparison uses a bounded `rg` search plus full relevant implementation and test files. It reads source for measurement but does not edit business logic or run application tests.

| Task | Previous tool output | Indexed tool output, including maintenance | Estimated reduction |
| --- | ---: | ---: | ---: |
| Backend feed issue (`FeedService`) | 21,770 | 1,444 | 93.4% |
| Mobile UI issue (`AccountScreen`) | 5,779 | 1,431 | 75.2% |
| Subscription access issue (`SubscriptionsService`) | 5,610 | 1,378 | 75.4% |
| **Total** | **33,159** | **4,253** | **87.2%** |

The first measured incremental build reported 1 updated file while parallel agent work was in progress; the next two reported 0. Each build emitted about 11 proxy tokens. **Maintenance computation still walks the source tree to compare metadata**, even when no file is parsed, so output reduction alone does not prove time or disk-I/O reduction. The benchmark charges emitted build output, not invisible filesystem work. The index worker is auditing freshness and incremental behavior separately.

All figures use `ceil(UTF-8 bytes / 4)` as an estimated token proxy, not model usage counters. They exclude prompt text, tool-call arguments, model reasoning, and answer text. The previous-workflow model is a concrete comparison, not a recorded historical session. The indexed path shows only the first 60 lines of the selected symbol; correctness may require more sections, callers, tests, or full files, which would increase consumption. The local working tree and `git status` output can change between runs.

Remaining likely waste: repeated root/mobile guidance in fresh sessions; long Turkish rationale comments and large test fixtures when full files are opened; broad dependency lists; repeated retrieval of an unchanged section in one session; verbose failed tests and diff output; and stale handoff notes that duplicate project memory. Keep a per-session list of paths and line ranges already read, request only missing ranges, use focused diffs and test failure excerpts, and keep handoff notes to new decisions, changed paths, unresolved issues, and the next lookup. Full inspection remains appropriate when evidence is insufficient for a correct or secure change.
