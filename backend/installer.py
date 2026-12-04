#!/usr/bin/env python3
"""Registry Management — the install engine.

One self-contained file, stdlib only (plus the `git` and `kirocrew` binaries on
PATH). It is both:

  * the app backend engine (imported by backend/routes.py), and
  * a Terminal CLI:
        python3 installer.py --list
        python3 installer.py --refresh
        python3 installer.py --dry-run [name]
        python3 installer.py --install <name> [--force]

A *registry* is a git repo containing `app-registry.json` (a list of app repos)
and an optional `pins.json`. The apps are NOT stored inside the registry — the
registry only points at them.

Config (`data/config.json`), env overrides:
  KIROCREW_REGISTRY_MANAGEMENT_CONFIG   path to config.json
  KIROCREW_REGISTRY_MANAGEMENT_DATA     data dir (holds config.json + logs/)
  KIROCREW_APP_SOURCES        clone cache dir (default ~/.kiro/crew/app-sources)
  KIROCREW_APPS_DIR           installed apps dir (default ~/.kiro/crew/apps)
  KIROCREW_APP_BACKUPS        backup dir (default ~/.kiro/crew/app-backups)

NO network calls other than `git` subprocesses. `git ls-remote` / `clone` /
`fetch` use the USER's own git login; GIT_TERMINAL_PROMPT=0 so an unreadable
repo fails fast instead of hanging on a credential prompt.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

try:
    from .portability import scan_app
except ImportError:
    from portability import scan_app

# --------------------------------------------------------------------------- #
# Paths / config
# --------------------------------------------------------------------------- #

GIT_LS_TIMEOUT = 20  # seconds for a readability probe
GIT_PARALLEL = 8  # git probes/fetches run at the same time
GIT_OP_TIMEOUT = 300  # seconds for a clone/fetch
LS_CACHE_TTL = 600  # 10 min readability cache

IGNORED_DIFF = {
    ".git",
    "__pycache__",
    "node_modules",
    "data",
    "installed.json",
    ".app_secret",
    "app-crons.json",
    ".DS_Store",
    # test / tool caches and venvs: never real local edits
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".venv",
    "venv",
    # developer steering docs: never part of the running app
    ".kiro",
}
# Backup files: installed.json.bak-<ts> (KiroCrew) and hand-made <file>.bak-<date>
IGNORED_DIFF_RE = re.compile(r"(^installed\.json\.bak-|\.bak-\d)")

# What Registry Management installed, per app: repo, branch, sha and a hash of
# every installed file. "Local changes" is judged against this record, never
# against the branch tip (an older install is not a local edit).
INSTALL_STAMPS_FILE = "install-stamps.json"
STATE_DIFFERENT = "Differs from branch"

APPS_CACHE_FILE = "apps-cache.json"

DEFAULT_ALLOWED_ORGS = []


def _home() -> Path:
    return Path(os.path.expanduser("~"))


def data_dir() -> Path:
    d = os.environ.get("KIROCREW_REGISTRY_MANAGEMENT_DATA")
    if d:
        return Path(d).expanduser()
    # When loaded as the app backend the data dir is passed by ctx; the CLI
    # defaults to the app's own data/ next to this file.
    return Path(__file__).resolve().parent.parent / "data"


def config_path() -> Path:
    p = os.environ.get("KIROCREW_REGISTRY_MANAGEMENT_CONFIG")
    if p:
        return Path(p).expanduser()
    return data_dir() / "config.json"


def app_sources_dir() -> Path:
    d = os.environ.get("KIROCREW_APP_SOURCES")
    if d:
        return Path(d).expanduser()
    return _home() / ".kiro" / "crew" / "app-sources"


def installed_apps_dir() -> Path:
    d = os.environ.get("KIROCREW_APPS_DIR")
    if d:
        return Path(d).expanduser()
    return _home() / ".kiro" / "crew" / "apps"


def app_backups_dir() -> Path:
    d = os.environ.get("KIROCREW_APP_BACKUPS")
    if d:
        return Path(d).expanduser()
    return _home() / ".kiro" / "crew" / "app-backups"


def logs_dir() -> Path:
    d = data_dir() / "logs"
    d.mkdir(parents=True, exist_ok=True)
    return d


STABLE_BRANCH = "latest"
NEXT_BRANCH = "next"
CHANNELS = (STABLE_BRANCH, NEXT_BRANCH)

# A fresh installation has no deployment-specific registry or organization grant.
# Adding a registry explicitly admits its organization through add_registry().
DEFAULT_CONFIG: dict[str, Any] = {
    "allowed_orgs": DEFAULT_ALLOWED_ORGS,
    "allow_local": True,
    "registries": [],
    "channel": STABLE_BRANCH,
    "app_channels": {},
}


def load_config() -> dict[str, Any]:
    p = config_path()
    if not p.exists():
        return json.loads(json.dumps(DEFAULT_CONFIG))  # deep copy: never mutate the default
    try:
        cfg = json.loads(p.read_text())
    except (OSError, ValueError):
        return json.loads(json.dumps(DEFAULT_CONFIG))  # deep copy: never mutate the default
    cfg.setdefault("allowed_orgs", DEFAULT_ALLOWED_ORGS)
    cfg.setdefault("allow_local", True)
    cfg.setdefault("registries", [])
    if cfg.get("channel") not in CHANNELS:
        cfg["channel"] = STABLE_BRANCH
    if not isinstance(cfg.get("app_channels"), dict):
        cfg["app_channels"] = {}
    return cfg


def save_config(cfg: dict[str, Any]) -> None:
    p = config_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(cfg, indent=2))
    tmp.replace(p)


# --------------------------------------------------------------------------- #
# git helpers (user's own login; never prompt)
# --------------------------------------------------------------------------- #


def _git_env() -> dict[str, str]:
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env.setdefault("GIT_ASKPASS", "/usr/bin/true" if os.name != "nt" else "")
    return env


def _run_git(args: list[str], *, cwd: str | None = None, timeout: int) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            ["git", *args],
            cwd=cwd,
            env=_git_env(),
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except subprocess.TimeoutExpired:
        return 124, "", f"timeout after {timeout}s"
    except FileNotFoundError:
        return 127, "", "git not found on PATH"


_LS_CACHE: dict[tuple[str, str], tuple[float, bool, str]] = {}


def can_read(repo: str, branch: str) -> tuple[bool, str]:
    """Can the user read *branch* of *repo*? Cached 10 min.

    Local path: exists + has the branch. Remote: `git ls-remote` succeeds and
    lists the branch ref.
    """
    key = (repo, branch)
    now = time.time()
    cached = _LS_CACHE.get(key)
    if cached and now - cached[0] < LS_CACHE_TTL:
        return cached[1], cached[2]

    ok, detail = _probe(repo, branch)
    _LS_CACHE[key] = (now, ok, detail)
    return ok, detail


def _probe(repo: str, branch: str) -> tuple[bool, str]:
    fs = local_fs_path(repo)
    if fs is not None:
        p = Path(fs).expanduser()
        if not p.exists():
            return False, "local path does not exist"
        rc, out, err = _run_git(["ls-remote", "--heads", str(p), branch], timeout=GIT_LS_TIMEOUT)
        if rc != 0:
            return False, (err.strip() or "git ls-remote failed")
        return (bool(out.strip()), out.strip() and "ok" or f"branch {branch!r} not found")
    rc, out, err = _run_git(["ls-remote", "--heads", repo, branch], timeout=GIT_LS_TIMEOUT)
    if rc == 124:
        return False, "timeout (no access or network)"
    if rc != 0:
        if rc == 127:
            return False, "git is not available to the Kiro Crew background service"
        detail = err.lower()
        if "certificate" in detail or "ssl" in detail:
            return False, "Git HTTPS certificate verification failed"
        return False, "Git cannot read this repository using the background service login"
    if not out.strip():
        return False, f"branch {branch!r} not found"
    return True, "ok"


# Matches a Windows drive path: an ASCII letter, a colon, then a slash or
# backslash, e.g. ``C:\Users\me\repo`` or ``C:/Users/me/repo``.
_WIN_DRIVE = re.compile(r"^[A-Za-z]:[\\/]")


def local_fs_path(repo: str) -> str | None:
    """The filesystem path *repo* refers to, or ``None`` if it is not local.

    Accepts POSIX paths (``/x``, ``~/x``), Windows drive paths (``C:\\x``,
    ``C:/x``), UNC paths (``\\\\server\\share``) and ``file://`` URLs on either
    platform. For a ``file://`` URL the scheme (and, on Windows, the leading
    slash before the drive letter) is stripped so the result is a real path the
    OS understands -- ``file:///C:/x`` -> ``C:/x``, ``file:///home/x`` ->
    ``/home/x``. Returns ``None`` for anything that looks like a remote git URL.
    """
    if repo.startswith("file:"):
        from urllib.parse import unquote, urlparse

        parsed = urlparse(repo)
        path = unquote(parsed.path)
        # file://host/share -> \\host\share (UNC); file:///C:/x -> C:/x.
        if parsed.netloc:
            return rf"\\{parsed.netloc}{path}"
        # On Windows urlparse keeps the drive as /C:/x -- drop the leading slash.
        if _WIN_DRIVE.match(path.lstrip("/")) and path.startswith("/"):
            path = path[1:]
        return path
    if repo.startswith(("/", "~")):
        return repo
    if _WIN_DRIVE.match(repo):  # C:\... or C:/...
        return repo
    if repo.startswith("\\\\"):  # UNC \\server\share
        return repo
    return None


def is_local_path(repo: str) -> bool:
    return local_fs_path(repo) is not None


_GH_ORG = re.compile(
    r"^(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)([^/]+)/[^/]+/?$",
    re.IGNORECASE,
)


def github_org(repo: str) -> str | None:
    m = _GH_ORG.search(repo)
    return m.group(1) if m else None


def org_allowed(repo: str, cfg: dict[str, Any]) -> tuple[bool, str]:
    if is_local_path(repo):
        if cfg.get("allow_local", True):
            return True, "local allowed"
        return False, "local paths not allowed (allow_local=false)"
    org = github_org(repo)
    if org is None:
        return False, "not a github repo and not a local path"
    allowed = cfg.get("allowed_orgs", DEFAULT_ALLOWED_ORGS)
    if org in allowed:
        return True, f"org {org} allowed"
    return False, f"org {org} not in allowed_orgs {allowed}"


# --------------------------------------------------------------------------- #
# Registry + app model
# --------------------------------------------------------------------------- #


@dataclass
class RegistrySpec:
    repo: str  # git url or local path
    branch: str = "main"
    label: str = ""
    priority: int = 0


@dataclass
class AppEntry:
    name: str  # app.json name (filled after checkout/manifest)
    repo: str
    branch: str
    registry_label: str
    registry_repo: str
    description: str = ""
    pinned: str = ""  # pinned version/sha, or "" = unpinned
    installed_version: str = ""
    state: str = "Not installed"
    notes: list[str] = field(default_factory=list)
    hidden: bool = False
    hidden_reason: str = ""
    channel_source: str = ""  # "app" = this app's own choice, "all" = the general choice
    requested_branch: str = ""
    registry_branch: str = (
        ""  # the branch the registry INDEX was read from (may differ from spec.branch on "next")
    )


def _registry_read_branch(spec: RegistrySpec, cfg: dict[str, Any]) -> tuple[str, str]:
    """Which branch the registry INDEX is read from, and a note when it changed.

    The general Latest / Next choice must move the registry index too, not only
    each app's branch — otherwise an app newly listed only on the registry's
    `next` branch never appears. So when the general choice is `next` and the
    registry is configured on the stable branch (`latest`), read the index from
    `next` if the registry has one; fall back to the configured branch with a
    note when it does not. On `latest`, or for a registry configured on any
    other branch (e.g. a local registry on `main`), the index is unchanged.
    """
    if cfg.get("channel") == NEXT_BRANCH and spec.branch == STABLE_BRANCH:
        readable, _ = can_read(spec.repo, NEXT_BRANCH)
        if readable:
            return NEXT_BRANCH, ""
        return spec.branch, "registry has no next branch — using latest"
    return spec.branch, ""


def _read_registry(spec: RegistrySpec, branch: str | None = None) -> tuple[list[dict], dict, str]:
    """Return (apps, pins, error). Clone/fetch the registry into the cache.

    *branch* overrides spec.branch (used so the general `next` choice reads the
    registry index from `next`). The cache dir is keyed per branch.
    """
    read_branch = branch or spec.branch
    cache = app_sources_dir() / "_registries" / _slug(spec.repo, read_branch)
    err = _sync_repo(spec.repo, read_branch, cache)
    if err:
        return [], {}, err
    reg_file = cache / "app-registry.json"
    if not reg_file.exists():
        return [], {}, "registry has no app-registry.json"
    try:
        data = json.loads(reg_file.read_text())
    except ValueError as e:
        return [], {}, f"bad app-registry.json: {e}"
    apps = data.get("apps", []) if isinstance(data, dict) else data
    if not isinstance(apps, list):
        return [], {}, "registry apps must be a list"
    normalized = []
    for raw in apps:
        if not isinstance(raw, dict):
            continue
        item = dict(raw)
        if (
            item.get("repo")
            and item.get("gitUrl")
            and repo_key(item["repo"]) != repo_key(item["gitUrl"])
        ):
            return [], {}, "registry entry has conflicting repo and gitUrl values"
        item["repo"] = item.get("repo") or item.get("gitUrl") or ""
        normalized.append(item)
    apps = normalized
    pins: dict = {}
    pins_file = cache / "pins.json"
    if pins_file.exists():
        try:
            pins = json.loads(pins_file.read_text())
            if isinstance(pins, dict):
                pins = pins.get("pins", pins)
        except ValueError:
            pins = {}
    return apps, pins, ""


def _slug(repo: str, branch: str) -> str:
    # Truncated text alone collides for long paths that differ only at the end
    # (two registries then shared ONE cache dir). A hash of the full value keeps it unique.
    full = f"{repo}-{branch}"
    s = re.sub(r"[^a-zA-Z0-9]+", "-", full).strip("-")
    digest = hashlib.sha1(full.encode("utf-8")).hexdigest()[:10]
    return f"{s[-80:].strip('-')}-{digest}"


def _sync_repo(repo: str, branch: str, dest: Path) -> str:
    """Clone (or fetch+checkout) *branch* of *repo* into *dest*. Returns "" or error."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    fs = local_fs_path(repo)
    src = str(Path(fs).expanduser()) if fs is not None else repo
    if (dest / ".git").exists():
        rc, _, err = _run_git(["fetch", "origin", branch], cwd=str(dest), timeout=GIT_OP_TIMEOUT)
        if rc != 0:
            return f"fetch failed: {err.strip()}"
        rc, _, err = _run_git(["checkout", branch], cwd=str(dest), timeout=GIT_OP_TIMEOUT)
        if rc != 0:
            return f"checkout failed: {err.strip()}"
        rc, _, err = _run_git(
            ["reset", "--hard", f"origin/{branch}"], cwd=str(dest), timeout=GIT_OP_TIMEOUT
        )
        if rc != 0:
            return f"reset failed: {err.strip()}"
        return ""
    rc, _, err = _run_git(
        ["clone", "--branch", branch, "--single-branch", src, str(dest)],
        timeout=GIT_OP_TIMEOUT,
    )
    if rc != 0:
        return f"clone failed: {err.strip()}"
    return ""


