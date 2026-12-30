#!/usr/bin/env python3
"""Verify a private Code Replay backup and optionally restore to a fresh project history."""
from __future__ import annotations

import argparse
import contextlib
import datetime
import hashlib
import os
from pathlib import Path
import re
import stat
import shutil
import sys
import tempfile
import zipfile
import zlib


def recording_path(name: str) -> Path:
    parts = name.split("/")
    devices = re.compile(r"(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])", re.IGNORECASE)
    if (len(parts) < 3 or parts[0] != "recordings" or parts[1] not in ("sessions", "files", "segments")
            or not name.endswith(".recording.jsonl.gz")
            or any(not part.strip() or part.lower() == ".git" or part.rstrip(" .") != part
                   or devices.fullmatch(part.split(".")[0].rstrip())
                   or any(ord(char) < 32 or char in '<>:"\\|?*' for char in part) for part in parts)):
        raise ValueError("Unexpected or unsafe recording path")
    path = Path(*parts[1:])
    if path.is_absolute():
        raise ValueError("Unsupported recording path")
    return path


def verify_or_restore(source: Path, restore_to: Path | None = None) -> int:
    """Never execute the player or extract arbitrary ZIP entries. Preserve the compressed bytes."""
    with zipfile.ZipFile(source) as archive, contextlib.ExitStack() as stack:
        names = archive.namelist()
        if len(set(names)) != len(names) or "SHA256SUMS" not in names:
            raise ValueError("Repeated file or missing manifest")
        manifest = archive.getinfo("SHA256SUMS")
        if manifest.file_size > 16 * 1024 * 1024:
            raise ValueError("Manifest is too large")
        hashes = {}
        for row in archive.read(manifest).decode("utf-8").split("\n"):
            if not row:
                continue
            match = re.fullmatch(r"([0-9a-f]{64})  (.+)", row)
            if not match or match[2] in hashes:
                raise ValueError("Invalid checksum entry")
            hashes[match[2]] = match[1]
        extras = {"recordings/.gitignore", "README.txt", "player.html"}
        if set(hashes) != set(names) - {"SHA256SUMS"} or not extras.issubset(hashes):
            raise ValueError("Manifest and ZIP contents differ")
        logs = {name: recording_path(name) for name in hashes if name not in extras}
        if not logs:
            raise ValueError("Backup contains no recordings")
        for entry in archive.infolist():
            if entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16) or entry.orig_filename != entry.filename:
                raise ValueError("Only ordinary files can be restored")
            if entry.file_size > 1024 * 1024 and entry.compress_size < entry.file_size // 100:
                raise ValueError("Unexpected compression ratio for a Code Replay backup")
        staging = None
        if restore_to is not None:
            project = restore_to.resolve(strict=True)
            if not project.is_dir():
                raise NotADirectoryError("Select an existing project directory")
            if sum(entry.file_size for entry in archive.infolist()) > shutil.disk_usage(project).free:
                raise ValueError("Not enough free space for this backup")
            target = project / ".code-recordings"
            if os.path.lexists(target):
                raise FileExistsError("Project history already exists. Restore into an empty project instead.")
            private = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix=".replay-restore-", dir=project)))
            (private / ".gitignore").write_bytes(b"*\n")
            staging = private / "recordings"
            staging.mkdir(mode=0o700)
            (staging / ".gitignore").write_bytes(b"*\n")
        for name, expected in hashes.items():
            dest = None
            if staging and name in logs:
                dest = staging / logs[name]
                dest.parent.mkdir(parents=True, exist_ok=True)
            digest = hashlib.sha256()
            with archive.open(name) as entry, dest.open("xb") if dest else contextlib.nullcontext() as out:
                while data := entry.read(256 * 1024):
                    digest.update(data)
                    if out:
                        out.write(data)
                if out:
                    out.flush()
                    os.fsync(out.fileno())
            if dest:
                modified = datetime.datetime(*archive.getinfo(name).date_time).timestamp()
                os.utime(dest, (modified, modified))
            if digest.hexdigest() != expected:
                raise ValueError("Checksum mismatch. No files restored.")
        if staging:
            if os.path.lexists(target):
                raise FileExistsError("Project history appeared during restore. No files replaced.")
            staging.rename(target)
        return len(logs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip", type=Path)
    parser.add_argument("--restore-to", type=Path, help="Closed project without a .code-recordings folder")
    args = parser.parse_args()
    try:
        count = verify_or_restore(args.zip, args.restore_to)
    except (OSError, ValueError, zipfile.BadZipFile, zlib.error, RuntimeError, EOFError) as error:
        print(f"Backup check failed. {error}", file=sys.stderr)
        return 1
    print(f"Verified {count} recording files." + (" Restored project history." if args.restore_to else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
