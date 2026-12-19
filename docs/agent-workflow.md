# Agent retrieval and output workflow

This guide supplements the existing root `AGENTS.md` and `CLAUDE.md` and the mobile-specific files. Their project rules remain authoritative. The compact memory lives in `docs/agent-memory/`; read its topic page only when the task touches that topic.

## Session start

1. Start with the applicable `AGENTS.md`, the task request, and `git status --short`. Use headings or line ranges to find relevant `CLAUDE.md` guidance. Do not preload this map or every memory document; open only the topic needed for the task.
2. Run `python tools/code-index.py build` to refresh changed files, then query `search`, `symbol`, or `deps` before opening source. Use `show` for one bounded symbol section and include nearby Turkish rationale comments. Expand to callers and tests only as the change requires. Keep a short session ledger of paths and ranges already read; reuse those facts until the files change.
3. If a symbol is missing or index evidence conflicts with source, refresh and inspect the relevant path directly. Full source inspection is allowed when correctness, security, or debugging requires it. A repository-wide scan is reserved for an explicit need, initial build, or index recovery.
4. After edits, refresh the index and run targeted checks. Update only affected memory facts and a compact handoff note containing new decisions, changed paths, unresolved issues, and the next action. Omit repeated background, transcripts, secrets, and long logs.

Keep generated output, `node_modules`, build directories, media, large content JSON, `.env*`, and credentials out of indexing. Use the index's include/exclude policy as well as `.gitignore`; ignored does not automatically mean safe to index.

## Tool evaluation (December 2026)

| Tool | Fit and recommendation | Limits |
| --- | --- | --- |
| [Codebase Memory MCP](https://github.com/DeusData/codebase-memory-mcp/blob/main/pkg/npm/README.md) | Strong optional replacement for the repository-local index: persistent Tree-sitter graph, symbol/code search, outlines, snippets, call paths, architecture and change detection. Its CLI exposes the same queries without an MCP client. Evaluate after the local index baseline is measured; configure exclusions before the first index. | Additional binary and MCP registration on each machine; index freshness and language coverage need validation against Nest decorators, Drizzle relations, and dynamic calls. Do not assume graph edges prove runtime behavior. |
| [RTK](https://github.com/rtk-ai/rtk/blob/develop/README.md) | Useful optional local output filter for noisy `git`, `rg`, test and build commands. On Windows, [installation guidance](https://github.com/rtk-ai/rtk/blob/develop/docs/guide/getting-started/installation.md) uses `winget install rtk-ai.rtk`; verify with `rtk gain`. Prefer explicit commands first, then consider a user-level hook after checking its rewrite behavior. | It compresses terminal output, not source retrieval or model prompt tokens. Retain a path to raw failure details; concise output can hide diagnostic context. Its reported savings are tool estimates, not measured end-to-end session costs. |

Neither binary was found on PATH during this evaluation. No paid API or cloud index is required. Do not run `rtk init` blindly: project initialization edits `CLAUDE.md`, which must remain intact. A future MCP pilot can use `codebase-memory-mcp cli index_repository '{"repo_path":"..."}'`, then `search_graph`, `get_file_outline`, `get_code_snippet`, and `trace_path`; review exact current CLI syntax and configuration before installing.

## Output discipline

Use bounded queries (`rg -n` with a specific subtree and pattern; `Select-Object -First` only when truncation is acceptable). Cap ordinary source and diff output at a relevant function or file; expand when diagnosis requires it. For tests, report command, exit status, pass/fail counts, and failing assertion excerpts. Save verbose logs locally outside model context when needed, then fetch only relevant ranges. Do not pipe away an exit code or suppress a failing test's diagnosis. For review, prefer `git diff --stat` plus focused file diffs. Avoid rereading unchanged output in the same session.

## Measurement

Baseline observed on this checkout: root `CLAUDE.md` is 1,578 words / 11,610 characters; `apps/api/src`, `apps/mobile/src`, and `packages/shared-types/src` have 432 listed files. This is a size baseline, **not** a token count. RTK and Codebase Memory MCP were absent, so no credible before/after token saving can yet be claimed.

For the same three representative tasks (one API route, one mobile hook, one schema relationship), record: prompt tokens, tool-result tokens, files opened, bytes of terminal output, calls, duration, and answer accuracy. Run once with the existing workflow and once with index-first retrieval; separately compare raw versus RTK-filtered output for the same targeted commands. Use the model provider's actual usage counters when available; a tokenizer estimate is only a proxy. Keep the task and model constant, include index build time separately, and calculate reduction as `(before - after) / before`. Store only aggregate measurements and command names in the handoff memory.