def _head_sha(dest: Path) -> str:
    rc, out, _ = _run_git(["rev-parse", "HEAD"], cwd=str(dest), timeout=GIT_LS_TIMEOUT)
    return out.strip() if rc == 0 else ""


def _read_manifest(dest: Path) -> dict:
    f = dest / "app.json"
    if not f.exists():
        return {}
    try:
        return json.loads(f.read_text())
    except ValueError:
        return {}


# --------------------------------------------------------------------------- #
# Resolve the full app list across registries (priority + first-readable-wins)
# --------------------------------------------------------------------------- #


def resolve_apps(
    cfg: dict[str, Any],
    log: list[str] | None = None,
    *,
    registry_statuses: list[dict] | None = None,
) -> list[AppEntry]:
    log = log if log is not None else []
    seen: dict[str, AppEntry] = {}
    specs = _registry_specs(cfg)

    # 1) Read every registry at the same time (git work is the slow part).
    def _load(spec: RegistrySpec):
        ok_org, why = org_allowed(spec.repo, cfg)
        if not ok_org:
            return why, [], {}, spec.branch, ""
        read_branch, reg_note = _registry_read_branch(spec, cfg)
        readable, detail = can_read(spec.repo, read_branch)
        if not readable:
            return (f"You don't have access to this registry ({detail}).", [], {}, read_branch, "")
        apps, pins, err = _read_registry(spec, read_branch)
        return err, apps, pins, read_branch, reg_note

    with ThreadPoolExecutor(max_workers=GIT_PARALLEL) as pool:
        loaded = list(pool.map(_load, specs))

    # 2) Probe + fetch every listed app repo at the same time (each once).
    keys: list[tuple[str, str]] = []
    for spec, (err, apps, _pins, _rb, _rn) in zip(specs, loaded):
        if err:
            continue
        for raw in apps:
            repo = raw.get("repo", "") if isinstance(raw, dict) else ""
            if not repo or not org_allowed(repo, cfg)[0]:
                continue
            branch, _src = _entry_branch(raw, spec, cfg)
            cands = [(repo, branch)]
            if branch == NEXT_BRANCH and raw.get("branch", spec.branch) in CHANNELS:
                cands.append((repo, STABLE_BRANCH))  # fallback when the repo has no next
            for key in cands:
                if key not in keys:
                    keys.append(key)

    def _fetch(key: tuple[str, str]):
        repo, branch = key
        readable, detail = can_read(repo, branch)
        err = (
            _sync_repo(repo, branch, app_sources_dir() / _app_slug(repo, branch))
            if readable
            else ""
        )
        return key, (readable, detail, err)

    with ThreadPoolExecutor(max_workers=GIT_PARALLEL) as pool:
        pre = dict(pool.map(_fetch, keys))

    # 3) Apply the priority rules in order, using the fetched results.
    for spec, (err, apps, pins, read_branch, reg_note) in zip(specs, loaded):
        status = {
            "repo": spec.repo,
            "branch": read_branch,
            "label": spec.label,
            "status": "failed" if err else "empty" if not apps else "ready",
            "message": err or reg_note,
            "listedCount": len(apps),
            "providedCount": 0,
        }
        if registry_statuses is not None:
            registry_statuses.append(status)
        if err:
            log.append(f"registry {spec.label or spec.repo}: {err}")
            continue
        if reg_note:
            log.append(f"registry {spec.label or spec.repo}: {reg_note}")
        for raw in apps:
            if not isinstance(raw, dict):
                continue
            if _resolve_one(raw, spec, pins, cfg, seen, log, pre, read_branch, reg_note):
                status["providedCount"] += 1
        if apps and status["providedCount"] == 0:
            status["status"] = "no-apps"
            status["message"] = "No apps provided. Check app access and higher-priority registries."
    # Only the winners (not hidden) are returned, in priority order of first-seen.
    return [e for e in seen.values() if not e.hidden]


