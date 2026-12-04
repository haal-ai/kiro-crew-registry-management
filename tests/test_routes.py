"""HTTP contracts with a disposable data directory and a minimal host route type."""

from __future__ import annotations

import importlib.util
import sys
import types
from collections import namedtuple
from pathlib import Path
from types import SimpleNamespace

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer


@pytest.fixture
def routes(monkeypatch):
    host = types.ModuleType("kiro_crew.apps.route_registry")
    host.AppRoute = namedtuple("AppRoute", "method path handler")
    monkeypatch.setitem(sys.modules, "kiro_crew.apps.route_registry", host)
    spec = importlib.util.spec_from_file_location(
        "backend.routes", Path(__file__).parents[1] / "backend" / "routes.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
async def client(routes, tmp_path, monkeypatch):
    monkeypatch.setenv("KIROCREW_APP_SOURCES", str(tmp_path / "sources"))
    monkeypatch.setenv("KIROCREW_APPS_DIR", str(tmp_path / "apps"))
    ctx = SimpleNamespace(data_dir=tmp_path / "data")
    monkeypatch.setenv("KIROCREW_REGISTRY_MANAGEMENT_DATA", str(ctx.data_dir))
    monkeypatch.setenv("KIROCREW_REGISTRY_MANAGEMENT_CONFIG", str(ctx.data_dir / "config.json"))

    @web.middleware
    async def owner(request, handler):
        if request.headers.get("X-Fixture-User") == "owner":
            request["user"] = {"role": "fixture"}
        return await handler(request)

    app = web.Application(middlewares=[owner])
    for route in routes.register_routes(ctx):

        async def handle(request, handler=route.handler):
            return await handler(request, ctx)

        app.router.add_route(route.method, route.path, handle)
    async with TestClient(TestServer(app)) as test_client:
        yield test_client


OWNER = {"X-Fixture-User": "owner"}


async def test_routes_require_host_user(client):
    for path in ["/registries", "/apps", "/logs"]:
        response = await client.get(path)
        assert response.status == 401
        assert (await response.json())["error"] == "unauthorized"


async def test_fresh_apps_and_registry_are_empty(client):
    response = await client.get("/registries", headers=OWNER)
    body = await response.json()
    assert body["registries"] == []
    assert body["channel"] == "latest"
    response = await client.get("/apps", headers=OWNER)
    assert (await response.json())["apps"] == []


@pytest.mark.parametrize(
    "path", ["/registries", "/channel", "/dry-run", "/prepare", "/finish", "/install"]
)
@pytest.mark.parametrize("payload", ["[1]", "null", "invalid-json"])
async def test_mutations_reject_non_object_json(client, path, payload):
    response = await client.post(path, data=payload, headers=OWNER)
    assert response.status == 400
    assert "error" in await response.json()


async def test_rejected_registry_does_not_mutate_config(client):
    response = await client.post(
        "/registries", json={"op": "add", "repo": "unsupported://fixture"}, headers=OWNER
    )
    assert response.status == 400
    response = await client.get("/registries", headers=OWNER)
    assert (await response.json())["registries"] == []


async def test_registry_add_reorder_remove_and_cache_invalidation(client, routes):
    for name in ["a", "b"]:
        response = await client.post(
            "/registries",
            json={"op": "add", "repo": f"/fixture/{name}", "label": name},
            headers=OWNER,
        )
        assert response.status == 200
    routes.installer._write_cache({"apps": [{"name": "stale"}]})
    response = await client.post(
        "/registries", json={"op": "move", "index": 1, "delta": -1}, headers=OWNER
    )
    assert [r["label"] for r in (await response.json())["registries"]] == ["b", "a"]
    assert routes.installer.read_cache() is None
    response = await client.post("/registries", json={"op": "remove", "index": 0}, headers=OWNER)
    assert [r["label"] for r in (await response.json())["registries"]] == ["a"]


async def test_channel_error_and_saved_choice(client, routes, monkeypatch):
    monkeypatch.setattr(routes.installer, "refresh_cache", lambda: {"apps": []})
    response = await client.post("/channel", json={"channel": "unknown"}, headers=OWNER)
    assert response.status == 400
    response = await client.post("/channel", json={"channel": "next"}, headers=OWNER)
    assert (await response.json())["channel"] == "next"


async def test_prepare_and_finish_preserve_result_status(client, routes, monkeypatch):
    monkeypatch.setattr(
        routes.installer, "prepare", lambda name: {"ok": False, "message": "pin mismatch"}
    )
    response = await client.post("/prepare", json={"name": "alpha"}, headers=OWNER)
    assert response.status == 409
    assert (await response.json())["message"] == "pin mismatch"
    result = routes.installer.ActionResult(False, "alpha", "update", "setup failed", ["fixture"])
    monkeypatch.setattr(routes.installer, "finish", lambda *args: result)
    response = await client.post(
        "/finish", json={"name": "alpha", "sha": "a" * 40, "kirocrew": {"ok": True}}, headers=OWNER
    )
    assert response.status == 409
    assert (await response.json())["details"] == ["fixture"]


async def test_dry_run_and_logs(client, routes, monkeypatch):
    result = routes.installer.ActionResult(True, "alpha", "dry-run", "plan", ["data/ kept"])
    monkeypatch.setattr(routes.installer, "dry_run", lambda *args: result)
    response = await client.post("/dry-run", json={"name": "alpha"}, headers=OWNER)
    assert (await response.json())["action"] == "dry-run"
    routes.installer._logged(result)
    response = await client.get("/logs?limit=invalid", headers=OWNER)
    assert (await response.json())["logs"][0]["message"] == "plan"


@pytest.mark.parametrize(
    "payload",
    [
        {"op": "add", "repo": 4},
        {"op": "add", "repo": "/fixture/a", "branch": ""},
        {"op": "set", "registries": [None]},
        {"op": "set", "registries": [{"repo": "/fixture", "label": []}]},
    ],
)
async def test_registry_fields_are_validated(client, payload):
    response = await client.post("/registries", json=payload, headers=OWNER)
    assert response.status == 400


def test_cron_delegates_refresh(monkeypatch, capsys):
    from backend import refresh_cron

    monkeypatch.setattr(
        refresh_cron.installer, "refresh_cache", lambda: {"apps": [], "checkedAt": "fixture"}
    )
    refresh_cron.run_daily_refresh()
    assert "refreshed 0 app(s)" in capsys.readouterr().out


async def test_outcome_is_recorded_validated_and_returned_with_apps(client):
    for bad in [
        {},
        {"name": "alpha", "status": "done", "phase": "files"},
        {"name": "alpha", "status": "failed", "phase": "files", "details": "x"},
        # Arrays and objects are refused as input, not failed on as unhashable values.
        {"name": "alpha", "status": ["failed"], "phase": "files"},
        {"name": "alpha", "status": "failed", "phase": {"files": 1}},
        {"name": "alpha", "status": "failed", "phase": "files", "action": ["update"]},
        {"name": "alpha", "status": "failed", "phase": "files", "action": {}},
    ]:
        response = await client.post("/outcome", json=bad, headers=OWNER)
        assert response.status == 400
    outcome = {
        "name": "alpha",
        "status": "partial",
        "phase": "enable",
        "sha": "abc",
        "message": "enable failed",
        "details": ["HTTP 500"],
    }
    response = await client.post("/outcome", json=outcome, headers=OWNER)
    assert response.status == 200
    saved = (await response.json())["outcome"]
    assert saved["ok"] is False and saved["phase"] == "enable"
    body = await (await client.get("/apps", headers=OWNER)).json()
    assert body["outcomes"]["alpha"]["status"] == "partial"
    assert body["registryStatuses"] == []


async def test_interrupted_operation_is_reported_uncertain(client):
    running = {"name": "alpha", "status": "running", "phase": "files", "sha": "abc"}
    assert (await client.post("/outcome", json=running, headers=OWNER)).status == 200
    body = await (await client.get("/apps", headers=OWNER)).json()
    assert body["outcomes"]["alpha"]["status"] == "uncertain"
    assert "Reconcile" in body["outcomes"]["alpha"]["message"]


async def test_recovery_requires_matching_partial_and_verified_install(client, routes, monkeypatch):
    response = await client.post(
        "/recovery", json={"name": "alpha", "sha": "abc", "phase": "setup"}, headers=OWNER
    )
    assert response.status == 409
    failed = {"name": "alpha", "status": "failed", "phase": "files", "sha": "abc"}
    await client.post("/outcome", json=failed, headers=OWNER)
    response = await client.post(
        "/recovery", json={"name": "alpha", "sha": "abc", "phase": "files"}, headers=OWNER
    )
    assert response.status == 409
    partial = {"name": "alpha", "status": "partial", "phase": "setup", "sha": "abc"}
    await client.post("/outcome", json=partial, headers=OWNER)
    monkeypatch.setattr(routes.installer, "_find", lambda name, cfg: None)
    response = await client.post(
        "/recovery", json={"name": "alpha", "sha": "abc", "phase": "setup"}, headers=OWNER
    )
    assert response.status == 409
    assert "new plan" in (await response.json())["error"]


async def test_registry_statuses_are_reported_per_registry(client, routes, monkeypatch):
    def refresh(cfg=None):
        return {
            "apps": [],
            "notes": [],
            "checkedAt": "t",
            "registryStatuses": [{"repo": "r", "status": "failed", "message": "denied"}],
        }

    monkeypatch.setattr(routes.installer, "refresh_cache", refresh)
    body = await (await client.post("/refresh", headers=OWNER)).json()
    assert body["registryStatuses"][0]["status"] == "failed"


async def test_recovery_accepts_a_verified_partial_run(client, routes, monkeypatch):
    partial = {"name": "alpha", "status": "partial", "phase": "setup", "sha": "a" * 40}
    assert (await client.post("/outcome", json=partial, headers=OWNER)).status == 200
    entry = SimpleNamespace(repo="example/alpha", branch="latest")
    monkeypatch.setattr(routes.installer, "_find", lambda name, cfg: entry)
    monkeypatch.setattr(
        routes.installer, "read_stamps", lambda: {"alpha": {"sha": "a" * 40, "files": {}}}
    )
    monkeypatch.setattr(routes.installer, "_head_sha", lambda path: "a" * 40)
    monkeypatch.setattr(routes.installer, "_diff_against_stamp", lambda inst, files: [])
    monkeypatch.setattr(routes.Path, "exists", lambda self: True)
    response = await client.post(
        "/recovery", json={"name": "alpha", "sha": "a" * 40, "phase": "setup"}, headers=OWNER
    )
    assert response.status == 200
    assert (await response.json())["ok"] is True


async def test_recovery_refuses_when_installed_files_changed(client, routes, monkeypatch):
    partial = {"name": "alpha", "status": "partial", "phase": "enable", "sha": "a" * 40}
    await client.post("/outcome", json=partial, headers=OWNER)
    entry = SimpleNamespace(repo="example/alpha", branch="latest")
    monkeypatch.setattr(routes.installer, "_find", lambda name, cfg: entry)
    monkeypatch.setattr(
        routes.installer, "read_stamps", lambda: {"alpha": {"sha": "a" * 40, "files": {}}}
    )
    monkeypatch.setattr(routes.installer, "_head_sha", lambda path: "a" * 40)
    monkeypatch.setattr(routes.Path, "exists", lambda self: True)
    # One edited file is enough: the recorded run no longer describes what is installed.
    monkeypatch.setattr(
        routes.installer, "_diff_against_stamp", lambda inst, files: ["ui/index.mjs"]
    )
    response = await client.post(
        "/recovery", json={"name": "alpha", "sha": "a" * 40, "phase": "enable"}, headers=OWNER
    )
    assert response.status == 409
    assert "new plan" in (await response.json())["error"]
    # The recorded run is untouched, so the page can still report it.
    body = await (await client.get("/apps", headers=OWNER)).json()
    assert body["outcomes"]["alpha"]["status"] == "partial"


async def test_recovery_refuses_a_source_that_moved(client, routes, monkeypatch):
    partial = {"name": "alpha", "status": "partial", "phase": "setup", "sha": "a" * 40}
    await client.post("/outcome", json=partial, headers=OWNER)
    entry = SimpleNamespace(repo="example/alpha", branch="latest")
    monkeypatch.setattr(routes.installer, "_find", lambda name, cfg: entry)
    monkeypatch.setattr(
        routes.installer, "read_stamps", lambda: {"alpha": {"sha": "a" * 40, "files": {}}}
    )
    monkeypatch.setattr(routes.installer, "_head_sha", lambda path: "b" * 40)
    monkeypatch.setattr(routes.Path, "exists", lambda self: True)
    monkeypatch.setattr(routes.installer, "_diff_against_stamp", lambda inst, files: [])
    response = await client.post(
        "/recovery", json={"name": "alpha", "sha": "a" * 40, "phase": "setup"}, headers=OWNER
    )
    assert response.status == 409


async def test_outcome_rejects_an_unknown_action_and_bounds_the_journal(client):
    bad = {"name": "alpha", "status": "failed", "phase": "files", "action": "delete"}
    assert (await client.post("/outcome", json=bad, headers=OWNER)).status == 400
    long_name = {"name": "x" * 500, "status": "failed", "phase": "files"}
    assert (await client.post("/outcome", json=long_name, headers=OWNER)).status == 400


def test_journal_cap_evicts_the_least_recently_written(tmp_path):
    from backend import outcomes

    def write(name, status="failed"):
        return outcomes.record(tmp_path, {"name": name, "status": status, "phase": "files"})

    for i in range(outcomes.MAX_RECORDS):
        write(f"app{i}")
    write("app0", "partial")
    write("extra")
    data = outcomes.read(tmp_path)
    assert len(data) == outcomes.MAX_RECORDS
    assert data["app0"]["status"] == "partial"
    assert "app1" not in data
    assert list(data)[-1] == "extra"


def test_journal_numbers_each_write_above_every_kept_record(tmp_path):
    import json

    from backend import outcomes

    first = outcomes.record(tmp_path, {"name": "alpha", "status": "running", "phase": "files"})
    second = outcomes.record(tmp_path, {"name": "beta", "status": "failed", "phase": "files"})
    assert [first["seq"], second["seq"]] == [1, 2]
    # An interrupted run is shown as uncertain under the number it was saved with.
    assert outcomes.visible(tmp_path)["alpha"]["status"] == "uncertain"
    assert outcomes.visible(tmp_path)["alpha"]["seq"] == 1
    third = outcomes.record(tmp_path, {"name": "alpha", "status": "success", "phase": "complete"})
    assert third["seq"] == 3
    # A number that is not an integer is not counted, so it cannot push the order around.
    path = tmp_path / "outcomes.json"
    data = json.loads(path.read_text())
    data["beta"]["seq"] = "99"
    path.write_text(json.dumps(data))
    assert (
        outcomes.record(tmp_path, {"name": "gamma", "status": "failed", "phase": "files"})["seq"]
        == 4
    )
