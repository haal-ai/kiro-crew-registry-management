"""Tests for the Registry Management engine. No network: fake registries and app
repos are built as local bare git repos under a tmp dir."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent / "backend"
sys.path.insert(0, str(BACKEND))

import installer  # noqa: E402

_UID = [0]


def _uid() -> int:
    _UID[0] += 1
    return _UID[0]


# --------------------------------------------------------------------------- #
# git fixtures
# --------------------------------------------------------------------------- #


def _git(args, cwd, env=None):
    e = dict(os.environ)
    e["GIT_TERMINAL_PROMPT"] = "0"
    e.setdefault("GIT_AUTHOR_NAME", "t")
    e.setdefault("GIT_AUTHOR_EMAIL", "t@t")
    e.setdefault("GIT_COMMITTER_NAME", "t")
    e.setdefault("GIT_COMMITTER_EMAIL", "t@t")
    if env:
        e.update(env)
    return subprocess.run(
        ["git", *args], cwd=str(cwd), env=e, capture_output=True, text=True, check=True
    )


def make_app_repo(
    root: Path, name: str, version: str, branch: str = "main", description: str = ""
) -> Path:
    """A bare git repo for an app, with app.json + a page, on *branch*."""
    uid = _uid()
    work = root / f"{name}-work-{uid}"
    work.mkdir(parents=True)
    (work / "app.json").write_text(
        json.dumps(
            {
                "name": name,
                "displayName": name.title(),
                "version": version,
                "description": description or f"{name} app",
                "ui": {"entry": "index.mjs", "pages": [{"route": f"/{name}", "label": name}]},
            },
            indent=2,
        )
    )
    (work / "index.mjs").write_text(f"export default function(){{return '{name}'}}\n")
    _git(["init", "-q", "-b", branch], work)
    _git(["add", "-A"], work)
    _git(["commit", "-q", "-m", "init"], work)
    bare = root / f"{name}-{uid}.git"
    _git(["clone", "-q", "--bare", str(work), str(bare)], root)
    return bare


def make_registry_repo(
    root: Path, label: str, apps: list[dict], branch: str = "main", pins: dict | None = None
) -> Path:
    work = root / f"reg-{label}-work"
    work.mkdir(parents=True)
    (work / "app-registry.json").write_text(json.dumps({"apps": apps}, indent=2))
    if pins:
        (work / "pins.json").write_text(json.dumps({"pins": pins}, indent=2))
    _git(["init", "-q", "-b", branch], work)
    _git(["add", "-A"], work)
    _git(["commit", "-q", "-m", "init"], work)
    bare = root / f"reg-{label}.git"
    _git(["clone", "-q", "--bare", str(work), str(bare)], root)
    return bare


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """Isolate all engine paths under tmp."""
    data = tmp_path / "data"
    data.mkdir()
    monkeypatch.setenv("KIROCREW_REGISTRY_MANAGEMENT_DATA", str(data))
    monkeypatch.setenv("KIROCREW_REGISTRY_MANAGEMENT_CONFIG", str(data / "config.json"))
    monkeypatch.setenv("KIROCREW_APP_SOURCES", str(tmp_path / "sources"))
    monkeypatch.setenv("KIROCREW_APPS_DIR", str(tmp_path / "apps"))
    monkeypatch.setenv("KIROCREW_APP_BACKUPS", str(tmp_path / "backups"))
    (tmp_path / "apps").mkdir()
    installer._LS_CACHE.clear()
    return tmp_path


def write_config(cfg: dict):
    installer.save_config(cfg)


# --------------------------------------------------------------------------- #
# tests
# --------------------------------------------------------------------------- #


def test_single_registry_lists_app(env):
    repos = env / "repos"
    app = make_app_repo(repos, "alpha", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "My team"}],
        }
    )
    log: list[str] = []
    entries = installer.resolve_apps(installer.load_config(), log)
    assert [e.name for e in entries] == ["alpha"]
    assert entries[0].registry_label == "My team"
    assert entries[0].state == "Not installed"


def test_priority_first_readable_wins(env):
    repos = env / "repos"
    app_main = make_app_repo(repos, "beta", "1.0.0", branch="main")
    app_rel = make_app_repo(repos, "beta", "2.0.0", branch="main")  # separate repo, same name
    reg1 = make_registry_repo(repos, "team", [{"repo": str(app_main), "branch": "main"}])
    reg2 = make_registry_repo(repos, "shared", [{"repo": str(app_rel), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [
                {"repo": str(reg1), "branch": "main", "label": "My team"},
                {"repo": str(reg2), "branch": "main", "label": "Shared catalog"},
            ],
        }
    )
    log: list[str] = []
    entries = installer.resolve_apps(installer.load_config(), log)
    # only one 'beta', from the first (higher priority) registry
    betas = [e for e in entries if e.name == "beta"]
    assert len(betas) == 1
    assert betas[0].registry_label == "My team", log
    assert betas[0].installed_version == ""  # not installed
    assert any("replaced by" in m or "already provided" in m for m in log)


def test_priority_reorder_changes_winner(env):
    repos = env / "repos"
    app_a = make_app_repo(repos, "gamma", "1.0.0")
    app_b = make_app_repo(repos, "gamma", "2.0.0")
    reg1 = make_registry_repo(repos, "team", [{"repo": str(app_a), "branch": "main"}])
    reg2 = make_registry_repo(repos, "shared", [{"repo": str(app_b), "branch": "main"}])
    base = [
        {"repo": str(reg1), "branch": "main", "label": "My team"},
        {"repo": str(reg2), "branch": "main", "label": "Shared catalog"},
    ]
    write_config({"allow_local": True, "allowed_orgs": [], "registries": base})
    e1 = installer.resolve_apps(installer.load_config(), [])
    assert [e for e in e1 if e.name == "gamma"][0].registry_label == "My team"
    # swap order
    write_config({"allow_local": True, "allowed_orgs": [], "registries": list(reversed(base))})
    installer._LS_CACHE.clear()
    e2 = installer.resolve_apps(installer.load_config(), [])
    assert [e for e in e2 if e.name == "gamma"][0].registry_label == "Shared catalog"


def test_unreadable_app_hidden(env):
    repos = env / "repos"
    good = make_app_repo(repos, "delta", "1.0.0")
    reg = make_registry_repo(
        repos,
        "team",
        [
            {"repo": str(good), "branch": "main"},
            {"repo": "/does/not/exist.git", "branch": "main"},
        ],
    )
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    log: list[str] = []
    entries = installer.resolve_apps(installer.load_config(), log)
    assert [e.name for e in entries] == ["delta"]
    assert any("not readable" in m for m in log)


def test_allowed_orgs_refuses_other_github_org(env):
    cfg = {"allow_local": True, "allowed_orgs": ["example-org"]}
    ok, _ = installer.org_allowed("https://github.com/example-org/kiro-crew-canvas", cfg)
    assert ok
    bad, why = installer.org_allowed("https://github.com/someone-else/evil", cfg)
    assert not bad and "not in allowed_orgs" in why


def test_local_refused_when_disallowed(env):
    cfg = {"allow_local": False, "allowed_orgs": ["example-org"]}
    ok, why = installer.org_allowed("/some/local/path", cfg)
    assert not ok and "allow_local" in why


def test_pin_pass_and_refuse(env):
    repos = env / "repos"
    app = make_app_repo(repos, "epsilon", "3.1.0")
    reg = make_registry_repo(
        repos,
        "team",
        [{"repo": str(app), "branch": "main"}],
        pins={"epsilon": {"version": "3.1.0"}},
    )
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    cfg = installer.load_config()
    r_ok = installer.dry_run("epsilon", cfg)
    assert r_ok.ok, r_ok.message
    # now pin to a wrong version
    reg2 = make_registry_repo(
        repos,
        "team2",
        [{"repo": str(app), "branch": "main"}],
        pins={"epsilon": {"version": "9.9.9"}},
    )
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg2), "branch": "main", "label": "T2"}],
        }
    )
    installer._LS_CACHE.clear()
    cfg2 = installer.load_config()
    r_bad = installer.dry_run("epsilon", cfg2)
    assert not r_bad.ok and "pin" in r_bad.message.lower()


def test_local_changes_guard(env):
    repos = env / "repos"
    app = make_app_repo(repos, "zeta", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    # fake an installed copy with a local change
    inst = env / "apps" / "zeta"
    inst.mkdir(parents=True)
    (inst / "app.json").write_text(json.dumps({"name": "zeta", "version": "1.0.0"}))
    (inst / "index.mjs").write_text("LOCALLY EDITED")
    (inst / "installed.json").write_text(json.dumps({"version": "1.0.0"}))
    cfg = installer.load_config()
    entries = installer.resolve_apps(cfg, [])
    zeta = [e for e in entries if e.name == "zeta"][0]
    # No install record: it differs, but we cannot call it a local edit.
    assert zeta.state == installer.STATE_DIFFERENT
    # Dry run no longer refuses: it says the files will be replaced.
    r = installer.dry_run("zeta", cfg)
    assert r.ok and any("will be replaced" in d for d in r.details)


def _stub_copy_install(monkeypatch, env):
    """Stub `kirocrew app install`: copy the checkout into the apps dir."""
    import shutil as _sh

    def fake(src):
        name = json.loads((src / "app.json").read_text())["name"]
        dest = env / "apps" / name
        if dest.exists():
            _sh.rmtree(dest)
        _sh.copytree(src, dest, ignore=_sh.ignore_patterns(".git"))
        (dest / "installed.json").write_text(json.dumps({"version": "1.0.0"}))
        return 0, "installed (stub)", ""

    monkeypatch.setattr(installer, "_kirocrew_install", fake)


def _page_update(name, env):
    """What the page does: prepare -> KiroCrew update (simulated copy) -> finish."""
    import shutil as _sh

    prep = installer.prepare(name)
    assert prep["ok"] and prep["installed"], prep
    src = Path(prep["source"])
    dest = env / "apps" / name
    data = dest / "data"
    keep = data.exists()
    if keep:
        _sh.move(str(data), str(env / "kept-data"))
    _sh.rmtree(dest)
    _sh.copytree(src, dest, ignore=_sh.ignore_patterns(".git"))
    if keep:
        _sh.move(str(env / "kept-data"), str(data))
    return installer.finish(name, prep["sha"], {"ok": True})


def _state(name):
    cfg = installer.load_config()
    installer._LS_CACHE.clear()
    return [e for e in installer.resolve_apps(cfg, []) if e.name == name][0]


def test_stamp_up_to_date_then_local_edit(env, monkeypatch):
    repos = env / "repos"
    app = make_app_repo(repos, "kappa", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    _stub_copy_install(monkeypatch, env)
    assert installer.install("kappa", installer.load_config()).ok
    assert "kappa" in installer.read_stamps()
    assert _state("kappa").state == "Up to date"
    # runtime data and steering docs never count as edits
    (env / "apps" / "kappa" / "data").mkdir()
    (env / "apps" / "kappa" / "data" / "x.json").write_text("{}")
    assert _state("kappa").state == "Up to date"
    (env / "apps" / "kappa" / "index.mjs").write_text("EDITED")
    e = _state("kappa")
    assert e.state == "Local changes" and any("index.mjs" in n for n in e.notes)
    # Update just updates: no refusal, the edit is replaced.
    assert _page_update("kappa", env).ok
    assert _state("kappa").state == "Up to date"


def test_stamp_older_install_is_update_not_local_change(env, monkeypatch):
    repos = env / "repos"
    app = make_app_repo(repos, "lambda", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    _stub_copy_install(monkeypatch, env)
    assert installer.install("lambda", installer.load_config()).ok
    # a new commit lands on the branch; the installed copy is untouched
    work = repos / "lambda-new"
    _git(["clone", "-q", str(app), str(work)], repos)
    (work / "index.mjs").write_text("NEWER")
    _git(["commit", "-qam", "newer"], work)
    _git(["push", "-q", "origin", "main"], work)
    assert _state("lambda").state == "Update available"
    assert _page_update("lambda", env).ok
    assert _state("lambda").state == "Up to date"
    assert (env / "apps" / "lambda" / "index.mjs").read_text() == "NEWER"


def test_logs_written_on_install_attempt(env, monkeypatch):
    repos = env / "repos"
    app = make_app_repo(repos, "eta", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    # stub kirocrew install so no real install happens
    _stub_copy_install(monkeypatch, env)
    cfg = installer.load_config()
    r = installer.install("eta", cfg)
    assert r.ok, r.message
    logs = installer.recent_logs()
    assert logs and logs[0]["name"] == "eta" and logs[0]["ok"] is True


def test_install_not_found(env):
    write_config({"allow_local": True, "allowed_orgs": [], "registries": []})
    r = installer.install("nope", installer.load_config())
    assert not r.ok and "not found" in r.message


def test_registry_edit_ops(env):
    write_config({"allow_local": True, "allowed_orgs": [], "registries": []})
    installer.add_registry("/r1", "main", "One")
    installer.add_registry("/r2", "main", "Two")
    cfg = installer.load_config()
    assert [r["label"] for r in cfg["registries"]] == ["One", "Two"]
    installer.move_registry(1, -1)
    cfg = installer.load_config()
    assert [r["label"] for r in cfg["registries"]] == ["Two", "One"]
    installer.remove_registry(0)
    cfg = installer.load_config()
    assert [r["label"] for r in cfg["registries"]] == ["One"]


# --------------------------------------------------------------------------- #
# saved app list (page opens fast) + refresh
# --------------------------------------------------------------------------- #


def _one_app_registry(env, name="delta", version="1.0.0"):
    repos = env / "repos"
    app = make_app_repo(repos, name, version)
    reg = make_registry_repo(repos, f"team{_uid()}", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "My team"}],
        }
    )
    return app, reg


def test_cached_list_does_not_recheck_registries(env, monkeypatch):
    _one_app_registry(env)
    first = installer.cached_or_refresh()
    assert [a["name"] for a in first["apps"]] == ["delta"]
    assert first["checkedAt"].endswith("Z")

    # A second open must NOT touch git at all.
    def _boom(*a, **k):
        raise AssertionError("git must not run when a saved list exists")

    monkeypatch.setattr(installer, "_run_git", _boom)
    again = installer.cached_or_refresh()
    assert again == first


def test_refresh_picks_up_a_new_app(env):
    repos = env / "repos"
    app1 = make_app_repo(repos, "eps", "1.0.0")
    work = repos / "reg-grow-work"
    work.mkdir(parents=True)
    (work / "app-registry.json").write_text(json.dumps({"apps": [{"repo": str(app1)}]}))
    _git(["init", "-q", "-b", "main"], work)
    _git(["add", "-A"], work)
    _git(["commit", "-q", "-m", "one"], work)
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(work), "branch": "main", "label": "My team"}],
        }
    )
    assert [a["name"] for a in installer.cached_or_refresh()["apps"]] == ["eps"]

    app2 = make_app_repo(repos, "zeta", "1.0.0")
    (work / "app-registry.json").write_text(
        json.dumps({"apps": [{"repo": str(app1)}, {"repo": str(app2)}]})
    )
    _git(["commit", "-q", "-am", "two"], work)
    # Opening the page still shows the saved list...
    assert [a["name"] for a in installer.cached_or_refresh()["apps"]] == ["eps"]
    # ...Refresh (button or daily cron) shows the new app.
    assert sorted(a["name"] for a in installer.refresh_cache()["apps"]) == ["eps", "zeta"]


def test_install_lookup_uses_saved_list(env, monkeypatch):
    _one_app_registry(env, "eta")
    installer.refresh_cache()
    monkeypatch.setattr(
        installer,
        "resolve_apps",
        lambda *a, **k: (_ for _ in ()).throw(AssertionError("no full re-check")),
    )
    e = installer._find("eta", installer.load_config())
    assert e is not None and e.name == "eta"


def test_noise_files_are_not_local_changes(env, tmp_path):
    a, b = tmp_path / "a", tmp_path / "b"
    for d in (a, b):
        d.mkdir()
        (d / "app.json").write_text("{}")
    (b / ".pytest_cache").mkdir()
    (b / ".pytest_cache" / "README.md").write_text("x")
    (b / "installed.json.bak-20261005-212912").write_text("{}")
    assert installer._diff_trees(a, b) == []
    (b / "app.json").write_text('{"edited": true}')
    assert installer._diff_trees(a, b) == ["app.json"]


def test_slug_unique_for_long_paths():
    base = "/very/long/path/" + "x" * 150
    assert installer._slug(base + "/reg-team.git", "main") != installer._slug(
        base + "/reg-shared.git", "main"
    )


# --------------------------------------------------------------------------- #
# latest / next branch convention
# --------------------------------------------------------------------------- #


def _add_branch(bare: Path, branch: str, files: dict[str, str], root: Path) -> None:
    """Add *branch* to a bare repo, on top of its current HEAD, with *files* changed."""
    work = root / f"add-{branch}-{_uid()}"
    _git(["clone", "-q", str(bare), str(work)], root)
    _git(["checkout", "-q", "-b", branch], work)
    for rel, text in files.items():
        (work / rel).write_text(text)
    _git(["add", "-A"], work)
    _git(["commit", "-q", "--allow-empty", "-m", branch], work)
    _git(["push", "-q", "origin", f"refs/heads/{branch}:refs/heads/{branch}"], work)


def test_registry_on_next_installs_latest_entries_from_next(env):
    repos = env / "repos"
    gamma = make_app_repo(repos, "gamma", "1.0.0", branch="latest")
    _add_branch(
        gamma,
        "next",
        {
            "app.json": json.dumps(
                {
                    "name": "gamma",
                    "displayName": "Gamma",
                    "version": "1.1.0",
                    "description": "gamma app (next)",
                    "ui": {"entry": "index.mjs", "pages": [{"route": "/gamma", "label": "gamma"}]},
                }
            )
        },
        repos,
    )
    other = make_app_repo(repos, "delta", "1.0.0", branch="main")
    apps = [{"repo": str(gamma), "branch": "latest"}, {"repo": str(other), "branch": "main"}]
    reg = make_registry_repo(repos, "chan", apps, branch="latest")
    _add_branch(reg, "next", {}, repos)  # same registry file on both branches

    def resolve(reg_branch: str) -> dict[str, str]:
        installer._LS_CACHE.clear()
        write_config(
            {
                "allow_local": True,
                "allowed_orgs": [],
                "registries": [{"repo": str(reg), "branch": reg_branch, "label": "Official"}],
            }
        )
        log: list[str] = []
        entries = installer.resolve_apps(installer.load_config(), log)
        return {e.name: (e.branch, e.description) for e in entries}

    stable = resolve("latest")
    assert stable["gamma"] == ("latest", "gamma app")
    assert stable["delta"][0] == "main"

    in_flight = resolve("next")
    assert in_flight["gamma"] == ("next", "gamma app (next)")
    # An entry that names another branch is left alone.
    assert in_flight["delta"][0] == "main"


# --------------------------------------------------------------------------- #
# Choosing latest or next: one general choice + one per app
# --------------------------------------------------------------------------- #


def _channel_setup(env):
    repos = env / "repos"
    apps = {}
    for name in ("eps", "zeta"):
        bare = make_app_repo(repos, name, "1.0.0", branch="latest")
        _add_branch(
            bare,
            "next",
            {
                "app.json": json.dumps(
                    {
                        "name": name,
                        "version": "1.1.0",
                        "description": f"{name} (next)",
                        "ui": {
                            "entry": "index.mjs",
                            "pages": [{"route": f"/{name}", "label": name}],
                        },
                    }
                )
            },
            repos,
        )
        apps[name] = bare
    only_latest = make_app_repo(repos, "eta", "1.0.0", branch="latest")
    apps["eta"] = only_latest
    pins = {"eps": {"version": "1.0.0"}}
    reg = make_registry_repo(
        repos,
        "official",
        [{"repo": str(b), "branch": "latest"} for b in apps.values()],
        branch="latest",
        pins=pins,
    )
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "latest", "label": "Official"}],
        }
    )
    return apps


def _branches() -> dict:
    installer._LS_CACHE.clear()
    return {e.name: e for e in installer.resolve_apps(installer.load_config(), [])}


def test_default_channel_is_latest(env):
    _channel_setup(env)
    got = _branches()
    assert {n: e.branch for n, e in got.items()} == {
        "eps": "latest",
        "zeta": "latest",
        "eta": "latest",
    }
    assert got["eps"].pinned == "1.0.0"


def test_general_next_moves_every_app_to_next(env):
    _channel_setup(env)
    installer.set_channel("next")
    got = _branches()
    assert got["eps"].branch == "next" and got["eps"].description == "eps (next)"
    assert got["zeta"].branch == "next"
    # Pins describe the stable version: not applied on next.
    assert got["eps"].pinned == ""
    assert installer._registry_pins_for(got["eps"], installer.load_config()) == {}


def test_repo_without_next_falls_back_to_latest(env):
    _channel_setup(env)
    installer.set_channel("next")
    eta = _branches()["eta"]
    assert eta.branch == "latest"
    assert "no next branch — using latest" in eta.notes


def test_per_app_choice_overrides_general(env):
    apps = _channel_setup(env)
    installer.set_channel("next")
    installer.set_app_channel(str(apps["zeta"]) + "/", "latest")  # trailing slash still matches
    got = _branches()
    assert got["eps"].branch == "next" and got["eps"].channel_source == "all"
    assert got["zeta"].branch == "latest" and got["zeta"].channel_source == "app"
    installer.set_app_channel(str(apps["zeta"]), "default")
    assert _branches()["zeta"].branch == "next"


def test_per_app_next_while_general_latest(env):
    apps = _channel_setup(env)
    installer.set_app_channel(str(apps["eps"]), "next")
    got = _branches()
    assert got["eps"].branch == "next" and got["zeta"].branch == "latest"


def test_channel_values_are_validated(env):
    with pytest.raises(ValueError):
        installer.set_channel("main")
    with pytest.raises(ValueError):
        installer.set_app_channel("x", "release")


def test_saved_list_keeps_channel_source(env):
    apps = _channel_setup(env)
    installer.set_app_channel(str(apps["eps"]), "next")
    installer._LS_CACHE.clear()
    data = installer.refresh_cache()
    eps = next(d for d in data["apps"] if d["name"] == "eps")
    assert eps["branch"] == "next" and eps["channel_source"] == "app"


def test_finish_runs_install_script_and_checks_tools(env, monkeypatch):
    repos = env / "repos"
    uid = _uid()
    work = repos / f"mu-work-{uid}"
    work.mkdir(parents=True)
    (work / "app.json").write_text(
        json.dumps(
            {
                "name": "mu",
                "version": "1.0.0",
                "setup": {"onInstall": 'echo built > "$HOME_MARK"'},
                "dependencies": {
                    "commands": ["definitely-not-a-tool-xyz"],
                    "optionalCommands": ["also-missing-xyz"],
                },
            }
        )
    )
    _git(["init", "-q", "-b", "main"], work)
    _git(["add", "-A"], work)
    _git(["commit", "-q", "-m", "init"], work)
    bare = repos / f"mu-{uid}.git"
    _git(["clone", "-q", "--bare", str(work), str(bare)], repos)
    reg = make_registry_repo(repos, "team", [{"repo": str(bare), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    mark = env / "mark.txt"
    monkeypatch.setenv("HOME_MARK", str(mark))
    _stub_copy_install(monkeypatch, env)
    r = installer.install("mu", installer.load_config())
    assert mark.read_text().strip() == "built"  # install script ran
    assert not r.ok  # a required tool is missing
    assert any("MISSING required tools: definitely-not-a-tool-xyz" in d for d in r.details)
    assert any("also-missing-xyz" in d for d in r.details)
    assert "mu" in installer.read_stamps()


def test_cli_install_refuses_already_installed(env, monkeypatch):
    repos = env / "repos"
    app = make_app_repo(repos, "nu", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "T"}],
        }
    )
    _stub_copy_install(monkeypatch, env)
    assert installer.install("nu", installer.load_config()).ok
    r = installer.install("nu", installer.load_config())
    assert not r.ok and "use update" in r.message.lower()


def test_install_script_without_exec_bit_runs_with_bash(tmp_path):
    # git can store scripts/install.sh without its executable bit; running the
    # path directly then fails with "Permission denied".
    (tmp_path / "scripts").mkdir()
    sh = tmp_path / "scripts" / "install.sh"
    sh.write_text("echo setup-ran\n")
    sh.chmod(0o644)
    rc, out = installer._run_install_script("scripts/install.sh", tmp_path)
    assert rc == 0 and "setup-ran" in out
    # an executable script and a plain command are left as written
    sh.chmod(0o755)
    assert installer._bash_if_not_executable("scripts/install.sh", tmp_path) == "scripts/install.sh"
    assert installer._bash_if_not_executable("bash install.sh", tmp_path) == "bash install.sh"


# --------------------------------------------------------------------------- #
# The general Next choice reads the registry INDEX from next, so apps newly
# listed only on the registry's next branch appear.
# --------------------------------------------------------------------------- #


def _registry_with_next_index(env):
    """A registry on `latest` listing one app; its `next` branch lists two.

    Returns (reg_bare, {name: app_bare}). Every app repo carries latest+next.
    """
    repos = env / "repos"
    apps = {}
    for name in ("alpha", "beta"):
        bare = make_app_repo(repos, name, "1.0.0", branch="latest")
        _add_branch(
            bare,
            "next",
            {
                "app.json": json.dumps(
                    {
                        "name": name,
                        "version": "1.1.0",
                        "description": f"{name} (next)",
                        "ui": {
                            "entry": "index.mjs",
                            "pages": [{"route": f"/{name}", "label": name}],
                        },
                    }
                )
            },
            repos,
        )
        apps[name] = bare
    # latest index: alpha only; next index: alpha + beta (beta is new on next)
    latest_apps = [{"repo": str(apps["alpha"]), "branch": "latest"}]
    reg = make_registry_repo(
        repos, "official", latest_apps, branch="latest", pins={"alpha": {"version": "1.0.0"}}
    )
    next_apps = [
        {"repo": str(apps["alpha"]), "branch": "latest"},
        {"repo": str(apps["beta"]), "branch": "latest"},
    ]
    _add_branch(reg, "next", {"app-registry.json": json.dumps({"apps": next_apps})}, repos)
    return reg, apps


def test_general_latest_reads_registry_index_from_latest(env):
    reg, _apps = _registry_with_next_index(env)
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "channel": "latest",
            "registries": [{"repo": str(reg), "branch": "latest", "label": "Official"}],
        }
    )
    entries = {e.name: e for e in installer.resolve_apps(installer.load_config(), [])}
    # latest index lists only alpha
    assert set(entries) == {"alpha"}
    assert entries["alpha"].registry_branch == "latest"
    assert entries["alpha"].pinned == "1.0.0"  # latest pins apply


def test_general_next_reads_registry_index_from_next(env):
    reg, _apps = _registry_with_next_index(env)
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "channel": "next",
            "registries": [{"repo": str(reg), "branch": "latest", "label": "Official"}],
        }
    )
    installer._LS_CACHE.clear()
    entries = {e.name: e for e in installer.resolve_apps(installer.load_config(), [])}
    # next index lists alpha AND beta: the app new only on the registry's next
    # branch now appears.
    assert set(entries) == {"alpha", "beta"}
    assert entries["beta"].registry_branch == "next"
    assert entries["beta"].branch == "next"
    # Pins describe the stable version; a next-read registry does not enforce them.
    assert entries["alpha"].pinned == ""
    assert installer._registry_pins_for(entries["alpha"], installer.load_config()) == {}


def test_general_next_falls_back_when_registry_has_no_next(env):
    repos = env / "repos"
    app = make_app_repo(repos, "alpha", "1.0.0", branch="latest")
    reg = make_registry_repo(
        repos, "official", [{"repo": str(app), "branch": "latest"}], branch="latest"
    )
    # NO next branch on the registry.
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "channel": "next",
            "registries": [{"repo": str(reg), "branch": "latest", "label": "Official"}],
        }
    )
    installer._LS_CACHE.clear()
    log: list[str] = []
    entries = {e.name: e for e in installer.resolve_apps(installer.load_config(), log)}
    assert set(entries) == {"alpha"}
    assert entries["alpha"].registry_branch == "latest"  # fell back
    assert any("registry has no next branch" in m for m in log)


def test_registry_configured_on_other_branch_is_unchanged_by_next(env):
    """A local registry on `main` is not switched to next by the general choice."""
    repos = env / "repos"
    app = make_app_repo(repos, "alpha", "1.0.0", branch="main")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}], branch="main")
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "channel": "next",
            "registries": [{"repo": str(reg), "branch": "main", "label": "My team"}],
        }
    )
    installer._LS_CACHE.clear()
    entries = {e.name: e for e in installer.resolve_apps(installer.load_config(), [])}
    assert entries["alpha"].registry_branch == "main"


def test_registry_branch_read_helper(env):
    repos = env / "repos"
    reg = make_registry_repo(repos, "official", [], branch="latest")
    _add_branch(reg, "next", {}, repos)
    spec = installer.RegistrySpec(repo=str(reg), branch="latest")
    installer._LS_CACHE.clear()
    assert installer._registry_read_branch(spec, {"channel": "latest"}) == ("latest", "")
    installer._LS_CACHE.clear()
    assert installer._registry_read_branch(spec, {"channel": "next"}) == ("next", "")
    # a registry on main is never switched
    spec_main = installer.RegistrySpec(repo=str(reg), branch="main")
    assert installer._registry_read_branch(spec_main, {"channel": "next"}) == ("main", "")


def test_giturl_only_registry_is_read(env):
    app = make_app_repo(env, "portable-alias", "1.0.0")
    reg = make_registry_repo(env, "giturl-only", [{"gitUrl": str(app), "branch": "main"}])
    rows, pins, error = installer._read_registry(installer.RegistrySpec(str(reg), "main"))
    assert not error
    assert rows[0]["repo"] == str(app)


def test_prepare_refuses_machine_bound_package_before_install(env, monkeypatch):
    entry = installer.AppEntry(
        "example", "https://github.com/example/app.git", "latest", "Example", "registry"
    )
    cache = installer.app_sources_dir() / installer._app_slug(entry.repo, entry.branch)
    cache.mkdir(parents=True)
    (cache / "app.json").write_text('{"name":"example","version":"1.0.0"}')
    (cache / "agents").mkdir()
    (cache / "agents/worker.json").write_text(
        '{"prompt":"file:///Users/someone/private/prompt.md"}'
    )
    monkeypatch.setattr(installer, "_find", lambda *args: entry)
    monkeypatch.setattr(installer, "_sync_repo", lambda *args: "")
    monkeypatch.setattr(installer, "_head_sha", lambda *args: "a" * 40)
    monkeypatch.setattr(installer, "_registry_pins_for", lambda *args: {})
    result = installer.prepare("example")
    assert not result["ok"]
    assert "publisher" in result["message"]
    assert any("agents/worker.json" in detail for detail in result["details"])
    assert not (installer.installed_apps_dir() / "example").exists()


def test_missing_bash_has_actionable_setup_error(tmp_path, monkeypatch):
    monkeypatch.setattr(installer.shutil, "which", lambda command: None)
    rc, output = installer._run_install_script("scripts/install.sh", tmp_path)
    assert rc == 127
    assert "background service" in output


def test_owner_can_add_a_registry_from_another_organisation(env):
    cfg = installer.add_registry("https://github.com/my-team/apps.git", "latest", "My team")
    assert installer.org_allowed("https://github.com/my-team/example.git", cfg)[0]
    assert not installer.org_allowed("https://github.com/unrelated/example.git", cfg)[0]


def test_registry_org_is_parsed_from_the_actual_github_host(env):
    for url in [
        "https://example.com/github.com/my-team/apps",
        "https://github.com.evil.example/my-team/apps",
        "https://" + ":".join(("fixture-user", "fixture-value")) + "@github.com/my-team/apps",
    ]:
        assert installer.github_org(url) is None


# --------------------------------------------------------------------------- #
# local-path recognition (POSIX, Windows, UNC, file://) -- offline, pure logic
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "repo",
    [
        "/home/me/repo",  # POSIX absolute
        "~/repo",  # POSIX home
        r"C:\Users\me\repo",  # Windows drive, backslash
        "C:/Users/me/repo",  # Windows drive, forward slash
        "d:/lower/drive/letter",  # drive letter is case-insensitive
        r"\\server\share\repo",  # UNC
        "file:///home/me/repo",  # file URL, POSIX
        "file:///C:/Users/me/repo",  # file URL, Windows drive
    ],
)
def test_is_local_path_accepts_local_forms(repo):
    assert installer.is_local_path(repo) is True


@pytest.mark.parametrize(
    "repo",
    [
        "https://github.com/haal-ai/kiro-crew-registry",
        "git@github.com:example-org/some-repo.git",
        "ssh://git@example.com/x.git",
        "github.com/org/repo",
    ],
)
def test_is_local_path_rejects_remote_urls(repo):
    assert installer.is_local_path(repo) is False


@pytest.mark.parametrize(
    "repo,expected",
    [
        ("/home/me/repo", "/home/me/repo"),
        (r"C:\Users\me\repo", r"C:\Users\me\repo"),
        ("C:/Users/me/repo", "C:/Users/me/repo"),
        # file:// URLs are decoded to a real OS path (scheme + spurious leading
        # slash before a drive letter removed), which was the Windows bug.
        ("file:///home/me/repo", "/home/me/repo"),
        ("file:///C:/Users/me/repo", "C:/Users/me/repo"),
        ("file:///C:/Users/with%20space/repo", "C:/Users/with space/repo"),
        (r"\\server\share\repo", r"\\server\share\repo"),
    ],
)
def test_local_fs_path_resolves_to_real_path(repo, expected):
    assert installer.local_fs_path(repo) == expected


def test_local_fs_path_returns_none_for_remote():
    assert installer.local_fs_path("https://github.com/org/repo") is None


def test_windows_path_probe_reports_missing_cleanly(tmp_path):
    """A non-existent Windows-style path probes as 'does not exist', not as a
    remote URL with 'no access'. Regression for the Windows local-repo bug."""
    installer._LS_CACHE.clear()
    missing = r"C:\definitely\not\here\repo" if os.name == "nt" else str(tmp_path / "nope")
    ok, detail = installer.can_read(missing, "main")
    assert not ok
    assert detail == "local path does not exist"


def test_file_url_to_real_repo_is_readable(tmp_path):
    """A ``file://`` URL pointing at a real local git repo is recognised and
    read -- previously it passed is_local_path but then failed the exists check
    because the ``file://`` scheme was never stripped."""
    installer._LS_CACHE.clear()
    work = tmp_path / "fileurl-work"
    work.mkdir()
    (work / "app.json").write_text("{}")
    _git(["init", "-q", "-b", "main"], work)
    _git(["add", "-A"], work)
    _git(["commit", "-q", "-m", "init"], work)
    url = work.as_uri()  # file:///... in the OS's own form
    ok, detail = installer.can_read(url, "main")
    assert ok, detail