def repo_key(repo: str) -> str:
    """Stable key for one app repo (per-app channel choices are stored by it)."""
    r = repo.strip().rstrip("/")
    if r.endswith(".git"):
        r = r[:-4]
    return r if is_local_path(r) else r.lower()


def _entry_branch(raw: dict, spec: RegistrySpec, cfg: dict | None = None) -> tuple[str, str]:
    """The branch an app entry installs from, and who chose it ("app" / "all" / "").

    Branch convention: `latest` is the stable version, `next` is work in
    flight. A registry lists every app on `latest`. Which of the two is used:
      1. this app's own choice (cfg.app_channels[repo]), else
      2. the general choice for all apps (cfg.channel), else
      3. the registry's own branch: a registry read on `next` installs from `next`.
    An entry that names any other branch is used as written.
    """
    cfg = cfg or {}
    branch = raw.get("branch", spec.branch)
    if branch not in CHANNELS:
        return branch, ""
    own = (cfg.get("app_channels") or {}).get(repo_key(raw.get("repo", "")))
    if own in CHANNELS:
        return own, "app"
    general = cfg.get("channel")
    if general == NEXT_BRANCH:
        return NEXT_BRANCH, "all"
    if spec.branch == NEXT_BRANCH:
        return NEXT_BRANCH, ""
    return STABLE_BRANCH, "all" if general == STABLE_BRANCH else ""


