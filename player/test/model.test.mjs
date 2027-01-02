import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { demoBytes } from '../demo.mjs';
import { Replay, readLogs, analyzeDataset } from '../model.mjs';
import { readExport } from './read-export.mjs';
import { resolveKeyIds, keyboardLayout, KEYBOARD_ROWS } from '../keyboard.mjs';
import { size, lineAt, startOf, breaks, slice, replace, rope } from '../text.mjs';

let seed = 127;
function rand(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 4294967296 * max);
}

function check(node) {
    if (!node || node.text) return;
    assert.ok(Math.abs(node.left.height - node.right.height) <= 1);
    check(node.left);
    check(node.right);
}

test('sticky snapshots, line lookup and 8,000 UTF-16 edits agree with a plain string', () => {
    let source = 'абв🙂\n'.repeat(8000);
    let doc = rope(source);
    const saved = doc;
    for (let i = 0; i < 8000; i++) {
        const at = rand(source.length + 1), len = rand(12);
        const insert = ['🙂', '\t', 'function()\n', 'é', '变量', '', 'a\n\nbc', 'abcdefghijklmno'][rand(8)];
        source = source.slice(0, at) + insert + source.slice(at + len);
        doc = replace(doc, at, len, insert);
        assert.equal(size(doc), source.length);
        if (i % 39 === 0) {
            check(doc);
            assert.equal(slice(doc), source);
            assert.equal(breaks(doc), source.split('\n').length - 1);
            const n = rand(size(doc));
            const line = source.slice(0, n).split('\n').length - 1;
            assert.equal(lineAt(doc, n), line);
            assert.equal(startOf(doc, line), source.slice(0, n).lastIndexOf('\n') + 1);
        }
    }
    assert.equal(slice(saved), 'абв🙂\n'.repeat(8000));
});

test('multi-member gzip, including split UTF-8 bytes and truncated tails', () => {
    const plain = Buffer.from(demoBytes());
    const zipped = Buffer.concat(Array.from({ length: Math.ceil(plain.length / 1901) }, (_, i) =>
        gzipSync(plain.subarray(i * 1901, i * 1901 + 1901))));
    const expected = readLogs([plain]);
    assert.deepEqual(readLogs([zipped]), expected);
    assert.deepEqual(readLogs([zipped, plain]), expected);
    assert.throws(() => readLogs([zipped.subarray(0, -5)]), /gzip/);
    const bad = Buffer.from(zipped);
    bad[bad.length - 6] ^= 0x40;
    assert.throws(() => readLogs([bad]), /gzip/);
    assert.throws(() => readLogs([new TextEncoder().encode('not a log')]), /JSON/);
});

test('random bidirectional seek equals sequential playback, including day and tab changes', () => {
    const model = new Replay(readLogs([demoBytes()]));
    assert.equal(model.days.size, 2);
    assert.equal(model.warnings, 0);
    const frames = model.events.map((_, i) => {
        const state = model.seek(i);
        return [state.active, slice(state.files.get(state.active)?.text), state.edits];
    });
    assert.match(frames.at(-1)[1], /sums\[l - 1\]/);
    for (let k = 0; k < 500; k++) {
        const i = rand(model.events.length);
        const state = model.seek(i);
        assert.deepEqual([state.active, slice(state.files.get(state.active)?.text), state.edits], frames[i]);
    }
    const original = model.duration;
    model.configure('', 'trim');
    const trimmed = model.duration;
    assert.ok(trimmed < original);
    model.configure('', 'typing');
    assert.ok(model.duration < trimmed);
    assert.equal(model.indexAt(model.duration), model.end);
    model.configure([...model.days.keys()][1], 'real');
    assert.ok(model.start > 0);
    assert.match(slice(model.seek(model.end).files.get('prefix.hpp').text), /sums\[i \+ 1\]/);
});

const encode = events => new TextEncoder().encode(events.map(e => JSON.stringify(e)).join('\n'));
test('one arrow step changes one edit even after key release, caret moves or stop', () => {
    const model = new Replay(readLogs([demoBytes()]));
    for (const day of ['', ...model.days.keys()]) {
        for (const mode of ['real', 'trim', 'typing']) {
            model.configure(day, mode);
            const n = model.changes.length;
            assert.ok(n > 2);
            assert.equal(model.editCountAt(model.start), 0);
            assert.equal(model.editCountAt(model.end), n);
            let i = model.end;
            for (let k = n - 1; k >= 0; k--) {
                i = model.stepIndex(i, -1);
                assert.equal(model.editCountAt(i), k);
                assert.ok(i >= model.start);
            }
            assert.ok(model.seek(i).files.size > 0);
            for (let k = 1; k <= n; k++) {
                i = model.stepIndex(i, 1);
                assert.equal(model.editCountAt(i), k);
                assert.ok(i <= model.end);
            }
            assert.equal(model.stepIndex(i, 1), model.end);
        }
    }
});

