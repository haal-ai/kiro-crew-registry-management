"""Verify the supplied evidence without changing product or repository state."""

import binascii
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import zlib


if not __debug__:
    raise SystemExit("evidence-integrity: FAIL (optimized Python disables validation)")


ROOT = Path(__file__).resolve().parents[3]
EVIDENCE = Path(__file__).resolve().parent
BASE = "bfb9c665bd8f67576b2ac7ab708773aebf8c53dc"
PRODUCT_TREE = "6305010a9eee85f1b590147d057d273f457d447f"
PRODUCT_HASH = "78fed7bed2fa7702696bdad513efbab9bd7059add25b1f2c57a4cdfd6b64b904"
PATCH_ID = "842750ae71fe200c1735c3ad4169259b24bc7130"
EXPECTED = {
    "before.png": (78243, "a055f92625b80a636135301845010e88be2b8f9cc31a63cc369bbf1ad26d08bd"),
    "after-reviewed-stage8.png": (84586, "0e2c585fee96a499ec9373d25cdfbf59fbbc14a9e1e83f8f8e954e316eb654c7"),
}


def git(*args):
    return subprocess.run(
        ["git", *args], cwd=ROOT, check=True, capture_output=True
    ).stdout


def verify_png(data):
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "Invalid PNG signature"
    offset = 8
    types = []
    compressed = bytearray()
    while offset < len(data):
        assert offset + 12 <= len(data), "Truncated PNG chunk"
        length = struct.unpack(">I", data[offset : offset + 4])[0]
        kind = data[offset + 4 : offset + 8]
        end = offset + 12 + length
        assert end <= len(data), "Truncated PNG payload"
        payload = data[offset + 8 : offset + 8 + length]
        crc = struct.unpack(">I", data[offset + 8 + length : end])[0]
        assert binascii.crc32(kind + payload) & 0xFFFFFFFF == crc, "Bad PNG CRC"
        types.append(kind.decode("ascii"))
        if kind == b"IHDR":
            assert struct.unpack(">II", payload[:8]) == (1600, 1000)
        if kind == b"IDAT":
            compressed.extend(payload)
        offset = end
    assert types[0] == "IHDR" and types[-1] == "IEND"
    assert set(types) <= {"IHDR", "IDAT", "IEND"}, "Unexpected PNG metadata"
    assert zlib.decompress(compressed), "Empty PNG pixels"
    return types


def main():
    manifest = json.loads((EVIDENCE / "manifest.json").read_text())
    assert manifest["host_revision"] == "0b7f0b9af11b11ee2a897404f23bb8a2ca388d4a"
    assert manifest["before_revision"] == BASE
    assert manifest["after_product_tree"] == PRODUCT_TREE
    assert manifest["published_head_acceptance"] == "pending"
    assert {entry["path"] for entry in manifest["files"]} == set(EXPECTED)
    for entry in manifest["files"]:
        name = entry["path"]
        data = (EVIDENCE / name).read_bytes()
        size, digest = EXPECTED[name]
        assert len(data) == size == entry["bytes"]
        assert hashlib.sha256(data).hexdigest() == digest == entry["sha256"]
        assert not entry["source_relative"].startswith(("/", ".."))
        verify_png(data)
    diff = git("diff", "--binary", "--abbrev=7", BASE, "--", ".", ":!.review")
    assert len(diff) == 384297
    assert hashlib.sha256(diff).hexdigest() == PRODUCT_HASH
    patch = git("diff", BASE, "--", ".", ":!.review")
    pid = subprocess.run(
        ["git", "patch-id", "--stable"], input=patch, check=True, capture_output=True
    ).stdout.decode().split()[0]
    assert pid == PATCH_ID
    assert not git("diff", "--name-only", BASE, "--", ".bench", ".github/workflows/bench-harness.yml")
    record = json.loads((ROOT / ".review" / (PATCH_ID + ".json")).read_text())
    original = record["output"].encode()
    assert hashlib.sha256(original).hexdigest() == "789622b88b2573a6b3cc6e8f10dc2d1f29ec294ceea19a3af1b1c3963ab4c061"
    assert record["reviewed_tree"] == PRODUCT_TREE and record["patch_id"] == PATCH_ID
    print("evidence-integrity: PASS (2 exact PNGs, source revisions, original review output, product hash/patch-id, trusted paths)")


if __name__ == "__main__":
    main()
