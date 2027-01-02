#!/usr/bin/env python3
"""Validate a replay and optionally export edit, key timing, and ML training datasets offline."""
from __future__ import annotations

import argparse
import bisect
import collections
import contextlib
from datetime import datetime
import gzip
import heapq
import json
import math
from pathlib import Path
import sqlite3
import statistics
import sys
import tempfile
import zlib


def utf16(text: str) -> bytes:
    # JVM and browser offsets are UTF-16 code units. A Python string index is a code point.
    return text.encode("utf-16-le", errors="surrogatepass")


def decode_utf16(raw: bytes) -> str:
    return raw.decode("utf-16-le", errors="surrogatepass")


class Document:
    """A UTF-16 gap buffer with newline offsets on the left of the edit point."""

    def __init__(self, initial: bytes = b""):
        self.left = bytearray()
        self.right = bytearray(initial[::-1])
        self.lines: list[int] = []

    def __len__(self):
        return len(self.left) + len(self.right)

    def bytes(self):
        return self.left + self.right[::-1]

    def _append(self, data: bytes):
        start = len(self.left)
        self.left.extend(data)
        # Match only aligned UTF-16 code units, including when moving across CJK text.
        index = data.find(b"\n\0")
        while index >= 0:
            if index % 2 == 0:
                self.lines.append(start + index + 2)
            index = data.find(b"\n\0", index + 1)

    def change(self, start: int, old: bytes, new: bytes, context: bool, here: str):
        if not 0 <= start <= len(self) - len(old):
            raise ValueError(f"{here} — позиция правки за пределами документа")
        delta = start - len(self.left)
        if delta < 0:
            self.right.extend(self.left[start:][::-1])
            del self.left[start:]
            del self.lines[bisect.bisect_right(self.lines, start):]
        elif delta > 0:
            self._append(self.right[-delta:][::-1])
            del self.right[-delta:]
        if old:
            if self.right[-len(old):][::-1] != old:
                raise ValueError(f"{here} — удаляемый текст не совпадает с текущим документом")
            del self.right[-len(old):]
        fields = {}
        if context:
            fields = {
                "line": len(self.lines),
                "column": (start - (self.lines[-1] if self.lines else 0)) // 2,
                "prefix": decode_utf16(self.left[-4096:]),
                "suffix": decode_utf16(self.right[-2048:][::-1]),
            }
        self._append(new)
        return fields


def check_event(event, here: str):
    if not isinstance(event, dict) or not isinstance(event.get("type"), str):
        raise ValueError(f"{here} — некорректное событие")
    version = event.get("schemaVersion", 1)
    if type(version) is not int or version not in (1, 2):
        raise ValueError(f"{here} — неизвестная версия формата")
    if version == 2 and (not event.get("sessionId") or
                         any(type(event.get(k)) is not int or event[k] < 0 or event[k] > 2**63 - 1
                             for k in ("seq", "monoNs"))):
        raise ValueError(f"{here} — неверные поля сеанса")
    for field in ("document", "relativePath", "sessionId", "language", "editKind", "timestamp", "editor", "syncGroupId"):
        if event.get(field) is not None and not isinstance(event[field], str):
            raise ValueError(f"{here} — неверное поле {field}")
    if event["type"] == "edit":
        if (not (event.get("relativePath") or event.get("document"))
                or type(event.get("offset")) is not int
                or any(not isinstance(event.get(k), str) for k in ("oldFragment", "newFragment"))
                or ("docLength" in event and type(event["docLength"]) is not int)
                or ("isSnapshot" in event and type(event["isSnapshot"]) is not bool)):
            raise ValueError(f"{here} — некорректная правка")


def read(path: Path):
    with path.open("rb") as src:
        compressed = src.read(2) == b"\x1f\x8b"
        src.seek(0)
        with gzip.GzipFile(fileobj=src) if compressed else contextlib.nullcontext(src) as stream:
            for number, line in enumerate(stream, 1):
                if not line.strip():
                    continue
                here = f"{path.name}, строка {number}"
                try:
                    event = json.loads(line.decode("utf-8-sig"))
                except (ValueError, UnicodeError, RecursionError) as error:
                    raise ValueError(f"{here} — некорректное событие") from error
                check_event(event, here)
                yield number, event