test('a late recovery snapshot is not the first frame of a legacy recording', () => {
    const base = { type:'edit', document:'main.cpp', offset:0, timestamp:'2026-03-01T10:00:00Z' };
    const model = new Replay(readLogs([encode([
        { ...base, oldFragment:'', newFragment:'a', monoNs:0 },
        { ...base, oldFragment:'later', newFragment:'later', monoNs:1e9 }
    ])]));
    assert.equal(model.firstSnapshot, -1);
    assert.equal(slice(model.seek(model.indexAt(0)).files.get('main.cpp').text), 'a');
});

test('legacy snapshot, multiple files, delta mismatch and recovery', () => {
    const base = { type: 'edit', document: '/tmp/test.cpp', offset: 0, timestamp: '2026-03-01T10:00:00Z' };
    const m = new Replay(readLogs([encode([
        { ...base, oldFragment: 'a', newFragment: 'a' },
        { ...base, oldFragment: 'a', newFragment: 'π' },
        { ...base, oldFragment: 'x', newFragment: 'q' },
        { ...base, oldFragment: 'ok', newFragment: 'ok' }
    ])]));
    assert.equal(slice(m.seek(1).files.get(base.document).text), 'π');
    assert.equal(m.seek(2).files.get(base.document).broken, true);
    assert.equal(slice(m.seek(3).files.get(base.document).text), 'ok');
    assert.equal(m.warnings, 1);
});

test('monotonic intervals survive a reversed wall clock and reversed input', () => {
    const e = { type: 'edit', document: 'a', offset: 0, oldFragment: '', newFragment: '', sessionId: 'test' };
    const m = new Replay(readLogs([encode([
        { ...e, seq: 2, timestamp: '2026-03-01T09:00:00Z', monoNs: 123456789, newFragment: 'a' },
        { ...e, seq: 1, timestamp: '2026-03-01T10:00:00Z', monoNs: 0 }
    ])]));
    assert.ok(Math.abs(m.duration - 123.456789) < 0.001);
    assert.equal(m.indexAt(122), 0);
    assert.equal(m.indexAt(124), 1);
});

test('wall clock navigation stays precise when pauses are shortened', () => {
    const model = new Replay(readLogs([demoBytes()]));
    for (const mode of ['real','trim','typing']) {
        model.configure('', mode);
        for (let j = 0; j < 80; j++) {
            const time = model.duration * j / 80;
            assert.ok(Math.abs(model.displayTimeAt(model.wallTime(time)) - time) < 0.01);
        }
    }
});

test('scroll interpolation and exported UTF-16 context agree with replay', async () => {
    const raw = encode([
        { type: 'edit', sessionId: 's1', seq: 1, timestamp: '2026-03-01T10:00:00.000Z', monoNs: 0, relativePath: 'a.cpp', offset: 0, oldFragment: 'int x = 0;\n', newFragment: 'int x = 0;\n', isSnapshot: true },
        { type: 'scroll', sessionId: 's1', seq: 2, timestamp: '2026-03-01T10:00:00.100Z', monoNs: 100e6, relativePath: 'a.cpp', scrollYLines: 0, scrollXChars: 0, viewportHeight: 400, viewportWidth: 600, lineHeight: 20, charWidth: 10 },
        { type: 'scroll', sessionId: 's1', seq: 3, timestamp: '2026-03-01T10:00:00.500Z', monoNs: 500e6, relativePath: 'a.cpp', scrollYLines: 10, scrollXChars: 4, viewportHeight: 400, viewportWidth: 600, lineHeight: 20, charWidth: 10 },
        { type: 'keystroke', sessionId: 's1', seq: 4, timestamp: '2026-03-01T10:00:00.600Z', monoNs: 600e6, relativePath: 'a.cpp', phase: 'down', keyName: '1', keyChar: '1', interDownMs: 120 },
        { type: 'keystroke', sessionId: 's1', seq: 5, timestamp: '2026-03-01T10:00:00.660Z', monoNs: 660e6, relativePath: 'a.cpp', phase: 'up', keyName: '1', keyChar: '1', holdMs: 60 },
        { type: 'edit', sessionId: 's1', seq: 6, timestamp: '2026-03-01T10:00:00.670Z', monoNs: 670e6, relativePath: 'a.cpp', offset: 8, oldFragment: '0', newFragment: '1', isSnapshot: false, editKind: 'replace' }
    ]);
    const model = new Replay(readLogs([raw]));
    const midScroll = model.interpolatedScroll(300, 'a.cpp');
    assert.ok(midScroll && Math.abs(midScroll.y - 5) < 0.01 && Math.abs(midScroll.x - 2) < 0.01);

    const stats = analyzeDataset([raw]);
    assert.equal(stats.totalEdits, 1);
    assert.equal(stats.byType.scroll, 2);
    assert.equal(stats.hold.medianMs, 60);
    const mlLines = (await readExport([raw])).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(mlLines.length, 1);
    assert.equal(mlLines[0].prefix, 'int x = ');
    assert.equal(mlLines[0].suffix, ';\n');
    assert.equal(mlLines[0].recentKeystrokes.length, 2);
    assert.equal((await readExport([raw], false)).trim().split('\n').length, 6);
});

