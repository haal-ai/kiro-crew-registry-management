"""Daily refresh of the saved app list (app cron: registry-management/daily-refresh).

Declared in app.json as a script cron at 00:00 UTC. It re-checks every registry
so the page opens fast with a list that is at most one day old. The Refresh
button on the page does the same thing on demand.
"""

from __future__ import annotations

try:  # package-relative when loaded as a module
    from . import installer
except ImportError:  # pragma: no cover - loaded by file path
    import sys
    from pathlib import Path

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import installer  # type: ignore[no-redef]


def run_daily_refresh(ctx=None) -> None:
    """Cron entry point. The engine's data dir defaults to this app's data/."""
    data = installer.refresh_cache()
    print(f"registry-management: refreshed {len(data['apps'])} app(s) at {data['checkedAt']}")