def _registry_specs(cfg: dict[str, Any]) -> list[RegistrySpec]:
    specs = []
    for i, r in enumerate(cfg.get("registries", [])):
        specs.append(
            RegistrySpec(
                repo=r.get("repo", ""),
                branch=r.get("branch", "main"),
                label=r.get("label", ""),
                priority=i,
            )
        )
    return specs


def _resolve_one(
    raw: dict,
    spec: RegistrySpec,
    pins: dict,
    cfg: dict,
    seen: dict[str, AppEntry],
    log: list[str],
    pre: dict | None = None,
    read_branch: str = "",
    reg_note: str = "",
) -> AppEntry | None:
    repo = raw.get("repo", "")
    if not repo:
        return None
    branch, source = _entry_branch(raw, spec, cfg)
    requested_branch = branch
    ok_org, why = org_allowed(repo, cfg)
    if not ok_org:
        log.append(f"app {repo}: {why}")
        return None
    cache = app_sources_dir() / _app_slug(repo, branch)
    if pre is not None and (repo, branch) in pre:
        readable, detail, err = pre[(repo, branch)]
    else:
        readable, detail = can_read(repo, branch)
        err = _sync_repo(repo, branch, cache) if readable else ""
    fallback_note = ""
    if not readable and branch == NEXT_BRANCH and raw.get("branch", spec.branch) in CHANNELS:
        # Chose next but this repo has no next branch: use latest, and say so.
        fallback_note = "no next branch — using latest"
        branch = STABLE_BRANCH
        cache = app_sources_dir() / _app_slug(repo, branch)
        if pre is not None and (repo, branch) in pre:
            readable, detail, err = pre[(repo, branch)]
        else:
            readable, detail = can_read(repo, branch)
            err = _sync_repo(repo, branch, cache) if readable else ""
    if not readable:
        log.append(f"app {repo} ({branch}): not readable ({detail}) — hidden")
        return None
    if err:
        log.append(f"app {repo} ({branch}): {err} — hidden")
        return None
    manifest = _read_manifest(cache)
    # A repo/branch with no valid app.json is not an installable app — hide it
    # (common when a registry entry names the wrong branch, e.g. an app whose
    # manifest only lives on `release`).
    if not manifest.get("name"):
        log.append(f"app {repo} ({branch}): no valid app.json on this branch — hidden")
        return None
    name = manifest["name"]
    if name in seen:
        log.append(
            f"app {name}: already provided by {seen[name].registry_label or seen[name].registry_repo}; "
            f"copy in {spec.label or spec.repo} replaced by {seen[name].registry_label or 'higher priority'}"
        )
        return None
    entry = AppEntry(
        name=name,
        repo=repo,
        branch=branch,
        registry_label=spec.label,
        registry_repo=spec.repo,
        description=manifest.get("description", raw.get("description", "")),
        # Pins describe the stable version, so they apply only on latest.
        pinned=_pin_for(name, pins) if branch != NEXT_BRANCH else "",
        channel_source=source,
        requested_branch=requested_branch,
        registry_branch=read_branch or spec.branch,
    )
    if fallback_note:
        entry.notes.append(fallback_note)
    _fill_installed_state(entry, cache)
    seen[name] = entry
    return entry


def _app_slug(repo: str, branch: str = "") -> str:
    base = _basename(repo) or _slug(repo, "x")
    if branch:
        return f"{base}@{re.sub(r'[^a-zA-Z0-9]+', '-', branch).strip('-')}"
    return base


def _basename(repo: str) -> str:
    b = repo.rstrip("/").split("/")[-1]
    return b[:-4] if b.endswith(".git") else b


def _pin_for(name: str, pins: dict) -> str:
    v = pins.get(name)
    if isinstance(v, dict):
        return v.get("version") or v.get("sha") or ""
    return v or ""


