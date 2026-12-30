import base64
import hashlib
from pathlib import Path
import tempfile
import unittest
import zipfile

from backup import verify_or_restore
from recording import validate


class BackupTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.archive = self.root / "backup.zip"
        fixtures = Path(__file__).resolve().parents[1] / "src/test/resources/compatibility"
        self.logs = {
            "recordings/sessions/session-{}.recording.jsonl.gz".format(i):
                base64.b64decode((fixtures / f"recorder-{version}.gz.b64").read_bytes())
            for i, version in enumerate(("2.1.0", "2.2.0"))
        }
        self.history = self.root / ".code-recordings"
        self.files = {
            **self.logs, "recordings/.gitignore": b"*\n", "player.html": b"untrusted user content",
            "README.txt": b"test", "recordings/files/src/demo.cpp.recording.jsonl.gz": b"".join(self.logs.values())
        }

    def write(self, tamper=False):
        manifest = "".join(f"{hashlib.sha256(data).hexdigest()}  {name}\n" for name, data in self.files.items())
        if tamper:
            self.files["player.html"] = b"changed"
        with zipfile.ZipFile(self.archive, "w") as archive:
            for name, contents in self.files.items():
                archive.writestr(name, contents)
            archive.writestr("SHA256SUMS", manifest.encode())

    def test_verify_restore_and_replay_old_writers(self):
        self.write()
        self.assertEqual(verify_or_restore(self.archive), 3)
        self.assertFalse(self.history.exists())
        self.assertEqual(verify_or_restore(self.archive, self.root), 3)
        self.assertEqual((self.history / ".gitignore").read_bytes(), b"*\n")
        self.assertFalse((self.history / "player.html").exists())
        self.assertFalse((self.root / "player.html").exists())
        sessions = sorted((self.history / "sessions").glob("*.gz"))
        self.assertEqual([p.read_bytes() for p in sessions], list(self.logs.values()))
        (self.root / "src").mkdir()
        (self.root / "src/demo.cpp").write_text("// код 🙂\nint n = 2;\n", encoding="utf-8")
        stats = validate(sessions, self.root)
        self.assertEqual(stats["changes"], 2)
        self.assertEqual(stats["keyTiming"]["hold"]["count"], 2)
        self.assertEqual(validate([self.history / "files/src/demo.cpp.recording.jsonl.gz"], self.root), stats)

    def test_existing_or_linked_history_remains_untouched(self):
        self.write()
        self.history.mkdir()
        (self.history / "previous").write_text("intact")
        with self.assertRaises(FileExistsError):
            verify_or_restore(self.archive, self.root)
        self.assertEqual((self.history / "previous").read_text(), "intact")
        if not hasattr(Path, "symlink_to"):
            return
        project = self.root / "empty"
        project.mkdir()
        try:
            (project / ".code-recordings").symlink_to(self.root / "missing", target_is_directory=True)
        except OSError:
            return
        with self.assertRaises(FileExistsError):
            verify_or_restore(self.archive, project)
        self.assertFalse((self.root / "missing").exists())

    def test_bad_checksum_does_not_restore_partial_files(self):
        self.write(tamper=True)
        with self.assertRaisesRegex(ValueError, "Checksum"):
            verify_or_restore(self.archive, self.root)
        self.assertFalse(self.history.exists())
        self.assertEqual(list(self.root.iterdir()), [self.archive])

    def test_unexpected_and_unsafe_entries_are_refused(self):
        for name in ["recordings/sessions/../../bad.recording.jsonl.gz", "/tmp/bad.recording.jsonl.gz",
                     "recordings/files/../bad.recording.jsonl.gz", "recordings/sessions/C:/bad.recording.jsonl.gz",
                     "recordings/player/preview.html", "recordings/files/..\\bad.recording.jsonl.gz",
                     "recordings/files/CON.cpp.recording.jsonl.gz", "recordings/files/lpt1/a.recording.jsonl.gz",
                     "recordings/segments/.git/file.recording.jsonl.gz", "recordings/files/ /bad.recording.jsonl.gz"]:
            with self.subTest(name=name):
                self.files[name] = b"untrusted"
                self.write()
                with self.assertRaises(ValueError):
                    verify_or_restore(self.archive, self.root)
                del self.files[name]
                self.assertFalse(self.history.exists())

    def test_broken_zip_and_extra_entry(self):
        self.write()
        with zipfile.ZipFile(self.archive, "a") as archive:
            archive.writestr("unexpected", b"unlisted")
        with self.assertRaisesRegex(ValueError, "contents"):
            verify_or_restore(self.archive, self.root)
        self.archive.write_bytes(self.archive.read_bytes()[:-12])
        with self.assertRaises(zipfile.BadZipFile):
            verify_or_restore(self.archive, self.root)
        self.assertFalse(self.history.exists())