def timestamp_ms(event: dict) -> float | None:
    if not event.get("timestamp"):
        return None
    return math.floor(datetime.fromisoformat(event["timestamp"].replace("Z", "+00:00")).timestamp() * 1000)


def ordered(paths: list[Path]):
    """Stream one log. Use a private, short-lived disk index for overlapping histories."""
    if len(paths) == 1:
        for row, event in read(paths[0]):
            yield paths[0], row, event
        return

    with tempfile.TemporaryDirectory(prefix="replay-sort-") as temp, contextlib.closing(
        sqlite3.connect(Path(temp) / "events.db")
    ) as db:
        db.execute("CREATE TABLE events (session TEXT, seq INTEGER, origin INTEGER, row_no INTEGER, data TEXT,"
                   " PRIMARY KEY(session, seq)) WITHOUT ROWID")
        starts: dict[str, tuple[int, float]] = {}
        sync_groups: dict[str, str] = {}
        for origin, path in enumerate(paths):
            for row, event in read(path):
                group = event.get("sessionId") or f"legacy-{origin}"
                seq = event.get("seq", row)
                if type(seq) is not int:
                    raise ValueError(f"{path.name}, строка {row} — неверный номер события")
                if group not in starts or seq < starts[group][0]:
                    base = (timestamp_ms(event) or 0) - (event.get("monoNs") or 0) / 1e6
                    starts[group] = (seq, base)
                if event.get("type") == "sessionMeta" and event.get("syncGroupId"):
                    sync_groups[group] = event["syncGroupId"]
                data = json.dumps(event, sort_keys=True, separators=(",", ":"), allow_nan=False)
                cursor = db.execute("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?)", (group, seq, origin, row, data))
                if not cursor.rowcount:
                    previous, = db.execute("SELECT data FROM events WHERE session=? AND seq=?", (group, seq)).fetchone()
                    if data != previous:
                        raise ValueError(f"{path.name}, строка {row} — разные события с одним номером")
        sorted_groups = sorted(starts, key=lambda g: (starts[g][1], g))
        clusters: list[list[str]] = []
        by_sync: dict[str, list[str]] = {}
        for group in sorted_groups:
            sg = sync_groups.get(group)
            if not sg:
                clusters.append([group])
            elif sg in by_sync:
                by_sync[sg].append(group)
            else:
                cluster = [group]
                by_sync[sg] = cluster
                clusters.append(cluster)

        def stream_group(group_id: str):
            base = starts[group_id][1]
            group_last = -math.inf
            rows = db.execute("SELECT seq, origin, row_no, data FROM events WHERE session=? ORDER BY seq", (group_id,))
            for seq, origin, row, data in rows:
                event = json.loads(data)
                mono_ns = event.get("monoNs")
                if mono_ns is not None:
                    raw_t = base + mono_ns / 1e6
                else:
                    ts = timestamp_ms(event)
                    raw_t = ts if ts is not None else base
                if raw_t < group_last:
                    raw_t = group_last
                group_last = raw_t
                yield raw_t, group_id, seq, origin, row, event

        for cluster in clusters:
            if len(cluster) == 1:
                group = cluster[0]
                rows = db.execute("SELECT origin, row_no, data FROM events WHERE session=? ORDER BY seq", (group,))
                for origin, row, data in rows:
                    yield paths[origin], row, json.loads(data)
            else:
                merged = heapq.merge(
                    *(stream_group(g) for g in cluster),
                    key=lambda item: (item[0], item[1], item[2]),
                )
                for _raw_t, _gid, _seq, origin, row, event in merged:
                    yield paths[origin], row, event


def viewport(event):
    return {k: event.get(k) for k in ("scrollYLines", "scrollXChars", "firstVisibleLine", "lastVisibleLine")}


