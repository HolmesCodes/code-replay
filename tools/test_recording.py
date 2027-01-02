import gzip
import json
from pathlib import Path
import random
import tempfile
import unittest

from recording import Document, utf16, validate


class RecordingTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.log = self.root / "example.recording.jsonl.gz"
        self.events = [
            dict(type="edit", document="demo.cpp", offset=0, oldFragment="🙂a", newFragment="🙂a", docLength=3),
            dict(type="keystroke", keyName="B", holdMs=12.3, flightMs=34.5),
            dict(type="edit", document="demo.cpp", offset=2, oldFragment="a", newFragment="б\n", docLength=4),
        ]

    def save(self):
        with self.log.open("wb") as out:
            for i, e in enumerate(self.events, 1):
                row = dict(e, schemaVersion=2, seq=i, monoNs=i*100, sessionId="test")
                out.write(gzip.compress((json.dumps(row) + "\n").encode()))

    def test_roundtrip(self):
        self.save()
        (self.root / "demo.cpp").write_bytes("🙂б\r\n".encode())
        data = self.root / "dataset"
        stats = validate([self.log], self.root, data)
        self.assertEqual(stats["changes"], 1)
        self.assertEqual(json.loads((data / "keys.jsonl").read_text())["holdMs"], 12.3)
        self.assertEqual(json.loads((data / "edits.jsonl").read_text())["monoNs"], 300)
        example = json.loads((data / "training_examples.jsonl").read_text())
        self.assertEqual(example["prefix"], "🙂")
        self.assertEqual(example["suffix"], "")
        self.assertEqual(example["oldFragment"], "a")
        self.assertEqual(example["newFragment"], "б\n")
        self.assertEqual(len(example["recentKeystrokes"]), 1)
        saved_stats = json.loads((data / "stats.json").read_text())
        self.assertEqual(saved_stats["keyTiming"]["hold"]["medianMs"], 12.3)
        with self.assertRaises(FileExistsError):
            validate([self.log], dataset=data)

    def test_wrong_document_and_disallowed_path(self):
        self.save()
        (self.root / "demo.cpp").write_text("different")
        with self.assertRaisesRegex(ValueError, "отличается"):
            validate([self.log], self.root)
        for event in self.events:
            event["document"] = str(Path(__file__).absolute())
        self.save()
        with self.assertRaisesRegex(ValueError, "пределами"):
            validate([self.log], self.root)

    def test_recent_keys_do_not_leak_into_other_files_or_sessions(self):
        self.events += [
            dict(type="keystroke", document="demo.cpp", phase="down", keyChar="x"),
            dict(type="edit", document="b.cpp", offset=0, oldFragment="", newFragment="v"),
            dict(type="keystroke", document="b.cpp", phase="down", keyChar="b"),
            dict(type="focusStatus", document="b.cpp", focused=False),
            dict(type="edit", document="b.cpp", offset=1, oldFragment="", newFragment="w"),
            dict(type="keystroke", document="b.cpp", phase="down", keyChar="w"),
            dict(type="sessionMeta", includeKeys=False),
            dict(type="edit", document="b.cpp", offset=0, oldFragment="", newFragment="z"),
        ]
        self.save()
        data = self.root / "isolated"
        validate([self.log], dataset=data)
        rows = [json.loads(row) for row in (data / "training_examples.jsonl").read_text().splitlines()]
        self.assertEqual([len(row["recentKeystrokes"]) for row in rows], [1, 0, 0, 0])
        self.assertEqual(rows[0]["recentKeystrokes"][0]["monoNs"], 200)

    def test_utf16_context_edge(self):
        text = "🙂" + "a" * 2047
        self.events = [
            dict(type="edit", document="a.cpp", offset=0, oldFragment=text, newFragment=text),
            dict(type="edit", document="a.cpp", offset=2049, oldFragment="", newFragment="b"),
        ]
        self.save()
        folder = self.root / "emoji"
        validate([self.log], dataset=folder)
        sample = json.loads((folder / "training_examples.jsonl").read_text())
        self.assertEqual(ord(sample["prefix"][0]), 0xDE42)

    def test_edit_point_moves_match_utf16_reference(self):
        randomizer = random.Random(499)
        raw = utf16("demo\n\u0a33\u3400🙂\nЖ界" * 300)
        doc = Document(raw)
        for i in range(2500):
            start = 2 * randomizer.randrange(len(raw) // 2 + 1)
            end = min(len(raw), start + 2 * randomizer.randrange(5))
            change = utf16(randomizer.choice(["", "a", "🌿\n", "🙂\u0a33\u3400", "э", "\n\n"]))
            sample = doc.change(start, raw[start:end], change, True, str(i))
            before = raw[:start].decode("utf-16-le", errors="surrogatepass")
            self.assertEqual(sample["line"], before.count("\n"))
            self.assertEqual(sample["column"], len(utf16(before.rsplit("\n", 1)[-1])) // 2)
            self.assertEqual(utf16(sample["prefix"]), raw[max(0,start-4096):start])
            self.assertEqual(utf16(sample["suffix"]), raw[end:end+2048])
            raw = raw[:start] + change + raw[end:]
            self.assertEqual(doc.bytes(), raw)

    def test_sort_overlap_and_conflicts(self):
        self.save()
        ordered = validate([self.log])
        rows = [json.loads(row) for row in gzip.decompress(self.log.read_bytes()).splitlines()]
        mirror = self.root / "other.jsonl"
        mirror.write_text("\n".join(map(json.dumps, reversed(rows))))
        self.assertEqual(validate([mirror,self.log]),ordered)
        rows[-1]["newFragment"] = "xx"
        mirror.write_text(json.dumps(rows[-1]))
        with self.assertRaisesRegex(ValueError, "одним номером"):
            validate([mirror,self.log])

    def test_reject_malformed_fields_without_partial_output(self):
        for field in ("newFragment","offset","relativePath","oldFragment","docLength"):
            event = dict(self.events[0], **{field: {"wrong": True}})
            self.log.write_text(json.dumps(event))
            with self.assertRaises(ValueError):
                validate([self.log], dataset=self.root / "bad")
            self.assertFalse((self.root / "bad").exists())

    def test_bad_delta_and_duplicates(self):
        self.save()
        self.assertEqual(validate([self.log, self.log]), validate([self.log]))
        self.events[-1]["oldFragment"] = "b"
        self.save()
        with self.assertRaisesRegex(ValueError, "совпадает"):
            validate([self.log], dataset=self.root / "bad")
        self.assertFalse((self.root / "bad").exists())

    def test_sync_group_interleaving_and_per_session_documents(self):
        sync_id = "550e8400-e29b-41d4-a716-446655440000"
        clion_path = self.root / "clion.recording.jsonl.gz"
        vscode_path = self.root / "vscode.recording.jsonl.gz"

        def write_gz(path: Path, rows: list[dict]):
            with path.open("wb") as out:
                for row in rows:
                    out.write(gzip.compress((json.dumps(row) + "\n").encode()))

        write_gz(clion_path, [
            dict(schemaVersion=2, sessionId="c1", seq=1, type="sessionMeta", editor="jetbrains", ideName="CLion", syncGroupId=sync_id, timestamp="2027-01-02T12:00:00.000Z", monoNs=0),
            dict(schemaVersion=2, sessionId="c1", seq=2, type="edit", editor="jetbrains", relativePath="main.cpp", offset=0, oldFragment="int x = 0;\n", newFragment="int x = 0;\n", isSnapshot=True, docLength=11, timestamp="2027-01-02T12:00:00.010Z", monoNs=10_000_000),
            dict(schemaVersion=2, sessionId="c1", seq=3, type="scroll", editor="jetbrains", relativePath="main.cpp", scrollYLines=2, scrollXChars=0, timestamp="2027-01-02T12:00:00.200Z", monoNs=200_000_000),
            dict(schemaVersion=2, sessionId="c1", seq=4, type="keystroke", editor="jetbrains", relativePath="main.cpp", phase="down", keyChar="1", timestamp="2027-01-02T12:00:00.490Z", monoNs=490_000_000),
            dict(schemaVersion=2, sessionId="c1", seq=5, type="edit", editor="jetbrains", relativePath="main.cpp", offset=8, oldFragment="0", newFragment="1", isSnapshot=False, docLength=11, timestamp="2027-01-02T12:00:00.500Z", monoNs=500_000_000),
            dict(schemaVersion=2, sessionId="c1", seq=6, type="edit", editor="jetbrains", relativePath="other.h", offset=0, oldFragment="// h\n", newFragment="// h\n", isSnapshot=True, docLength=5, timestamp="2027-01-02T12:00:01.200Z", monoNs=1_200_000_000),
            dict(schemaVersion=2, sessionId="c1", seq=7, type="edit", editor="jetbrains", relativePath="main.cpp", offset=9, oldFragment="", newFragment="2", isSnapshot=False, docLength=12, timestamp="2027-01-02T12:00:01.500Z", monoNs=1_500_000_000),
            dict(schemaVersion=2, sessionId="c1", seq=8, type="sessionEnd", editor="jetbrains", timestamp="2027-01-02T12:00:02.000Z", monoNs=2_000_000_000),
        ])
        write_gz(vscode_path, [
            dict(schemaVersion=2, sessionId="v1", seq=1, type="sessionMeta", editor="vscode", ideName="Visual Studio Code", syncGroupId=sync_id, timestamp="2027-01-02T12:00:00.100Z", monoNs=0),
            dict(schemaVersion=2, sessionId="v1", seq=2, type="edit", editor="vscode", relativePath="main.cpp", offset=0, oldFragment="int x = 0;\n", newFragment="int x = 0;\n", isSnapshot=True, docLength=11, timestamp="2027-01-02T12:00:00.110Z", monoNs=10_000_000),
            dict(schemaVersion=2, sessionId="v1", seq=3, type="scroll", editor="vscode", relativePath="main.cpp", scrollYLines=8, scrollXChars=0, timestamp="2027-01-02T12:00:00.300Z", monoNs=200_000_000),
            dict(schemaVersion=2, sessionId="v1", seq=4, type="edit", editor="vscode", relativePath="main.cpp", offset=8, oldFragment="0", newFragment="1", isSnapshot=False, docLength=11, timestamp="2027-01-02T12:00:01.000Z", monoNs=900_000_000),
            dict(schemaVersion=2, sessionId="v1", seq=5, type="sessionEnd", editor="vscode", timestamp="2027-01-02T12:00:01.900Z", monoNs=1_800_000_000),
        ])

        (self.root / "main.cpp").write_text("int x = 12;\n", encoding="utf-8")
        (self.root / "other.h").write_text("// h\n", encoding="utf-8")
        data = self.root / "synced-dataset"
        stats = validate([vscode_path, clion_path], compare_root=self.root, dataset=data)
        self.assertEqual(stats["sessions"], 2)
        self.assertEqual(stats["documents"], 2)
        self.assertEqual(stats["changes"], 3)

        examples = [json.loads(line) for line in (data / "training_examples.jsonl").read_text().splitlines()]
        self.assertEqual(
            [(e["sessionId"], e["seq"], e["prefix"], e["newFragment"], e["viewport"]["scrollYLines"], len(e["recentKeystrokes"])) for e in examples],
            [
                ("c1", 5, "int x = ", "1", 2, 1),
                ("v1", 4, "int x = ", "1", 8, 0),
                ("c1", 7, "int x = 1", "2", 2, 0),
            ],
        )

        # Reject non-string editor or syncGroupId.
        bad = self.root / "bad-sync.jsonl"
        bad.write_text(json.dumps(dict(schemaVersion=2, sessionId="x", seq=1, monoNs=0, type="sessionMeta", syncGroupId=123)))
        with self.assertRaisesRegex(ValueError, "syncGroupId"):
            validate([bad])


if __name__ == "__main__":
    unittest.main()
