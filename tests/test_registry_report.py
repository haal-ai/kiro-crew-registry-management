"""Per-registry discovery reporting and the requested-vs-effective branch.

Local bare git repos only; no network. The fixtures come from test_installer.py so the
engine is exercised the same way the page exercises it.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "backend"))

import installer  # noqa: E402
import pytest  # noqa: E402
from test_installer import (  # noqa: E402
    _add_branch,
    make_app_repo,
    make_registry_repo,
    write_config,
)


@pytest.fixture()
def env(tmp_path, monkeypatch):
    """Isolate every engine path under tmp, as the engine's own tests do."""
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


def _report(cfg: dict) -> list[dict]:
    statuses: list[dict] = []
    installer.resolve_apps(cfg, [], registry_statuses=statuses)
    return statuses


def test_report_counts_listed_and_provided_apps_per_registry(env):
    repos = env / "repos"
    alpha = make_app_repo(repos, "alpha", "1.0.0")
    beta = make_app_repo(repos, "beta", "1.0.0")
    first = make_registry_repo(
        repos,
        "first",
        [{"repo": str(alpha), "branch": "main"}, {"repo": str(beta), "branch": "main"}],
    )
    second = make_registry_repo(repos, "second", [{"repo": str(alpha), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [
                {"repo": str(first), "branch": "main", "label": "first"},
                {"repo": str(second), "branch": "main", "label": "second"},
            ],
        }
    )
    report = _report(installer.load_config())
    assert [r["label"] for r in report] == ["first", "second"]
    assert report[0]["status"] == "ready"
    assert (report[0]["listedCount"], report[0]["providedCount"]) == (2, 2)
    # The lower-priority copy of alpha is hidden, so that registry provides nothing and
    # says so instead of appearing to have been read for nothing.
    assert report[1]["listedCount"] == 1
    assert report[1]["providedCount"] == 0
    assert report[1]["status"] == "no-apps"
    assert "higher-priority" in report[1]["message"]


def test_report_names_an_unreadable_registry_and_an_empty_one(env):
    repos = env / "repos"
    empty = make_registry_repo(repos, "empty", [])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [
                {"repo": str(empty), "branch": "main", "label": "empty"},
                {"repo": str(repos / "missing.git"), "branch": "main", "label": "missing"},
            ],
        }
    )
    report = _report(installer.load_config())
    assert report[0]["status"] == "empty"
    assert report[0]["listedCount"] == 0
    assert report[1]["status"] == "failed"
    assert report[1]["message"]
    assert report[1]["providedCount"] == 0


def test_report_is_also_saved_with_the_app_list(env):
    repos = env / "repos"
    app = make_app_repo(repos, "alpha", "1.0.0")
    reg = make_registry_repo(repos, "team", [{"repo": str(app), "branch": "main"}])
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "registries": [{"repo": str(reg), "branch": "main", "label": "team"}],
        }
    )
    data = installer.refresh_cache()
    assert [r["label"] for r in data["registryStatuses"]] == ["team"]
    assert installer.read_cache()["registryStatuses"][0]["providedCount"] == 1


def test_requested_branch_records_the_choice_behind_a_fallback(env):
    repos = env / "repos"
    # Listed on the stable branch only: choosing next must fall back and say what it did.
    stable_only = make_app_repo(repos, "alpha", "1.0.0", branch="latest")
    both = make_app_repo(repos, "beta", "1.0.0", branch="latest")
    _add_branch(
        both,
        "next",
        {
            "app.json": json.dumps(
                {
                    "name": "beta",
                    "displayName": "Beta",
                    "version": "1.1.0",
                    "description": "beta app",
                    "ui": {"entry": "index.mjs", "pages": [{"route": "/beta", "label": "beta"}]},
                }
            )
        },
        repos,
    )
    reg = make_registry_repo(
        repos,
        "team",
        [{"repo": str(stable_only), "branch": "latest"}, {"repo": str(both), "branch": "latest"}],
        branch="latest",
    )
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "channel": "next",
            "registries": [{"repo": str(reg), "branch": "latest", "label": "team"}],
        }
    )
    entries = {e.name: e for e in installer.resolve_apps(installer.load_config(), [])}
    assert entries["alpha"].requested_branch == "next"
    assert entries["alpha"].branch == "latest"
    assert any("no next branch" in n for n in entries["alpha"].notes)
    # The app that has the branch asked for reports no difference at all.
    assert entries["beta"].requested_branch == "next"
    assert entries["beta"].branch == "next"


def test_requested_branch_survives_the_saved_list(env):
    repos = env / "repos"
    app = make_app_repo(repos, "alpha", "1.0.0", branch="latest")
    reg = make_registry_repo(
        repos, "team", [{"repo": str(app), "branch": "latest"}], branch="latest"
    )
    write_config(
        {
            "allow_local": True,
            "allowed_orgs": [],
            "channel": "next",
            "registries": [{"repo": str(reg), "branch": "latest", "label": "team"}],
        }
    )
    saved = installer.refresh_cache()["apps"][0]
    assert saved["requested_branch"] == "next"
    assert saved["branch"] == "latest"
    assert installer._entry_from_dict(saved).requested_branch == "next"