def key_sample(event):
    fields = {k: event.get(k) for k in ("seq", "monoNs", "keyCode", "phase", "keyName", "keyChar",
                                      "holdMs", "flightMs", "interDownMs")}
    fields["isAutoRepeat"] = bool(event.get("isAutoRepeat"))
    fields["modifiers"] = event.get("modifierNames") if event.get("modifierNames") is not None else event.get("modifiers")
    return fields


def write_jsonl(output, fields):
    output.write(json.dumps(fields, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n")


def sample_ms(target, value):
    if type(value) in (float, int) and 0 <= value < 10000:
        target.append(float(value))


def summarize_ms(values: list[float]) -> dict[str, float | int] | None:
    if not values:
        return None
    ordered = sorted(values)
    p90_idx = min(len(ordered) - 1, int(0.9 * len(ordered)))
    return {
        "count": len(ordered),
        "meanMs": round(statistics.fmean(ordered), 2),
        "medianMs": round(statistics.median(ordered), 2),
        "p90Ms": round(ordered[p90_idx], 2),
    }


def validate(paths: list[Path], compare_root: Path | None = None, dataset: Path | None = None):
    counts = collections.Counter()
    edit_kinds = collections.Counter()
    session_docs: dict[tuple[object, str], Document] = {}
    final_docs: dict[str, Document] = {}
    last: dict[str, tuple[int, int]] = {}
    viewports: dict[tuple[object, str], dict[str, object]] = {}
    recent_keys: collections.deque[dict[str, object]] = collections.deque(maxlen=16)
    active_session = None
    active_path = None
    observed: set[tuple[object, str]] = set()
    key_down = key_up = None
    sessions = set()
    holds: list[float] = []
    flights: list[float] = []
    inter_downs: list[float] = []
    edits = 0
    recovered = 0
    if dataset and dataset.exists():
        raise FileExistsError("Папка для выгрузки уже существует. Выберите новое имя.")
    with contextlib.ExitStack() as stack:
        if dataset:
            folder = Path(stack.enter_context(tempfile.TemporaryDirectory(dir=dataset.parent)))
            # A bounded UTF-16 context may cut through an emoji. Preserve that code unit as a JSON escape.
            def output(filename):
                return stack.enter_context((folder / filename).open("w", encoding="utf-8", errors="backslashreplace"))
            keys = output("keys.jsonl")
            changes = output("edits.jsonl")
            examples = output("training_examples.jsonl")
        for path, row, event in ordered(paths):
            here = f"{path.name}, строка {row}"
            kind = event["type"]
            counts[kind] += 1
            if event.get("schemaVersion") == 2:
                sid = event["sessionId"]
                seq, mono = event["seq"], event["monoNs"]
                prev_seq, prev_time = last.get(sid, (-1, 0))
                if seq <= prev_seq or mono < prev_time:
                    raise ValueError(f"{here} — нарушен порядок событий или данные дублируются")
                last[sid] = seq, mono
            session = event.get("sessionId") or path
            sessions.add(session)
            name = event.get("relativePath") or event.get("document")
            if kind == "sessionMeta":
                recent_keys.clear()
                key_down = key_up = None
                viewports = {k: v for k, v in viewports.items() if k[0] != session}
                observed = {k for k in observed if k[0] != session}
                session_docs = {k: v for k, v in session_docs.items() if k[0] != session}
                active_session, active_path = session, None
            elif session != active_session:
                recent_keys.clear()
                key_down = key_up = None
                active_session, active_path = session, None
            if (name and name != active_path) or kind == "fileSwitch" or (
                kind == "focusStatus" and not event.get("focused")
            ):
                recent_keys.clear()
                key_down = key_up = None
            if name:
                active_path = name
            if kind == "scroll" and name:
                viewports[(session, name)] = viewport(event)
            elif kind == "keystroke":
                now = event["monoNs"] / 1e6 if event.get("monoNs") is not None else timestamp_ms(event)
                press = event.get("phase") != "up" and not event.get("isAutoRepeat")
                flight, inter = event.get("flightMs"), event.get("interDownMs")
                if press and now is not None:
                    if flight is None and key_up is not None:
                        flight = now - key_up
                    if inter is None and key_down is not None:
                        inter = now - key_down
                    key_down = now
                if event.get("phase") == "up":
                    key_up = now
                sample_ms(holds, event.get("holdMs"))
                sample_ms(flights, flight)
                sample_ms(inter_downs, inter)
                recent_keys.append(key_sample(event))
                if dataset:
                    write_jsonl(keys, event)
            elif kind == "edit":
                old, new = utf16(event["oldFragment"]), utf16(event["newFragment"])
                start = 2 * event["offset"]
                doc_key = (session, name)
                if event.get("isSnapshot", start == 0 and old == new):
                    if start or old != new:
                        raise ValueError(f"{here} — неверный снимок")
                    session_docs[doc_key] = Document(new)
                    recovered += event.get("editKind") == "recovery"
                else:
                    if doc_key not in observed:
                        session_docs[doc_key] = Document()
                    fields = session_docs[doc_key].change(start, old, new, bool(dataset), here)
                    edits += 1
                    edit_kind = event.get("editKind") or ("delete" if not new else "replace" if old else "typing")
                    edit_kinds[edit_kind] += 1
                    if event.get("scrollYLines") is not None:
                        viewports[doc_key] = viewport(event)
                    if dataset:
                        write_jsonl(changes, event)
                        write_jsonl(examples, {
                            "sessionId": event.get("sessionId"),
                            "seq": event.get("seq"),
                            "timestamp": event.get("timestamp"),
                            "monoNs": event.get("monoNs"),
                            "dtMs": event.get("dtMs"),
                            "document": name,
                            "language": event.get("language") or "",
                            "offset": event["offset"],
                            **fields,
                            "oldFragment": event["oldFragment"],
                            "newFragment": event["newFragment"],
                            "editKind": edit_kind,
                            "commandName": event.get("commandName"),
                            "isUndo": bool(event.get("isUndo")),
                            "isRedo": bool(event.get("isRedo")),
                            "viewport": viewports.get(doc_key),
                            "recentKeystrokes": list(recent_keys),
                        })
                observed.add(doc_key)
                final_docs[name] = session_docs[doc_key]
                if "docLength" in event and len(session_docs[doc_key]) != 2 * event["docLength"]:
                    raise ValueError(f"{here} — неверная длина после правки")
        if not final_docs:
            raise ValueError("Нет снимков или правок.")
        if compare_root:
            root = compare_root.resolve(strict=True)
            for name, actual in final_docs.items():
                target = (root / name).resolve(strict=True)
                if not target.is_relative_to(root) or not target.is_file():
                    raise ValueError("Путь к файлу за пределами проекта или не является файлом.")
                expected = utf16(target.read_text(encoding="utf-8-sig"))
                if actual.bytes() != expected:
                    raise ValueError(f"Финальное состояние отличается от файла {target.name}.")
        summary = {
            "sessions": len(sessions),
            "documents": len(final_docs),
            "changes": edits,
            "recoveries": recovered,
            "events": dict(counts),
            "editKinds": dict(edit_kinds),
            "keyTiming": {
                "hold": summarize_ms(holds),
                "flight": summarize_ms(flights),
                "interDown": summarize_ms(inter_downs),
            },
        }
        if dataset:
            (folder / "stats.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            keys.close()
            changes.close()
            examples.close()
            folder.rename(dataset)
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("logs", nargs="+", type=Path, help="Сессии или журналы отдельных файлов")
    parser.add_argument("--compare-root", type=Path, help="Сравнить с текущими файлами проекта в UTF-8")
    parser.add_argument("--dataset", type=Path, help="Записать edits.jsonl, keys.jsonl, training_examples.jsonl и stats.json в новую папку")
    args = parser.parse_args()
    try:
        stats = validate(args.logs, args.compare_root, args.dataset)
        print(json.dumps(stats, ensure_ascii=False, indent=2))
    except (ValueError, TypeError, KeyError, OSError, EOFError, OverflowError, zlib.error, sqlite3.Error) as error:
        print(f"Проверка прервана. {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