test('On-screen keyboard layout, key mapping, held state and fade decay', () => {
    for (const row of KEYBOARD_ROWS) {
        const sum = row.reduce((acc, k) => acc + k.w, 0);
        assert.equal(sum, 15, 'Every keyboard row must span exactly 15u');
    }
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyCode: 16, keyLoc: 2 }), ['ShiftLeft']);
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyCode: 16, keyLoc: 3 }), ['ShiftRight']);
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyCode: 157, keyLoc: 2 }), ['MetaLeft']);
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyCode: 32, keyLoc: 1 }), ['Space']);
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyChar: '{' }), ['BracketLeft', 'ShiftLeft']);
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyChar: 'A' }), ['KeyA', 'ShiftRight']);
    assert.deepEqual(resolveKeyIds({ type: 'keystroke', keyChar: 'ф' }), ['KeyA']);
    assert.deepEqual(resolveKeyIds({ type: 'action', key: 'EditorBackSpace' }), ['Backspace']);

    const raw = encode([
        { type: 'edit', sessionId: 'k1', seq: 1, timestamp: '2026-03-01T10:00:00.000Z', monoNs: 0, relativePath: 'a.cpp', offset: 0, oldFragment: '', newFragment: '', isSnapshot: true },
        { type: 'keystroke', sessionId: 'k1', seq: 2, timestamp: '2026-03-01T10:00:00.100Z', monoNs: 100e6, relativePath: 'a.cpp', phase: 'down', keyCode: 16, keyLocation: 2, keyName: '⇧' },
        { type: 'keystroke', sessionId: 'k1', seq: 3, timestamp: '2026-03-01T10:00:00.140Z', monoNs: 140e6, relativePath: 'a.cpp', phase: 'down', keyCode: 75, keyLocation: 1, keyName: 'K', keyChar: 'K' },
        { type: 'keystroke', sessionId: 'k1', seq: 4, timestamp: '2026-03-01T10:00:00.220Z', monoNs: 220e6, relativePath: 'a.cpp', phase: 'up', keyCode: 75, keyLocation: 1, keyName: 'K', keyChar: 'K' },
        { type: 'keystroke', sessionId: 'k1', seq: 5, timestamp: '2026-03-01T10:00:00.260Z', monoNs: 260e6, relativePath: 'a.cpp', phase: 'up', keyCode: 16, keyLocation: 2, keyName: '⇧' },
        { type: 'edit', sessionId: 'k1', seq: 6, timestamp: '2026-03-01T10:00:01.000Z', monoNs: 1000e6, relativePath: 'a.cpp', offset: 0, oldFragment: '', newFragment: 'K', isSnapshot: false }
    ]);
    const model = new Replay(readLogs([raw]));
    const duringHold = model.keyboardState(180, 250);
    assert.equal(duringHold.get('ShiftLeft')?.held, true);
    assert.equal(duringHold.get('KeyK')?.held, true);
    const duringFade = model.keyboardState(345, 250);
    assert.equal(duringFade.get('KeyK')?.held, false);
    assert.ok(duringFade.get('KeyK')?.intensity > 0.4 && duringFade.get('KeyK')?.intensity < 0.6);
    const afterFade = model.keyboardState(700, 250);
    assert.equal(afterFade.size, 0);

    for (const [w, h] of [[1280, 668], [1280, 2223], [1280, 1228], [390, 560]]) {
        for (const pos of ['dock', 'overlay-bottom', 'overlay-right']) {
            const layout = keyboardLayout(w, h, pos, 4);
            assert.ok(layout.x >= 0 && layout.x + layout.kbW <= w + 1);
            assert.ok(layout.editorH > 0 && layout.editorH <= h);
        }
    }
});