def _fill_installed_state(entry: AppEntry, checkout: Path) -> None:
    inst = installed_apps_dir() / entry.name
    if not inst.exists():
        entry.state = "Not installed"
        return
    installed_json = inst / "installed.json"
    if installed_json.exists():
        try:
            entry.installed_version = json.loads(installed_json.read_text()).get("version", "")
        except ValueError:
            pass
    if not entry.installed_version:
        entry.installed_version = _read_manifest(inst).get("version", "")
    stamp = read_stamps().get(entry.name)
    if stamp:
        # We know exactly what we installed: an edit is a change against THAT.
        edits = _diff_against_stamp(inst, stamp.get("files") or {})
        if edits:
            entry.state = "Local changes"
            entry.notes.append(f"{len(edits)} file(s) edited since install: {', '.join(edits[:5])}")
        elif (
            stamp.get("repo") != entry.repo
            or stamp.get("branch") != entry.branch
            or stamp.get("sha") != _head_sha(checkout)
        ):
            entry.state = "Update available"
        else:
            entry.state = "Up to date"
        return
    # Installed outside this app (e.g. from a local repo): we cannot tell a
    # local edit from an older or newer copy, so say only that it differs.
    diffs = _diff_trees(checkout, inst)
    checkout_ver = _read_manifest(checkout).get("version", "")
    if diffs:
        entry.state = STATE_DIFFERENT
        entry.notes.append(
            f"{len(diffs)} file(s) differ from {entry.branch}; "
            "installed outside Registry Management, so local edits cannot be told apart"
        )
    elif checkout_ver and entry.installed_version and checkout_ver != entry.installed_version:
        entry.state = "Update available"
    else:
        entry.state = "Up to date"


def _stamps_path() -> Path:
    return data_dir() / INSTALL_STAMPS_FILE


def read_stamps() -> dict:
    p = _stamps_path()
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _file_hashes(root: Path) -> dict[str, str]:
    return {
        rel: hashlib.sha256((root / rel).read_bytes()).hexdigest()
        for rel in sorted(_tree_files(root))
    }


def write_stamp(name: str, repo: str, branch: str, sha: str, inst: Path) -> None:
    """Record what was just installed, so later edits can be told from updates."""
    stamps = read_stamps()
    stamps[name] = {
        "repo": repo,
        "branch": branch,
        "sha": sha,
        "installed_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "files": _file_hashes(inst),
    }
    p = _stamps_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(stamps, indent=2), encoding="utf-8")
    tmp.replace(p)


def _diff_against_stamp(inst: Path, files: dict[str, str]) -> list[str]:
    now = _file_hashes(inst)
    return sorted(rel for rel in set(now) | set(files) if now.get(rel) != files.get(rel))


def _local_edits(name: str, checkout: Path, inst: Path) -> tuple[list[str], bool]:
    """(changed files, known_edits). known_edits is True when a stamp proves
    the files were edited after install; False when we only know the installed
    copy differs from the branch (installed outside this app)."""
    stamp = read_stamps().get(name)
    if stamp:
        return _diff_against_stamp(inst, stamp.get("files") or {}), True
    return _diff_trees(checkout, inst), False


def _diff_trees(a: Path, b: Path) -> list[str]:
    """Files that differ between two app trees, ignoring IGNORED_DIFF names."""
    diffs: list[str] = []
    files_a = _tree_files(a)
    files_b = _tree_files(b)
    for rel in sorted(files_a | files_b):
        pa, pb = a / rel, b / rel
        if not pa.exists() or not pb.exists():
            diffs.append(rel)
        elif pa.read_bytes() != pb.read_bytes():
            diffs.append(rel)
    return diffs


def _tree_files(root: Path) -> set[str]:
    out: set[str] = set()
    for p in root.rglob("*"):
        if p.is_dir():
            continue
        rel = p.relative_to(root)
        if any(part in IGNORED_DIFF for part in rel.parts):
            continue
        if IGNORED_DIFF_RE.match(rel.name):
            continue
        out.add(str(rel))
    return out


# --------------------------------------------------------------------------- #
# Pins
# --------------------------------------------------------------------------- #


def check_pin(name: str, checkout: Path, pins: dict) -> tuple[bool, str]:
    """When pinned, the checkout must match. Returns (ok, reason)."""
    pin = pins.get(name)
    if not pin:
        return True, "unpinned"
    want_sha = pin.get("sha") if isinstance(pin, dict) else None
    want_ver = (
        pin.get("version") if isinstance(pin, dict) else (pin if isinstance(pin, str) else None)
    )
    head = _head_sha(checkout)
    manifest = _read_manifest(checkout)
    if want_sha:
        rc, out, _ = _run_git(
            ["merge-base", "--is-ancestor", want_sha, "HEAD"],
            cwd=str(checkout),
            timeout=GIT_LS_TIMEOUT,
        )
        on_branch = rc == 0
        if head != want_sha and not on_branch:
            return False, f"pinned sha {want_sha[:8]} is not HEAD and not on the branch"
    if want_ver and manifest.get("version") != want_ver:
        return False, f"pinned version {want_ver} != app.json version {manifest.get('version')!r}"
    if isinstance(pin, dict) and pin.get("name") and manifest.get("name") != pin["name"]:
        return False, f"pinned name {pin['name']} != app.json name {manifest.get('name')!r}"
    return True, f"pin ok ({want_sha[:8] if want_sha else want_ver})"


# --------------------------------------------------------------------------- #
# Dry-run / install
# --------------------------------------------------------------------------- #


@dataclass
class ActionResult:
    ok: bool
    name: str
    action: str
    message: str
    details: list[str] = field(default_factory=list)
    sha: str = ""
    version: str = ""
    repo: str = ""


def _registry_pins_for(entry: AppEntry, cfg: dict) -> dict:
    if entry.branch == NEXT_BRANCH:
        return {}  # pins describe the stable version; next is work in flight
    for spec in _registry_specs(cfg):
        if spec.repo == entry.registry_repo:
            # Read pins from the branch the index was read from, so a next-read
            # registry does not reach back to latest's pins.
            read_branch = entry.registry_branch or _registry_read_branch(spec, cfg)[0]
            if read_branch == NEXT_BRANCH:
                return {}  # pins describe the stable version; next is work in flight
            _, pins, _ = _read_registry(spec, read_branch)
            return pins
    return {}


