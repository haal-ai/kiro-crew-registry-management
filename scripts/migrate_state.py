"""Copy private app state to an empty destination without changing the source."""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import tempfile
from pathlib import Path


def migrate(source: Path, destination: Path) -> int:
    source = Path(source).expanduser().resolve()
    destination = Path(destination).expanduser().resolve()
    if not source.is_dir():
        raise ValueError("Source data directory does not exist")
    if source == destination or source in destination.parents or destination in source.parents:
        raise ValueError("Source and destination must be separate data directories")
    if destination.exists():
        raise ValueError("Destination must not exist; keep existing data and review it first")
    files = []
    for item in source.rglob("*"):
        if item.is_symlink():
            raise ValueError("Source contains a symlink; review it before migration")
        if item.is_file():
            files.append(item.relative_to(source))
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix=".state-migration-", dir=destination.parent))
    try:
        for relative in files:
            original = source / relative
            target = temporary / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            for directory in [target.parent, *target.parent.parents]:
                if directory == temporary.parent:
                    break
                directory.chmod(0o700)
            shutil.copy2(original, target)
            target.chmod(0o600)
            if (
                hashlib.sha256(original.read_bytes()).digest()
                != hashlib.sha256(target.read_bytes()).digest()
            ):
                raise RuntimeError(
                    "State copy changed during migration; stop both app instances and retry"
                )
        # Recheck existence to refuse the common case of concurrent creation.
        # The caller must stop both apps and reserve the destination before use.
        if destination.exists():
            raise ValueError(
                "Destination appeared during migration; no existing state was replaced"
            )
        os.rename(temporary, destination)
        return len(files)
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--destination", type=Path, required=True)
    args = parser.parse_args()
    try:
        count = migrate(args.source, args.destination)
    except (ValueError, OSError, RuntimeError) as exc:
        parser.error(str(exc))
    print(f"Verified {count} state files. Original data was retained.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
