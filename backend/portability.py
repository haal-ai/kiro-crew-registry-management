"""Portable package checks. Stdlib only; never executes app code or setup."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from urllib.parse import urlparse

# A portable package may use Path.home(), ~, or user configuration, but cannot
# ship an absolute path into a named developer's home directory.
PERSONAL_HOME = re.compile(
    r"(?:/[U]sers/|/[h]ome/)[^/\s\"'<>]+/|[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s\"'<>]+[\\/]"
)
RUNTIME_DIRS = ("agents", "backend", "config", "mcp", "scripts", "ui", "skills", "data/vendor")
SKIP_DIRS = {
    ".git",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    "data",
    "tests",
    "test",
    "proof",
    "examples",
    "docs",
}
TEXT_SUFFIXES = {
    ".json",
    ".py",
    ".sh",
    ".mjs",
    ".js",
    ".ts",
    ".tsx",
    ".yaml",
    ".yml",
    ".toml",
    ".md",
}


def scan_app(root: Path) -> list[str]:
    """Return locations, not private path values, of hard-coded user homes."""
    root = Path(root)
    if not (root / "app.json").is_file():
        return ["app.json is missing"]
    files = [root / "app.json"]
    files.extend(root.glob("*.sh"))
    for directory in RUNTIME_DIRS:
        base = root / directory
        if base.is_symlink():
            continue
        for parent, dirs, names in os.walk(base, followlinks=False):
            dirs[:] = sorted(
                d for d in dirs if d not in SKIP_DIRS and not (Path(parent) / d).is_symlink()
            )
            files.extend(Path(parent) / name for name in sorted(names))
    problems = []
    for path in files:
        if path.is_symlink() or path.suffix not in TEXT_SUFFIXES:
            continue
        try:
            if path.stat().st_size > 2_000_000:
                continue
            lines = path.read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeError):
            continue
        if path.name.startswith(("test_", "smoke_")):
            continue
        for number, line in enumerate(lines, 1):
            if line.lstrip().startswith(("#", "//")):
                continue
            matches = list(PERSONAL_HOME.finditer(line))
            names = [m.group(0).replace("\\", "/").strip("/").split("/")[-1] for m in matches]
            if any(
                name.lower() not in {"me", "you", "x", "user", "username", "your-name"}
                for name in names
            ):
                problems.append(
                    f"{path.relative_to(root).as_posix()}:{number}: machine-specific home path"
                )
    return problems


def check_registry(path: Path) -> list[str]:
    """A shared registry must point to remote repositories, never local folders."""
    try:
        data = json.loads(Path(path).read_text())
        apps = data.get("apps") if isinstance(data, dict) else data
    except (OSError, ValueError) as exc:
        return [f"cannot read registry: {exc}"]
    if not isinstance(apps, list) or not apps:
        return ["registry must contain a non-empty app list"]
    problems, names = [], set()
    for index, app in enumerate(apps):
        label = f"entry {index + 1}"
        if not isinstance(app, dict):
            problems.append(f"{label}: expected an object")
            continue
        name = app.get("name")
        if not isinstance(name, str) or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", name):
            problems.append(f"{label}: invalid app name")
        elif name in names:
            problems.append(f"{label}: duplicate app name {name}")
        names.add(str(name))
        urls = [app[k] for k in ("repo", "gitUrl") if app.get(k)]
        if not urls or any(not isinstance(u, str) for u in urls):
            problems.append(f"{label}: repository URL is required")
            continue
        if len({u.rstrip("/").removesuffix(".git") for u in urls}) != 1:
            problems.append(f"{label}: repo and gitUrl disagree")
        for url in urls:
            parsed = urlparse(url)
            if (
                parsed.scheme != "https"
                or parsed.hostname != "github.com"
                or parsed.username
                or parsed.password
                or parsed.query
                or parsed.fragment
                or len(parsed.path.strip("/").split("/")) != 2
            ):
                problems.append(f"{label}: use an HTTPS GitHub repository URL without credentials")
                break
        if app.get("branch") != "latest":
            problems.append(
                f"{label}: shared entries must use latest; select Next in Registry Management"
            )
    return problems


def main() -> int:
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", type=Path)
    parser.add_argument("--registry", type=Path)
    args = parser.parse_args()
    if not args.app and not args.registry:
        parser.error("provide --app or --registry")
    problems = (scan_app(args.app) if args.app else []) + (
        check_registry(args.registry) if args.registry else []
    )
    for problem in problems:
        print(problem)
    if not problems:
        print("Portability checks passed.")
    return int(bool(problems))


if __name__ == "__main__":
    raise SystemExit(main())
