"""Compare three bounded investigation workflows with a bytes/4 token proxy."""

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TASKS = {
    "backend_feed": ("FeedService", "apps/api/src/feed/feed.service.ts", "apps/api/src/feed/feed.service.spec.ts"),
    "mobile_ui": ("AccountScreen", "apps/mobile/src/features/account/AccountScreen.tsx", "apps/mobile/src/features/account/AccountScreen.test.tsx"),
    "subscription": ("SubscriptionsService", "apps/api/src/subscriptions/subscriptions.service.ts", "apps/api/src/subscriptions/subscriptions.service.spec.ts"),
}


def estimate(raw):
    return (len(raw) + 3) // 4


def run(*args, no_match_ok=False):
    result = subprocess.run(args, cwd=ROOT, capture_output=True)
    if result.returncode and not (no_match_ok and result.returncode == 1):
        raise RuntimeError(f"{args!r}: exit {result.returncode}: {result.stderr[:400]!r}")
    return result.stdout + result.stderr


def compact(raw, max_lines):
    lines = [re.sub(r"\x1b\[[0-9;]*m", "", x).rstrip() for x in raw.decode("utf-8", errors="replace").splitlines()]
    unique = list(dict.fromkeys(x for x in lines if x))
    shown = unique[:max_lines]
    if len(unique) > max_lines:
        shown.append(f"... {len(unique) - max_lines} further unique lines omitted")
    return "\n".join(shown).encode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log-file", type=Path)
    parser.add_argument("--max-log-lines", type=int, default=40)
    args = parser.parse_args()
    if args.max_log_lines < 1:
        parser.error("--max-log-lines must be positive")

    # One incremental build per scenario simulates a separate fresh session.
    # Its output is charged to indexed retrieval; its work is reported too.
    status = run("git", "status", "--short")
    scenarios = {}
    for label, (symbol, source, test) in TASKS.items():
        maintenance = run(sys.executable, "tools/code-index.py", "build")
        maintenance_detail = json.loads(maintenance.decode())
        baseline_rg = run("rg", "-n", "--max-count", "20", "--glob", "*.{ts,tsx}", "--", symbol,
                          str(Path(source).parent), no_match_ok=True)
        baseline_files = b"".join((ROOT / p).read_bytes() for p in (source, test) if (ROOT / p).exists())
        search = run(sys.executable, "tools/code-index.py", "symbol", symbol, "--limit", "5")
        deps = run(sys.executable, "tools/code-index.py", "deps", source, "--limit", "1")
        section = run(sys.executable, "tools/code-index.py", "show", source, symbol)
        tests = run(sys.executable, "tools/code-index.py", "search", test, "--limit", "2")
        before = baseline_rg + baseline_files + status
        after = maintenance + search + deps + section + tests + status
        scenarios[label] = {
            "index_maintenance": maintenance_detail,
            "baseline": {"search": estimate(baseline_rg), "full_source_and_test": estimate(baseline_files),
                         "git_status": estimate(status), "total_tool_output": estimate(before)},
            "indexed": {"maintenance": estimate(maintenance), "symbol_search": estimate(search),
                        "dependencies": estimate(deps), "bounded_section": estimate(section),
                        "test_lookup": estimate(tests), "git_status": estimate(status),
                        "total_tool_output": estimate(after)},
            "reduction_percent": round(100 * (1 - len(after) / len(before)), 1) if before else None,
        }
    report = {"method": "UTF-8 output bytes / 4 proxy; excludes prompts and tokenizer framing",
              "comparison": "baseline bounded rg + full relevant source/test; indexed build + symbol/deps/60-line section/test lookup; git status in both",
              "scenarios": scenarios}
    if args.log_file:
        raw = args.log_file.read_bytes()
        report["terminal_log"] = {"raw": estimate(raw), "compact": estimate(compact(raw, args.max_log_lines))}
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