def _checkout_for(
    name: str, cfg: dict, action: str
) -> tuple[ActionResult | None, AppEntry | None, Path, dict, str, list[str]]:
    """Sync the registry's branch for *name* and run the pin check.
    Returns (error_or_None, entry, checkout, manifest, sha, details)."""
    entry = _find(name, cfg)
    if entry is None:
        return (
            ActionResult(False, name, action, f"app {name!r} not found in any readable registry"),
            None,
            Path(),
            {},
            "",
            [],
        )
    cache = app_sources_dir() / _app_slug(entry.repo, entry.branch)
    err = _sync_repo(entry.repo, entry.branch, cache)
    if err:
        return ActionResult(False, name, action, err, repo=entry.repo), entry, cache, {}, "", []
    manifest = _read_manifest(cache)
    sha = _head_sha(cache)
    pin_ok, pin_why = check_pin(name, cache, _registry_pins_for(entry, cfg))
    details = [
        f"repo: {entry.repo}",
        f"branch: {entry.branch}",
        f"version: {manifest.get('version', '?')}  sha: {sha[:8]}",
        f"pin: {pin_why}",
        f"source registry: {entry.registry_label or entry.registry_repo}",
    ]
    if not pin_ok:
        return (
            ActionResult(
                False,
                name,
                action,
                f"pin check failed: {pin_why}",
                details,
                sha,
                manifest.get("version", ""),
                entry.repo,
            ),
            entry,
            cache,
            manifest,
            sha,
            details,
        )
    problems = scan_app(cache)
    if problems:
        details += problems[:20]
        return (
            ActionResult(
                False,
                name,
                action,
                "This app package contains paths tied to a developer computer. The publisher must fix the package before installation.",
                details,
                sha,
                manifest.get("version", ""),
                entry.repo,
            ),
            entry,
            cache,
            manifest,
            sha,
            details,
        )
    return None, entry, cache, manifest, sha, details


def _setup_steps(manifest: dict) -> list[str]:
    """What Update runs after the files are replaced, in plain words."""
    steps = []
    script = (manifest.get("setup") or {}).get("onInstall", "")
    if script:
        steps.append(f"run the app's install script: {script}")
    deps = manifest.get("dependencies") or {}
    if deps.get("commands") or deps.get("optionalCommands"):
        steps.append(
            "check required tools: "
            + ", ".join(
                list(deps.get("commands") or [])
                + [f"{c} (optional)" for c in deps.get("optionalCommands") or []]
            )
        )
    return steps


def dry_run(name: str, cfg: dict | None = None) -> ActionResult:
    """Say what Update would do. Never refuses because of installed-copy differences."""
    cfg = cfg or load_config()
    err, entry, cache, manifest, sha, details = _checkout_for(name, cfg, "dry-run")
    if err:
        return err
    inst = installed_apps_dir() / name
    if inst.exists():
        diffs, known = _local_edits(name, cache, inst)
        if diffs:
            what = "edited since install" if known else "differ from the branch"
            details.append(
                f"{len(diffs)} installed file(s) {what} and will be replaced: {', '.join(diffs[:10])}"
            )
        details.append("would replace the installed files with the branch version (data/ is kept)")
    else:
        details.append("not installed — would install")
    details += [f"then {s}" for s in _setup_steps(manifest)]
    return ActionResult(
        True, name, "dry-run", "dry run ok", details, sha, manifest.get("version", ""), entry.repo
    )


def prepare(name: str, cfg: dict | None = None) -> dict:
    """Step 1 of Update: get the registry's branch ready to install.

    The browser then asks KiroCrew itself to install or update the app from
    ``source`` (only the dashboard user may do that), and calls finish()."""
    cfg = cfg or load_config()
    err, entry, cache, manifest, sha, details = _checkout_for(name, cfg, "update")
    if err:
        _logged(err)
        return {"ok": False, "message": err.message, "details": err.details}
    return {
        "ok": True,
        "name": name,
        "source": str(cache),
        "sha": sha,
        "branch": entry.branch,
        "version": manifest.get("version", ""),
        "installed": (installed_apps_dir() / name).exists(),
        "details": details,
    }


INSTALL_SCRIPT_TIMEOUT = 1800  # pip, Playwright browsers, models: can take a while


def _bash_if_not_executable(script: str, cwd: Path) -> str:
    """`onInstall: scripts/install.sh` fails with 'Permission denied' when git
    stored the file without its executable bit. Run such a file with bash."""
    first, _, rest = script.strip().partition(" ")
    path = cwd / first
    if first.endswith(".sh") and path.is_file() and not os.access(path, os.X_OK):
        return f"bash {first} {rest}".strip()
    return script


def _run_install_script(script: str, cwd: Path) -> tuple[int, str]:
    """Run setup.onInstall the way KiroCrew's own registry install does:
    bash with set -euo pipefail, from the app's source checkout, non-interactive."""
    env = dict(os.environ)
    env["NONINTERACTIVE"] = "1"
    # App backends run inside the gateway, so their packages belong in the
    # gateway's Python. Scripts use ${PYTHON:-python3}; without this they hit
    # Homebrew's python3, which refuses pip (externally-managed-environment).
    env.setdefault("PYTHON", sys.executable)
    script = _bash_if_not_executable(script, cwd)
    try:
        bash = shutil.which("bash")
        if not bash:
            return (
                127,
                "This app needs Bash for setup. Install Bash and restart Kiro Crew so the background service can find it.",
            )
        proc = subprocess.run(
            [bash, "-c", f"set -euo pipefail\n{script}"],
            cwd=str(cwd),
            env=env,
            capture_output=True,
            text=True,
            timeout=INSTALL_SCRIPT_TIMEOUT,
        )
        return proc.returncode, (proc.stdout + proc.stderr)
    except subprocess.TimeoutExpired:
        return 124, f"install script timed out after {INSTALL_SCRIPT_TIMEOUT}s"