def test_fresh_installation_starts_stable_without_registry_grants(env, monkeypatch):
    assert not installer.config_path().exists()
    cfg = installer.load_config()
    assert cfg["channel"] == "latest"
    assert cfg["registries"] == []
    assert cfg["allowed_orgs"] == []
    assert installer._registry_specs(cfg) == []
    assert not installer.org_allowed("https://github.com/unapproved-org/app", cfg)[0]
    cfg = installer.add_registry(
        "https://github.com/example-org/catalog", "latest", "Approved", cfg
    )
    assert cfg["allowed_orgs"] == ["example-org"]
    assert installer.org_allowed("https://github.com/example-org/app", cfg)[0]
    assert not installer.org_allowed("https://github.com/unapproved-org/app", cfg)[0]
    monkeypatch.setattr(installer, "can_read", lambda *args: (True, "ok"))
    spec = installer._registry_specs(cfg)[0]
    cfg["channel"] = "next"
    assert installer._registry_read_branch(spec, cfg)[0] == "next"
    assert installer._entry_branch({"branch": "next"}, spec, cfg)[0] == "next"
    cfg["channel"] = "latest"
    assert installer._registry_read_branch(spec, cfg)[0] == "latest"
    assert installer._entry_branch({"branch": "next"}, spec, cfg)[0] == "latest"


def test_existing_users_channel_is_preserved(env):
    cfg = installer.load_config()
    cfg["channel"] = "latest"
    installer.save_config(cfg)
    assert installer.load_config()["channel"] == "latest"
