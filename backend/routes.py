"""Registry Management app backend — HTTP surface over backend/installer.py.

External-app contract (same as canvas):
  * register_routes(ctx) -> list[AppRoute], paths RELATIVE to
    /api/apps/registry-management
  * handlers take (request, ctx); auth via request.get("user")

Every handler points the engine at THIS app's data dir (ctx.data_dir) via the
KIROCREW_REGISTRY_MANAGEMENT_DATA env var, so config.json and logs/ live under the app's
own data/ directory. The engine does the real work; routes are thin.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

from aiohttp import web
from kiro_crew.apps.route_registry import AppRoute

try:  # package-relative when loaded as a module
    from . import installer, outcomes
except ImportError:  # pragma: no cover - direct-path load / CLI
    import installer  # type: ignore[no-redef]
    import outcomes  # type: ignore[no-redef]


def _bind_data_dir(ctx) -> None:
    """Make the engine read/write config + logs under the app's own data dir."""
    data = str(Path(ctx.data_dir))
    os.environ["KIROCREW_REGISTRY_MANAGEMENT_DATA"] = data
    os.environ["KIROCREW_REGISTRY_MANAGEMENT_CONFIG"] = str(Path(data) / "config.json")


def _unauthorized(request) -> web.Response | None:
    if request.get("user") is None:
        return web.json_response({"error": "unauthorized"}, status=401)
    return None


async def _json_body(request) -> dict:
    try:
        body = await request.json()
    except (ValueError, UnicodeError):
        raise web.HTTPBadRequest(
            text=json.dumps({"error": "invalid json"}), content_type="application/json"
        ) from None
    if not isinstance(body, dict):
        raise web.HTTPBadRequest(
            text=json.dumps({"error": "JSON body must be an object"}),
            content_type="application/json",
        )
    return body


def _text(body: dict, key: str, default: str = "") -> str:
    value = body.get(key, default)
    if not isinstance(value, str):
        raise web.HTTPBadRequest(
            text=json.dumps({"error": f"{key} must be text"}),
            content_type="application/json",
        )
    return value.strip()


# --------------------------------------------------------------------------- #
# handlers
# --------------------------------------------------------------------------- #


async def get_registries(request, ctx):
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    cfg = installer.load_config()
    return web.json_response(
        {
            "registries": cfg.get("registries", []),
            "allowed_orgs": cfg.get("allowed_orgs", []),
            "allow_local": cfg.get("allow_local", True),
            "channel": cfg.get("channel", "latest"),
        }
    )


async def post_registries(request, ctx):
    """Add / remove / reorder registries.

    Body: {"op": "add", "repo": ..., "branch": ..., "label": ...}
          {"op": "remove", "index": N}
          {"op": "move", "index": N, "delta": -1|+1}
          {"op": "set", "registries": [...]}  (replace the whole ordered list)
    """
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    op = body.get("op")
    try:
        if op == "add":
            repo = _text(body, "repo")
            if not repo:
                return web.json_response({"error": "repo required"}, status=400)
            branch = _text(body, "branch", "main")
            if not branch:
                return web.json_response({"error": "branch required"}, status=400)
            installer.add_registry(repo, branch, _text(body, "label"))
        elif op == "remove":
            installer.remove_registry(int(body.get("index", -1)))
        elif op == "move":
            installer.move_registry(int(body.get("index", -1)), int(body.get("delta", 0)))
        elif op == "set":
            cfg = installer.load_config()
            regs = body.get("registries", [])
            if not isinstance(regs, list):
                return web.json_response({"error": "registries must be a list"}, status=400)
            for reg in regs:
                if not isinstance(reg, dict) or not _text(reg, "repo"):
                    return web.json_response({"error": "each registry needs a repo"}, status=400)
                if not _text(reg, "branch", "main"):
                    return web.json_response({"error": "branch required"}, status=400)
                _text(reg, "label")
            cfg["registries"] = regs
            installer.save_config(cfg)
        else:
            return web.json_response({"error": f"unknown op {op!r}"}, status=400)
    except (ValueError, TypeError) as e:
        return web.json_response({"error": str(e)}, status=400)
    # The registry list changed, so the saved app list is out of date.
    installer.clear_cache()
    cfg = installer.load_config()
    return web.json_response({"registries": cfg.get("registries", [])})


