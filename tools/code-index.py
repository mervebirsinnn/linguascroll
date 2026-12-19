#!/usr/bin/env python3
"""Small, local, incremental source index for agent retrieval. No external service."""

import argparse
import json
import os
import posixpath
import re
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parent.parent
INDEX = ROOT / ".agent-index" / "index.json"
SOURCE_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".sql"}
SKIP_DIRS = {
    ".git", ".agent-index", ".claude", ".codex", ".vscode", "node_modules",
    "dist", "build", ".expo", "output", "coverage", "public", "media",
    "approved", "input", "tmp", "rendered-sync-v2", "input-backups", "__pycache__",
}
SKIP_NAMES = {"package-lock.json", "pnpm-lock.yaml"}
DECL = re.compile(r"^\s*(?:(?:export|default|declare|async)\s+)*(?:class|interface|type|enum|function|const|let|var)\s+([A-Za-z_$][\w$]*)\b")
METHOD = re.compile(r"^\s+(?:(?:public|private|protected|static|readonly|async|override|abstract|get|set)\s+)*([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?::\s*[^{}]+)?\s*\{")
CONTROL = {"if", "for", "while", "switch", "catch", "with", "return", "throw", "else"}
PY_DECL = re.compile(r"^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)\b", re.MULTILINE)
IMPORT = re.compile(r"(?:from\s+|require\(\s*|import\(\s*)['\"]([^'\"]+)['\"]")
SIDE_EFFECT_IMPORT = re.compile(r"^\s*import\s+['\"]([^'\"]+)['\"]", re.MULTILINE)
PY_IMPORT = re.compile(r"^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))", re.MULTILINE)
ROUTE = re.compile(r"@(?:Get|Post|Put|Patch|Delete|Controller)\s*\(\s*['\"]([^'\"]*)['\"]")


def git_head():
    result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True, check=False)
    return result.stdout.strip() if result.returncode == 0 else None


def source_paths():
    for base, dirs, files in os.walk(ROOT):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
        for name in sorted(files):
            if name in SKIP_NAMES or name.endswith((".min.js", ".map", ".d.ts")):
                continue
            path = Path(base) / name
            if path.suffix in SOURCE_SUFFIXES and path.stat().st_size < 400_000:
                yield path


def parse(path):
    body = path.read_text(encoding="utf-8", errors="replace")
    lines = body.splitlines()
    symbols = []
    for number, line in enumerate(lines, 1):
        if path.suffix == ".py":
            match = PY_DECL.match(line)
        else:
            match = DECL.match(line) or METHOD.match(line)
        if match and match.group(1) not in CONTROL and len(line) < 240:
            symbols.append({"name": match.group(1), "line": number, "signature": line.strip()[:160]})
    imports = set(IMPORT.findall(body)) | set(SIDE_EFFECT_IMPORT.findall(body))
    if path.suffix == ".py":
        imports.update(a or b for a, b in PY_IMPORT.findall(body))
    return {"symbols": symbols, "imports": sorted(imports), "routes": ROUTE.findall(body), "lines": len(lines)}


def build():
    old = json.loads(INDEX.read_text(encoding="utf-8")) if INDEX.exists() else {"files": {}}
    previous = old.get("files", {}) if old.get("version") in (2, 3) and old.get("root", str(ROOT)) == str(ROOT) else {}
    current = {}
    updated = 0
    for path in source_paths():
        relative = path.relative_to(ROOT).as_posix()
        stat = path.stat()
        stamp = [stat.st_size, stat.st_mtime_ns]
        prior = previous.get(relative)
        if prior and prior.get("stamp") == stamp:
            current[relative] = prior
        else:
            current[relative] = {"stamp": stamp, **parse(path)}
            updated += 1
    INDEX.parent.mkdir(exist_ok=True)
    INDEX.write_text(json.dumps({"version": 3, "root": str(ROOT), "head": git_head(), "files": current}, separators=(",", ":")), encoding="utf-8")
    print(json.dumps({"files": len(current), "updated": updated, "removed": len(previous.keys() - current.keys())}))


def load():
    if not INDEX.exists():
        raise SystemExit("Index missing. Run: python tools/code-index.py build")
    data = json.loads(INDEX.read_text(encoding="utf-8"))
    if data.get("version") != 3 or data.get("root") != str(ROOT) or data.get("head") != git_head():
        raise SystemExit("Index belongs to another checkout or Git HEAD. Run: python tools/code-index.py build")
    return data["files"]


def show(rows, limit):
    for row in rows[:limit]:
        print(json.dumps(row, ensure_ascii=False))


def bounded_limit(value):
    number = int(value)
    if not 1 <= number <= 50:
        raise argparse.ArgumentTypeError("limit must be between 1 and 50")
    return number


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("build")
    commands.add_parser("stats")
    for command in ("search", "symbol", "deps"):
        sub = commands.add_parser(command)
        sub.add_argument("term")
        sub.add_argument("--limit", type=bounded_limit, default=15)
    excerpt = commands.add_parser("show", help="Print one indexed symbol, capped at 120 lines")
    excerpt.add_argument("path")
    excerpt.add_argument("name")
    args = parser.parse_args()
    if args.command == "build":
        build()
        return
    files = load()
    if args.command == "stats":
        print(json.dumps({"files": len(files), "symbols": sum(len(f["symbols"]) for f in files.values()), "routes": sum(len(f["routes"]) for f in files.values()), "bytes": INDEX.stat().st_size}))
    elif args.command == "deps":
        matches = [(p, f) for p, f in files.items() if p == args.term or p.endswith(args.term)]
        rows = []
        for p, f in matches[:args.limit]:
            importers = [q for q, entry in files.items() if any(i == p or (i.startswith(".") and posixpath.normpath(posixpath.join(posixpath.dirname(q), i)) in (p, p.removesuffix(Path(p).suffix))) for i in entry["imports"])]
            rows.append({"path": p, "imports": f["imports"][:50], "imports_total": len(f["imports"]), "imported_by": importers[:50], "imported_by_total": len(importers)})
        show(rows, args.limit)
    elif args.command == "show":
        entry = files.get(args.path)
        if entry is None:
            raise SystemExit("Path not indexed")
        found = next((s for s in entry["symbols"] if s["name"] == args.name), None)
        if found is None:
            raise SystemExit("Symbol not indexed in path")
        start = found["line"]
        end = min(start + 59, entry["lines"])
        source = (ROOT / args.path).resolve()
        if not source.is_relative_to(ROOT):
            raise SystemExit("Path outside repository")
        if [source.stat().st_size, source.stat().st_mtime_ns] != entry["stamp"]:
            raise SystemExit("Indexed source changed. Run: python tools/code-index.py build")
        lines = source.read_text(encoding="utf-8", errors="replace").splitlines()
        for number in range(start, min(end, len(lines)) + 1):
            print(f"{number}: {lines[number - 1]}")
    else:
        needle = args.term.casefold()
        rows = []
        for path, entry in files.items():
            for symbol in entry["symbols"]:
                if needle in symbol["name"].casefold() and (args.command != "symbol" or needle == symbol["name"].casefold()):
                    rows.append({"path": path, **symbol})
            if args.command == "search" and needle in path.casefold():
                rows.append({"path": path, "lines": entry["lines"], "routes": entry["routes"]})
            if args.command == "search" and any(needle in route.casefold() for route in entry["routes"]):
                rows.append({"path": path, "routes": entry["routes"]})
        show(rows, args.limit)


if __name__ == "__main__":
    main()