def finish(
    name: str, sha: str, kirocrew_result: dict | None = None, cfg: dict | None = None
) -> ActionResult:
    """Step 3 of Update, after KiroCrew replaced the files: run the app's
    install script (venv, pip packages...), check required tools, and record
    what was installed."""
    cfg = cfg or load_config()
    entry = _find(name, cfg)
    if entry is None:
        return _logged(
            ActionResult(False, name, "update", f"app {name!r} not found in any readable registry")
        )
    cache = app_sources_dir() / _app_slug(entry.repo, entry.branch)
    inst = installed_apps_dir() / name
    manifest = _read_manifest(cache)
    version = manifest.get("version", "")
    details = [
        f"repo: {entry.repo}",
        f"branch: {entry.branch}",
        f"version: {version}",
        f"sha: {sha[:8]}",
    ]
    kc = kirocrew_result or {}
    if kc and not kc.get("ok", False):
        details.append(f"KiroCrew: {kc.get('error') or kc.get('message') or 'failed'}")
        return _logged(
            ActionResult(
                False,
                name,
                "update",
                "KiroCrew could not install the files",
                details,
                sha,
                version,
                entry.repo,
            )
        )
    if not inst.exists():
        return _logged(
            ActionResult(
                False,
                name,
                "update",
                "app is not installed after the KiroCrew step",
                details,
                sha,
                version,
                entry.repo,
            )
        )
    if _head_sha(cache) != sha:
        details.append("note: the branch moved while updating; recorded the installed commit")
    ok = True
    script = (manifest.get("setup") or {}).get("onInstall", "")
    if script:
        rc, out = _run_install_script(script, cache)
        details.append(f"install script `{script}` exit={rc}")
        tail = out.strip().splitlines()[-15:]
        details += [f"  {line[:300]}" for line in tail]
        if rc != 0:
            ok = False
    deps = manifest.get("dependencies") or {}
    missing = [c for c in deps.get("commands") or [] if not shutil.which(c)]
    missing_opt = [c for c in deps.get("optionalCommands") or [] if not shutil.which(c)]
    if missing:
        ok = False
        details.append(f"MISSING required tools: {', '.join(missing)}")
    if missing_opt:
        details.append(f"missing optional tools (some features off): {', '.join(missing_opt)}")
    write_stamp(name, entry.repo, entry.branch, sha, inst)
    recheck_installed(name)
    msg = (
        "updated" if ok else "files updated, but the setup step failed (click the line for details)"
    )
    return _logged(ActionResult(ok, name, "update", msg, details, sha, version, entry.repo))


def install(name: str, cfg: dict | None = None, *, force: bool = False) -> ActionResult:
    """CLI path: install an app that is NOT installed yet (KiroCrew's CLI
    refuses to install over an installed app). The page uses prepare/finish."""
    cfg = cfg or load_config()
    err, entry, cache, manifest, sha, details = _checkout_for(name, cfg, "install")
    if err:
        return _logged(err)
    if (installed_apps_dir() / name).exists():
        return _logged(
            ActionResult(
                False,
                name,
                "install",
                "already installed: use Update on the Registry Management page",
                details,
                sha,
                manifest.get("version", ""),
                entry.repo,
            )
        )
    rc, out, cerr = _kirocrew_install(cache)
    details.append(f"kirocrew app install rc={rc}")
    if out.strip():
        details.append(out.strip()[:400])
    if cerr.strip():
        details.append(cerr.strip()[-400:])
    if rc != 0:
        return _logged(
            ActionResult(
                False,
                name,
                "install",
                "install failed",
                details,
                sha,
                manifest.get("version", ""),
                entry.repo,
            )
        )
    return finish(name, sha, None, cfg)


def _kirocrew_install(src: Path) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            ["kirocrew", "app", "install", str(src)],
            capture_output=True,
            text=True,
            timeout=GIT_OP_TIMEOUT,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except FileNotFoundError:
        return 127, "", "kirocrew not found on PATH"
    except subprocess.TimeoutExpired:
        return 124, "", "kirocrew install timed out"


def _find(name: str, cfg: dict) -> AppEntry | None:
    # Cached list first: re-resolving every registry for one app is the slow path.
    cached = read_cache()
    if cached is not None:
        for d in cached.get("apps", []):
            if d.get("name") == name:
                return _entry_from_dict(d)
    for e in resolve_apps(cfg):
        if e.name == name:
            return e
    return None


# --------------------------------------------------------------------------- #
# Cached app list (so opening the page does not re-check every registry)
# --------------------------------------------------------------------------- #


def cache_path() -> Path:
    return data_dir() / APPS_CACHE_FILE


def _entry_to_dict(e: AppEntry) -> dict:
    return {
        "name": e.name,
        "repo": e.repo,
        "branch": e.branch,
        "registry_label": e.registry_label,
        "registry_repo": e.registry_repo,
        "description": e.description,
        "pinned": e.pinned,
        "installed_version": e.installed_version,
        "state": e.state,
        "notes": list(e.notes),
        "channel_source": e.channel_source,
        "registry_branch": e.registry_branch,
        "requested_branch": e.requested_branch or e.branch,
    }


def _entry_from_dict(d: dict) -> AppEntry:
    return AppEntry(
        name=d.get("name", ""),
        repo=d.get("repo", ""),
        branch=d.get("branch", "main"),
        registry_label=d.get("registry_label", ""),
        registry_repo=d.get("registry_repo", ""),
        description=d.get("description", ""),
        pinned=d.get("pinned", ""),
        installed_version=d.get("installed_version", ""),
        state=d.get("state", "Not installed"),
        notes=list(d.get("notes", [])),
        channel_source=d.get("channel_source", ""),
        registry_branch=d.get("registry_branch", ""),
        requested_branch=d.get("requested_branch", d.get("branch", "")),
    )


def read_cache() -> dict | None:
    """The last saved app list, or None when there is none (or it is unreadable)."""
    try:
        data = json.loads(cache_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) and isinstance(data.get("apps"), list) else None


def _write_cache(data: dict) -> None:
    p = cache_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(p)


def clear_cache() -> None:
    try:
        cache_path().unlink()
    except FileNotFoundError:
        pass


def refresh_cache(cfg: dict | None = None) -> dict:
    """Re-check every registry (git fetch), save and return the app list."""
    cfg = cfg or load_config()
    log: list[str] = []
    registry_statuses: list[dict] = []
    entries = resolve_apps(cfg, log, registry_statuses=registry_statuses)
    data = {
        "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "apps": [_entry_to_dict(e) for e in entries],
        "notes": log,
        "registryStatuses": registry_statuses,
    }
    _write_cache(data)
    return data


def cached_or_refresh(cfg: dict | None = None) -> dict:
    """The saved list when there is one; a full check only the first time."""
    return read_cache() or refresh_cache(cfg)