def _apps_payload(data: dict) -> dict:
    def _registry_label(d: dict) -> str:
        label = d.get("registry_label") or d.get("registry_repo", "")
        # Show when the registry INDEX itself was read from next (an app newly
        # listed only on the registry's next branch).
        if d.get("registry_branch") == "next":
            label = f"{label} (next)" if label else "(next)"
        return label

    apps = [
        {
            "name": d.get("name", ""),
            "description": d.get("description", ""),
            "registry": _registry_label(d),
            "registryBranch": d.get("registry_branch", ""),
            "branch": d.get("branch", ""),
            "requestedBranch": d.get("requested_branch", d.get("branch", "")),
            "pinned": d.get("pinned") or "unpinned",
            "installedVersion": d.get("installed_version", ""),
            "state": d.get("state", ""),
            "notes": d.get("notes", []),
            "repo": d.get("repo", ""),
            "channelSource": d.get("channel_source", ""),
        }
        for d in data.get("apps", [])
    ]
    return {
        "apps": apps,
        "notes": data.get("notes", []),
        "checkedAt": data.get("checkedAt", ""),
        "registryStatuses": data.get("registryStatuses", []),
        "outcomes": outcomes.visible(installer.data_dir()),
    }


async def post_outcome(request, ctx):
    if (r := _unauthorized(request)) is not None:
        return r
    body = await _json_body(request)
    try:
        saved = await asyncio.to_thread(outcomes.record, Path(ctx.data_dir), body)
    except ValueError as error:
        return web.json_response({"error": str(error)}, status=400)
    except OSError:
        return web.json_response(
            {"error": "Outcome could not be saved. Keep the details before reloading."}, status=503
        )
    return web.json_response({"ok": True, "outcome": saved})


async def post_recovery(request, ctx):
    """Verify a known partial operation before retrying setup or enable only."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    name, sha, phase = (_text(body, key) for key in ["name", "sha", "phase"])
    previous = outcomes.read(Path(ctx.data_dir)).get(name, {})
    if (
        previous.get("status") != "partial"
        or previous.get("phase") != phase
        or phase not in {"setup", "enable"}
        or previous.get("sha") != sha
    ):
        return web.json_response(
            {"error": "No matching partial operation. Refresh and inspect the details."}, status=409
        )

    def check():
        entry = installer._find(name, installer.load_config())
        stamp = installer.read_stamps().get(name, {})
        if not entry or stamp.get("sha") != sha:
            return False
        checkout = installer.app_sources_dir() / installer._app_slug(entry.repo, entry.branch)
        installed = installer.installed_apps_dir() / name
        return (
            installer._head_sha(checkout) == sha
            and installed.exists()
            and not installer._diff_against_stamp(installed, stamp.get("files", {}))
        )

    if not await asyncio.to_thread(check):
        return web.json_response(
            {
                "error": "Installed files or source changed. Review a new plan; do not repeat recovery."
            },
            status=409,
        )
    return web.json_response({"ok": True})


async def get_apps(request, ctx):
    """The SAVED app list. A full registry check runs only when none is saved yet."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    # git work blocks; keep it off the gateway's event loop
    data = await asyncio.to_thread(installer.cached_or_refresh)
    return web.json_response(_apps_payload(data))


