"""State moves between app identities only through a verified non-destructive copy."""

import importlib.util
import json
import stat
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("migrate_state", ROOT / "scripts/migrate_state.py")
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)


def test_copy_preserves_config_and_original_and_restricts_access(tmp_path):
    source = tmp_path / "old" / "data"
    source.mkdir(parents=True)
    original = json.dumps(
        {"registries": [{"repo": "https://github.com/example-org/private"}], "channel": "next"}
    ).encode()
    (source / "config.json").write_bytes(original)
    (source / "logs").mkdir()
    (source / "logs" / "run.log").write_text("kept log")
    destination = tmp_path / "replacement" / "data"
    assert migration.migrate(source, destination) == 2
    assert (source / "config.json").read_bytes() == original
    assert (destination / "config.json").read_bytes() == original
    assert (destination / "logs" / "run.log").read_text() == "kept log"
    assert stat.S_IMODE((destination / "config.json").stat().st_mode) == 0o600
    assert stat.S_IMODE(destination.stat().st_mode) == 0o700


def test_existing_destination_is_not_replaced(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    destination = tmp_path / "destination"
    destination.mkdir()
    (destination / "important.json").write_text("keep")
    with pytest.raises(ValueError, match="must not exist"):
        migration.migrate(source, destination)
    assert (destination / "important.json").read_text() == "keep"


def test_nested_destination_is_rejected(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    with pytest.raises(ValueError, match="separate"):
        migration.migrate(source, source / "child")


def test_symlink_source_is_rejected(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    elsewhere = tmp_path / "private.txt"
    elsewhere.write_text("retain")
    (source / "link").symlink_to(elsewhere)
    with pytest.raises(ValueError, match="symlink"):
        migration.migrate(source, tmp_path / "destination")
    assert elsewhere.read_text() == "retain"