def recheck_installed(name: str) -> None:
    """After an install, update ONE app's installed state in the saved list (no fetch)."""
    data = read_cache()
    if data is None:
        return
    for d in data.get("apps", []):
        if d.get("name") != name:
            continue
        e = _entry_from_dict(d)
        e.notes = []
        e.installed_version = ""
        checkout = app_sources_dir() / _app_slug(e.repo, e.branch)
        if checkout.exists():
            _fill_installed_state(e, checkout)
        d.update(_entry_to_dict(e))
    _write_cache(data)


# --------------------------------------------------------------------------- #
# Logging
# --------------------------------------------------------------------------- #


def _logged(res: ActionResult) -> ActionResult:
    ts = time.strftime("%Y%m%d-%H%M%S")
    line = {
        "ts": ts,
        "ok": res.ok,
        "name": res.name,
        "action": res.action,
        "message": res.message,
        "repo": res.repo,
        "version": res.version,
        "sha": res.sha,
        "details": res.details,
    }
    try:
        (logs_dir() / f"{ts}-{res.name}.log").write_text(json.dumps(line, indent=2))
    except OSError:
        pass
    return res


def recent_logs(limit: int = 20) -> list[dict]:
    out: list[dict] = []
    try:
        files = sorted(logs_dir().glob("*.log"), reverse=True)[:limit]
    except OSError:
        return out
    for f in files:
        try:
            out.append(json.loads(f.read_text()))
        except (OSError, ValueError):
            continue
    return out


# --------------------------------------------------------------------------- #
# Registry list editing (used by the page)
# --------------------------------------------------------------------------- #


def add_registry(repo: str, branch: str, label: str, cfg: dict | None = None) -> dict:
    cfg = cfg or load_config()
    # Adding a registry is an explicit owner action. Admit its organisation,
    # while app entries from unrelated organisations still fail the allowlist.
    org = github_org(repo)
    if org:
        allowed = list(cfg.get("allowed_orgs") or DEFAULT_ALLOWED_ORGS)
        cfg["allowed_orgs"] = allowed
        if org not in allowed:
            allowed.append(org)
    elif not is_local_path(repo):
        raise ValueError("Use a GitHub repository URL or an explicit local registry folder.")
    cfg.setdefault("registries", []).append({"repo": repo, "branch": branch, "label": label})
    save_config(cfg)
    return cfg


def remove_registry(index: int, cfg: dict | None = None) -> dict:
    cfg = cfg or load_config()
    regs = cfg.get("registries", [])
    if 0 <= index < len(regs):
        regs.pop(index)
        save_config(cfg)
    return cfg


def move_registry(index: int, delta: int, cfg: dict | None = None) -> dict:
    cfg = cfg or load_config()
    regs = cfg.get("registries", [])
    j = index + delta
    if 0 <= index < len(regs) and 0 <= j < len(regs):
        regs[index], regs[j] = regs[j], regs[index]
        save_config(cfg)
    return cfg


def set_channel(channel: str, cfg: dict | None = None) -> dict:
    """The general choice for all apps: latest or next."""
    if channel not in CHANNELS:
        raise ValueError(f"channel must be one of {CHANNELS}")
    cfg = cfg or load_config()
    cfg["channel"] = channel
    save_config(cfg)
    return cfg


def set_app_channel(repo: str, channel: str, cfg: dict | None = None) -> dict:
    """This app's own choice: latest, next, or "default" (follow the general choice)."""
    if not repo:
        raise ValueError("repo required")
    if channel not in (*CHANNELS, "default"):
        raise ValueError("channel must be latest, next or default")
    cfg = cfg or load_config()
    chans = cfg.setdefault("app_channels", {})
    if channel == "default":
        chans.pop(repo_key(repo), None)
    else:
        chans[repo_key(repo)] = channel
    save_config(cfg)
    return cfg


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #


def _print_table(entries: list[AppEntry], log: list[str]) -> None:
    hdr = f"{'NAME':<28} {'REGISTRY':<16} {'BRANCH':<10} {'PIN':<10} {'INSTALLED':<10} STATE"
    print(hdr)
    print("-" * len(hdr))
    for e in entries:
        print(
            f"{e.name:<28} {(e.registry_label or '')[:15]:<16} {e.branch:<10} "
            f"{(e.pinned or 'unpinned')[:10]:<10} {(e.installed_version or '-'):<10} {e.state}"
        )
    if log:
        print("\n--- notes ---")
        for line in log:
            print(f"  {line}")


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Registry Management install engine")
    ap.add_argument("--list", action="store_true", help="list resolved apps")
    ap.add_argument(
        "--dry-run",
        nargs="?",
        const="*",
        metavar="NAME",
        help="dry-run one app, or all when no name",
    )
    ap.add_argument("--install", metavar="NAME", help="install one app")
    ap.add_argument(
        "--force", action="store_true", help="with --install: back up & overwrite local changes"
    )
    ap.add_argument(
        "--refresh",
        action="store_true",
        help="re-check every registry and save the app list the page shows",
    )
    args = ap.parse_args(argv)

    cfg = load_config()

    if args.refresh:
        data = refresh_cache(cfg)
        print(f"refreshed {len(data['apps'])} app(s) at {data['checkedAt']} -> {cache_path()}")
        return 0

    if args.list:
        data = refresh_cache(cfg)
        _print_table([_entry_from_dict(d) for d in data["apps"]], data["notes"])
        return 0

    if args.dry_run is not None:
        if args.dry_run == "*":
            log2: list[str] = []
            entries = resolve_apps(cfg, log2)
            rc = 0
            for e in entries:
                r = dry_run(e.name, cfg)
                mark = "OK " if r.ok else "XX "
                print(f"{mark}{e.name}: {r.message}")
                for d in r.details:
                    print(f"      {d}")
                if not r.ok:
                    rc = 1
            for line in log2:
                print(f"  note: {line}")
            return rc
        r = dry_run(args.dry_run, cfg)
        print(f"{'OK' if r.ok else 'FAIL'}: {r.message}")
        for d in r.details:
            print(f"  {d}")
        return 0 if r.ok else 1

    if args.install:
        r = install(args.install, cfg, force=args.force)
        print(f"{'OK' if r.ok else 'FAIL'}: {r.message}")
        for d in r.details:
            print(f"  {d}")
        return 0 if r.ok else 1

    ap.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(main())