async def post_refresh(request, ctx):
    """Re-check every registry now (git fetch) and save the new list."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    data = await asyncio.to_thread(installer.refresh_cache)
    return web.json_response(_apps_payload(data))


async def post_channel(request, ctx):
    """Choose latest or next, then re-check so the list shows the new branches.

    Body: {"channel": "latest"|"next"}                       — the general choice for all apps
          {"repo": "<app repo>", "channel": "latest"|"next"|"default"} — one app's own choice
    """
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    channel = _text(body, "channel")
    repo = _text(body, "repo")
    try:
        if repo:
            installer.set_app_channel(repo, channel)
        else:
            installer.set_channel(channel)
    except ValueError as e:
        return web.json_response({"error": str(e)}, status=400)
    data = await asyncio.to_thread(installer.refresh_cache)
    payload = _apps_payload(data)
    payload["channel"] = installer.load_config().get("channel", "latest")
    return web.json_response(payload)


async def post_dry_run(request, ctx):
    """Body: {"name": "<app>"}  — or {"all": true} for dry-run all."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    cfg = installer.load_config()
    if body.get("all"):

        def _all():
            data = installer.cached_or_refresh(cfg)
            return [
                _result_dict(installer.dry_run(d["name"], cfg))
                for d in data.get("apps", [])
                if d.get("state") != "Up to date"
            ], data.get("notes", [])

        results, notes = await asyncio.to_thread(_all)
        return web.json_response({"results": results, "notes": notes})
    name = _text(body, "name")
    if not name:
        return web.json_response({"error": "name required"}, status=400)
    res = await asyncio.to_thread(installer.dry_run, name, cfg)
    return web.json_response(_result_dict(res))


async def post_install(request, ctx):
    """Body: {"name": "<app>", "force": false}."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    name = _text(body, "name")
    if not name:
        return web.json_response({"error": "name required"}, status=400)
    cfg = installer.load_config()
    res = await asyncio.to_thread(
        lambda: installer.install(name, cfg, force=bool(body.get("force")))
    )
    return web.json_response(_result_dict(res), status=200 if res.ok else 409)


async def post_prepare(request, ctx):
    """Update step 1. Body: {"name"}. Returns the registry checkout to install from."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    name = _text(body, "name")
    if not name:
        return web.json_response({"error": "name required"}, status=400)
    res = await asyncio.to_thread(installer.prepare, name)
    return web.json_response(res, status=200 if res.get("ok") else 409)


async def post_finish(request, ctx):
    """Update step 3. Body: {"name", "sha", "kirocrew": <KiroCrew install/update reply>}."""
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    body = await _json_body(request)
    name = _text(body, "name")
    sha = _text(body, "sha")
    if not name or not sha:
        return web.json_response({"error": "name and sha required"}, status=400)
    kc = body.get("kirocrew") if isinstance(body.get("kirocrew"), dict) else None
    res = await asyncio.to_thread(installer.finish, name, sha, kc)
    return web.json_response(_result_dict(res), status=200 if res.ok else 409)


async def get_logs(request, ctx):
    if (r := _unauthorized(request)) is not None:
        return r
    _bind_data_dir(ctx)
    try:
        limit = int(request.query.get("limit", "20"))
    except ValueError:
        limit = 20
    return web.json_response({"logs": installer.recent_logs(limit)})


def _result_dict(res) -> dict:
    return {
        "ok": res.ok,
        "name": res.name,
        "action": res.action,
        "message": res.message,
        "details": res.details,
        "sha": res.sha,
        "version": res.version,
        "repo": res.repo,
    }


# --------------------------------------------------------------------------- #
# registration
# --------------------------------------------------------------------------- #


def register_routes(ctx) -> list[AppRoute]:
    return [
        AppRoute("GET", "/registries", get_registries),
        AppRoute("POST", "/registries", post_registries),
        AppRoute("GET", "/apps", get_apps),
        AppRoute("POST", "/refresh", post_refresh),
        AppRoute("POST", "/channel", post_channel),
        AppRoute("POST", "/dry-run", post_dry_run),
        AppRoute("POST", "/install", post_install),
        AppRoute("POST", "/prepare", post_prepare),
        AppRoute("POST", "/finish", post_finish),
        AppRoute("GET", "/logs", get_logs),
        AppRoute("POST", "/outcome", post_outcome),
        AppRoute("POST", "/recovery", post_recovery),
    ]
