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


if __name__ == "__main__":
    unittest.main()
