"""Private browser-operation journal, separate from file-currency stamps."""

from __future__ import annotations

import json
import threading
from pathlib import Path

_LOCK = threading.Lock()
STATUSES = {"running", "success", "partial", "failed", "uncertain"}
PHASES = {"prepare", "files", "setup", "enable", "complete"}
ACTIONS = {"install", "update"}
#: The journal is written from the page, so it is bounded: one record per app, and the
#: least recently written records are dropped rather than letting the file grow.
MAX_RECORDS = 200


def read(data_dir: Path) -> dict:
    try:
        data = json.loads((data_dir / "outcomes.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def record(data_dir: Path, value: dict) -> dict:
    name = value.get("name")
    if not isinstance(name, str) or not name or len(name) > 200:
        raise ValueError("outcome name required")
    # Text first: an array or object is not hashable, so a set lookup would raise.
    for key in ["status", "phase", "message", "sha", "action"]:
        if not isinstance(value.get(key, ""), str):
            raise ValueError(f"{key} must be text")
    if value.get("status") not in STATUSES or value.get("phase") not in PHASES:
        raise ValueError("invalid outcome status or phase")
    if value.get("action", "update") not in ACTIONS:
        raise ValueError("invalid outcome action")
    details = value.get("details", [])
    if not isinstance(details, list) or any(not isinstance(line, str) for line in details):
        raise ValueError("details must be a list of text")
    saved = {
        "name": name,
        "status": value["status"],
        "phase": value["phase"],
        "message": value.get("message", "")[:2000],
        "sha": value.get("sha", ""),
        "action": value.get("action", "update"),
        "details": [line[:1000] for line in details[:100]],
        "ok": value["status"] == "success",
    }
    with _LOCK:
        data = read(data_dir)
        # Numbered above every record still kept, so the page can tell a list read before
        # this write from one read after it.
        saved["seq"] = 1 + max(
            (v["seq"] for v in data.values() if isinstance(v, dict) and type(v.get("seq")) is int),
            default=0,
        )
        # Re-inserted at the end, so a record just written is the newest and is never
        # the one evicted.
        data.pop(name, None)
        data[name] = saved
        if len(data) > MAX_RECORDS:
            for old in list(data)[: len(data) - MAX_RECORDS]:
                del data[old]
        data_dir.mkdir(parents=True, exist_ok=True)
        path = data_dir / "outcomes.json"
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(data, indent=2), encoding="utf-8")
        temporary.replace(path)
    return saved


def visible(data_dir: Path) -> dict:
    data = read(data_dir)
    for name, value in list(data.items()):
        if not isinstance(value, dict):
            del data[name]
        elif value.get("status") == "running":
            data[name] = {
                **value,
                "status": "uncertain",
                "ok": False,
                "message": "A previous operation has no final receipt. Reconcile before retrying; it may still be running.",
            }
    return data