test('clip markers preserve source times through a long pause and navigation-only keys', () => {
    const row = { sessionId: 'w', document:'demo.cpp', type:'edit', offset:0,
        oldFragment:'', newFragment:'', timestamp:'2026-02-01T10:00:00Z' };
    const events = [
        { ...row, monoNs:0, isSnapshot:true },
        { ...row, monoNs:2e9, newFragment:'a' },
        ...Array.from({ length:100 }, (_, i) => ({ ...row, type:'keystroke', keyName:'Right',
            phase:'down', monoNs:(3 + i * 0.1) * 1e9 })),
        { ...row, monoNs:7200e9, offset:1, newFragment:'b' },
        { ...row, monoNs:7200.15e9, offset:2, newFragment:'c' },
        { ...row, monoNs:7800e9, type:'sessionEnd' }
    ];
    const replay = new Replay(readLogs([encode(events)]));
    const a = replay.wallTime(7199950), b = replay.wallTime(7200075);
    assert.equal(replay.clipBounds(a,b).clipEnd - replay.clipBounds(a,b).clipStart, 125);
    replay.configure('', 'typing');
    const { clipStart, clipEnd, firstEvent, lastEvent } = replay.clipBounds(a,b);
    assert.ok(replay.duration < 1000);
    assert.equal(replay.events[firstEvent].text, 'b');
    assert.equal(lastEvent, firstEvent);
    assert.equal(replay.wallTime(clipStart), a);
    assert.equal(replay.wallTime(clipEnd), b);
    assert.equal(replay.keyboardState(clipStart, 2000, firstEvent, lastEvent).size, 0);
    assert.equal(slice(replay.seek(replay.indexAt(clipEnd)).files.get('demo.cpp').text), 'ab');
    replay.configure('', 'trim');
    assert.equal(replay.wallTime(replay.clipBounds(a,b).clipStart), a);
});

test('natural playback rate ignores target-only hold and preserves intervals', async () => {
    const { replayTimeForFrame } = await import('../export.mjs');
    assert.equal(replayTimeForFrame(30, 300, 500, 10500, 0.5, 10, 1, 30), 1500);
    assert.equal(replayTimeForFrame(15, 150, 500, 10500, 0.5, 5, 2, 30), 1500);
    assert.equal(replayTimeForFrame(299, 300, 500, 10500, 0, 10, 1, 30), 10500);
    assert.equal(replayTimeForFrame(297, 300, 500, 10500, 0.5, 10, 0, 30), 10500);
});

test('training data never reuses keys from another file, focus region or session', async () => {
    const base = { type:'edit', oldFragment:'', newFragment:'', document:'a.cpp', sessionId:'A',
        timestamp:'2026-09-11T00:00:00.000Z', offset:0 };
    const press = { ...base, type:'keystroke', phase:'down', keyChar:'a' };
    const events = [base, press, { ...base, newFragment:'a' }, { ...base, type:'focusStatus', focused:false },
        { ...base, offset:1, newFragment:'b' }, press, { ...base, document:'b.cpp', newFragment:'c' }, press,
        { ...base, sessionId:'B', isSnapshot:true }, { ...base, sessionId:'B', newFragment:'d' }];
    const data = encode(events.map((e,i) => ({ ...e, monoNs: i * 1e6, seq:i + 1,
        timestamp:e.sessionId === 'B' ? '2026-09-11T00:01:00Z' : e.timestamp })));
    const examples = (await readExport([data])).trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(examples.map(e => e.recentKeystrokes.length), [1,0,0,0]);
    assert.equal(examples[0].recentKeystrokes[0].monoNs, 1e6);
    await assert.rejects(() => readExport([encode([base, { ...base, oldFragment:'x' }])]), /правку/);
});

