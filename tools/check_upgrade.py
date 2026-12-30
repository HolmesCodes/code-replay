#!/usr/bin/env python3
"""Exercise the same historical data across the JVM writer, ZIP restore and player."""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import zipfile

from backup import verify_or_restore
from recording import read, validate

ROOT = Path(__file__).resolve().parents[1]
FROZEN = {
    "2.1.0": "af763c1fdece9780104273e54e5f394c0967bdc26d6b04b1172bdbb767e202ef",
    "2.2.0": "37428fa2bfff9f657b067206760ab37e15048a6d8cab53e92e6fc72c2974500c",
}


def check(condition, message):
    if not condition:
        raise ValueError(message)


def verify_upgrade():
    version = json.loads((ROOT / "package.json").read_text())["version"]
    sample = ROOT / "build/compatibility/upgrade.zip"
    fixtures = ROOT / "src/test/resources/compatibility"
    check(sample.is_file(), "Run ./gradlew compatibilitySample before packaging.")
    with tempfile.TemporaryDirectory(prefix="replay-upgrade-") as temp:
        dest = Path(temp)
        check(verify_or_restore(sample, dest) == 4, "Expected three sessions and a single file history")
        with zipfile.ZipFile(sample) as zip_file:
            player = zip_file.read("player.html")
            check(player == (ROOT / "player.html").read_bytes(), "Stale offline player in backup")
            (dest / "player.html").write_bytes(player)
        sessions = sorted((dest / ".code-recordings/sessions").glob("*.gz"))
        mirror = dest / ".code-recordings/files/src/demo.cpp.recording.jsonl.gz"
        check(len(sessions) == 3, "Missing session")
        for log, (release, sha) in zip(sessions, FROZEN.items()):
            old = base64.b64decode((fixtures / f"recorder-{release}.gz.b64").read_bytes())
            check(hashlib.sha256(old).hexdigest() == sha, "Historical fixture changed")
            check(log.read_bytes() == old, "Historical session changed during upgrade")
        check(mirror.read_bytes() == b"".join(log.read_bytes() for log in sessions), "Mirror diverged from sessions")
        for path, release in zip(sessions, [*FROZEN, version]):
            rows = [event for _, event in read(path)]
            check([e["seq"] for e in rows] == list(range(1, 9)), "Lost or repeated event")
            check([e["type"] for e in rows] == ["sessionMeta", "edit", "fileSwitch", "keystroke",
                  "edit", "caret", "keystroke", "sessionEnd"], "Incompatible event order")
            check(all(e["recorderVersion"] == release and e["schemaVersion"] == 2 for e in rows),
                  "Unexpected writer or schema version")
            check(len({e["sessionId"] for e in rows}) == 1, "Session ID changed")
            prev = 0
            for event in rows:
                check(abs((event["monoNs"] - prev) / 1e6 - event["dtMs"]) < 1e-8, "Time precision changed")
                prev = event["monoNs"]
        (dest / "src").mkdir()
        (dest / "src/demo.cpp").write_text("// код 🙂\nint n = 3;\n", encoding="utf-8")
        dataset = dest / "data"
        stats = validate(sessions, dest, dataset)
        check(stats["sessions"] == stats["changes"] == 3 and stats["recoveries"] == 0, "Replay failed")
        check(validate([mirror], dest) == stats, "Replayed versions differ")
        check(validate([mirror, *reversed(sessions)], dest) == stats, "Overlapping logs changed the data")
        examples = [json.loads(row) for row in (dataset / "training_examples.jsonl").read_text(encoding="utf-8").splitlines()]
        check([e["newFragment"] for e in examples] == list("123"), "Training text changed")
        check([e["recentKeystrokes"][0]["monoNs"] for e in examples] == [127234500, 127234500, 120345678],
              "Key timing changed")
        subprocess.run(["node", "player/test/upgrade.mjs", str(dest)], cwd=ROOT, check=True)
    print(f"Upgrade 2.1.0 → 2.2.0 → {version} passed. Archive, text, timing and player verified.")


if __name__ == "__main__":
    verify_upgrade()
