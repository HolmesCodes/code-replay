import contextlib
import io
from pathlib import Path
import tempfile
import unittest

from package_release import check_sources, install_release


class ReleaseTest(unittest.TestCase):
    def test_only_public_sources(self):
        check_sources([".github/workflows/ci.yml", "src/test/resources/compatibility/recorder-2.2.0.gz.b64",
                       "docs/trim.png", "player.html"])
        for path in ["project/.code-recordings/.gitignore", ".env.local", "src/PRIVATE.P12",
                     "docs/tmp.replay.html", "demo.recording.jsonl.gz.bak", "USER.JSONL",
                     "dist/demo.mp4", ".local-releases/secret", "tools/debug.log",
                     "backup.zip", "code-replay-player-temp.html", "../hidden", "tmp\\history"]:
            with self.subTest(path=path), self.assertRaises(SystemExit):
                check_sources([path])

    def test_unavailable_stage_restores_previous_output(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            out = root / "dist"
            out.mkdir()
            (out / "old.zip").write_bytes(b"existing build")
            with self.assertRaises(OSError):
                install_release(root / "missing", out)
            self.assertEqual((out / "old.zip").read_bytes(), b"existing build")

    def test_release_switch_retains_old_build_separately(self):
        with tempfile.TemporaryDirectory() as temp, contextlib.redirect_stdout(io.StringIO()):
            root = Path(temp)
            stage = root / "stage"
            stage.mkdir()
            (stage / "sample").write_text("one")
            install_release(stage, root / "dist")
            stage.mkdir()
            (stage / "sample").write_text("two")
            install_release(stage, root / "dist")
            self.assertEqual((root / "dist/sample").read_text(), "two")
            previous, = (root / ".local-releases").glob("*/dist/sample")
            self.assertEqual(previous.read_text(), "one")