test('syncGroup playback tracks per-IDE buffers, ignores identical disk reloads, and survives checkpoint seeks', () => {
    const syncId = 'group-clion-vscode';
    const ts = ms => new Date(1748000000000 + ms).toISOString();
    const clionEvents = [
        { schemaVersion:2, sessionId:'c1', seq:1, type:'sessionMeta', editor:'jetbrains', ideName:'CLion', os:'Mac OS X', syncGroupId:syncId, timestamp:ts(0), monoNs:0 },
        { schemaVersion:2, sessionId:'c1', seq:2, type:'edit', editor:'jetbrains', relativePath:'main.cpp', offset:0, oldFragment:'int x = 0;\n', newFragment:'int x = 0;\n', isSnapshot:true, docLength:11, timestamp:ts(10), monoNs:10e6 },
        { schemaVersion:2, sessionId:'c1', seq:3, type:'edit', editor:'jetbrains', relativePath:'other.h', offset:0, oldFragment:'// h\n', newFragment:'// h\n', isSnapshot:true, docLength:5, timestamp:ts(20), monoNs:20e6 },
        { schemaVersion:2, sessionId:'c1', seq:4, type:'edit', editor:'jetbrains', relativePath:'main.cpp', offset:8, oldFragment:'0', newFragment:'12', isSnapshot:false, docLength:12, timestamp:ts(100), monoNs:100e6 },
        { schemaVersion:2, sessionId:'c1', seq:5, type:'fileSwitch', editor:'jetbrains', relativePath:'other.h', timestamp:ts(150), monoNs:150e6 }
    ];
    // Add enough caret events to cross checkpoint stride (384) so checkpoint immutability is tested too.
    for (let i = 0; i < 400; i++) {
        clionEvents.push({ schemaVersion:2, sessionId:'c1', seq:6 + i, type:'caret', editor:'jetbrains', relativePath:'other.h', offset:i % 5, timestamp:ts(300 + i), monoNs:(300 + i) * 1e6 });
    }
    clionEvents.push({ schemaVersion:2, sessionId:'c1', seq:406, type:'sessionEnd', editor:'jetbrains', timestamp:ts(900), monoNs:900e6 });

    const vscodeEvents = [
        { schemaVersion:2, sessionId:'v1', seq:1, type:'sessionMeta', editor:'vscode', ideName:'Visual Studio Code', os:'Mac OS X', syncGroupId:syncId, timestamp:ts(50), monoNs:0 },
        { schemaVersion:2, sessionId:'v1', seq:2, type:'edit', editor:'vscode', relativePath:'main.cpp', offset:0, oldFragment:'int x = 0;\n', newFragment:'int x = 0;\n', isSnapshot:true, docLength:11, timestamp:ts(60), monoNs:10e6 },
        // Disk reload in VS Code after CLion saved main.cpp while CLion is now active on other.h:
        { schemaVersion:2, sessionId:'v1', seq:3, type:'edit', editor:'vscode', relativePath:'main.cpp', offset:8, oldFragment:'0', newFragment:'12', isSnapshot:false, docLength:12, timestamp:ts(200), monoNs:150e6 },
        // Later real edit in VS Code on main.cpp builds cleanly on the reloaded buffer:
        { schemaVersion:2, sessionId:'v1', seq:4, type:'edit', editor:'vscode', relativePath:'main.cpp', offset:10, oldFragment:'', newFragment:'3', isSnapshot:false, docLength:13, timestamp:ts(800), monoNs:750e6 },
        { schemaVersion:2, sessionId:'v1', seq:5, type:'sessionEnd', editor:'vscode', timestamp:ts(850), monoNs:800e6 }
    ];

    const m = new Replay(readLogs([encode(clionEvents), encode(vscodeEvents)]));
    assert.equal(m.warnings, 0);
    assert.equal(m.openSessions, 0);
    assert.equal(m.showIdeTag, true);

    const reloadIdx = m.events.findIndex(e => e.sid === 'v1' && e.seq === 3);
    const afterReload = m.seek(reloadIdx);
    assert.equal(afterReload.active, 'other.h');
    assert.equal(afterReload.meta.ide, 'Visual Studio Code');
    assert.equal(slice(afterReload.files.get('main.cpp').text), 'int x = 12;\n');
    assert.ok(!afterReload.files.get('main.cpp').broken);

    const vsEditIdx = m.events.findIndex(e => e.sid === 'v1' && e.seq === 4);
    const afterVsEdit = m.seek(vsEditIdx);
    assert.equal(afterVsEdit.active, 'main.cpp');
    assert.equal(slice(afterVsEdit.files.get('main.cpp').text), 'int x = 123;\n');
    assert.equal(afterVsEdit.meta.ide, 'Visual Studio Code');

    // Back-and-forth seeks across checkpoints must match sequential states identically.
    const checkPoints = [0, 5, reloadIdx, reloadIdx + 1, 384, vsEditIdx, m.end, reloadIdx, 2, vsEditIdx];
    const baseline = new Map();
    for (let i = 0; i < m.events.length; i++) {
        const s = m.seek(i);
        baseline.set(i, [s.sid, s.active, s.meta?.ide, slice(s.files.get('main.cpp')?.text), s.edits]);
    }
    for (const idx of checkPoints) {
        const s = m.seek(idx);
        assert.deepEqual([s.sid, s.active, s.meta?.ide, slice(s.files.get('main.cpp')?.text), s.edits], baseline.get(idx));
    }

    // Single-IDE JetBrains demo keeps showIdeTag hidden.
    assert.equal(new Replay(readLogs([demoBytes()])).showIdeTag, false);
});

test('VS Code keystrokes render as crisp taps without 1800ms hold, and VS Code action IDs map to physical keys', () => {
    const ts = ms => new Date(1748000000000 + ms).toISOString();
    const vsLog = encode([
        { schemaVersion:2, sessionId:'v-kb', seq:1, type:'sessionMeta', editor:'vscode', ideName:'Visual Studio Code', os:'Mac OS X', timestamp:ts(0), monoNs:0 },
        { schemaVersion:2, sessionId:'v-kb', seq:2, type:'edit', editor:'vscode', relativePath:'a.ts', offset:0, oldFragment:'', newFragment:'', isSnapshot:true, timestamp:ts(10), monoNs:10e6 },
        { schemaVersion:2, sessionId:'v-kb', seq:3, type:'keystroke', editor:'vscode', relativePath:'a.ts', phase:'down', keyCode:75, keyName:'K', keyChar:'k', modifiers:0, timestamp:ts(100), monoNs:100e6 },
        { schemaVersion:2, sessionId:'v-kb', seq:4, type:'keystroke', editor:'vscode', relativePath:'a.ts', phase:'down', keyCode:0, keyName:'{', keyChar:'{', modifiers:0, timestamp:ts(500), monoNs:500e6 },
        { schemaVersion:2, sessionId:'v-kb', seq:5, type:'sessionEnd', editor:'vscode', timestamp:ts(2000), monoNs:2000e6 }
    ]);
    const m = new Replay(readLogs([vsLog]));
    assert.equal(m.showIdeTag, true);

    // At +50ms (fadeMs=250): crisp tap (held=false, intensity=0.8), NOT stuck held!
    const tap = m.keyboardState(150, 250);
    assert.equal(tap.get('KeyK')?.held, false);
    assert.ok(Math.abs(tap.get('KeyK')?.intensity - 0.8) < 0.01);
    // At +300ms (past fadeMs=250): completely faded out (would have been held=true for 1800ms on JetBrains).
    assert.equal(m.keyboardState(400, 250).has('KeyK'), false);

    // Shifted character in VS Code with modifiers:0 flashes inferred Shift as a crisp tap.
    const shifted = m.keyboardState(550, 250);
    assert.equal(shifted.get('BracketLeft')?.held, false);
    assert.equal(shifted.get('ShiftLeft')?.held, false);

    // Verify all mapped VS Code action IDs (macOS and Linux/Windows).
    assert.deepEqual(resolveKeyIds({ type:'action', key:'deleteLeft', os:'Mac OS X' }), ['Backspace']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'deleteRight', os:'Mac OS X' }), ['Delete']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'tab', os:'Mac OS X' }), ['Tab']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'outdent', os:'Mac OS X' }), ['ShiftLeft', 'Tab']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'undo', os:'Mac OS X' }), ['MetaLeft', 'KeyZ']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'redo', os:'Linux' }), ['ControlLeft', 'ShiftLeft', 'KeyZ']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'editor.action.clipboardPasteAction', os:'Mac OS X' }), ['MetaLeft', 'KeyV']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'editor.action.clipboardCopyAction', os:'Windows 11' }), ['ControlLeft', 'KeyC']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'editor.action.clipboardCutAction', os:'Mac OS X' }), ['MetaLeft', 'KeyX']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'editor.action.selectAll', os:'Linux' }), ['ControlLeft', 'KeyA']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'workbench.action.files.save', os:'Mac OS X' }), ['MetaLeft', 'KeyS']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'editor.action.formatDocument', os:'Mac OS X' }), ['ShiftLeft', 'AltLeft', 'KeyF']);
    assert.deepEqual(resolveKeyIds({ type:'action', key:'editor.action.commentLine', os:'Linux' }), ['ControlLeft', 'Slash']);
});
