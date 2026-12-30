import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { readLogs, Replay, analyzeDataset } from '../model.mjs';
import { readExport } from './read-export.mjs';
import { scanMembers, recoverPrefixes } from '../gzip.mjs';
import { slice } from '../text.mjs';

const file = name => readFileSync(new URL('../../src/test/resources/compatibility/' + name, import.meta.url));
const old = ['2.1.0', '2.2.0'].map(v => Buffer.from(file('recorder-' + v + '.gz.b64').toString(), 'base64'));
const history = Buffer.concat(old);
const endText = model => slice(model.seek(model.end).files.get('src/demo.cpp').text);

test('the frozen BYU v1 sample still replays without a schema key', () => {
    const replay = new Replay(readLogs([file('byu-v1.fixture')]));
    assert.equal(slice(replay.seek(replay.end).files.get('demo.cpp').text), 'int b;\n');
    assert.equal(replay.duration, 235);
});

test('2.1 and 2.2 writer output preserves text, event order and precise timing when combined', async () => {
    const model = new Replay(readLogs([old[1], history, old[0]]));
    assert.equal(model.events.length, 16);
    assert.equal(model.days.size, 2);
    assert.equal(model.warnings, 0);
    assert.equal(model.changes.length, 2);
    assert.equal(endText(model), '// код 🙂\nint n = 2;\n');
    model.configure([...model.days.keys()][0]);
    assert.equal(endText(model), '// код 🙂\nint n = 1;\n');
    assert.ok(Math.abs(model.duration - 274.9134) < 0.001);
    const examples = (await readExport([history])).trim().split('\n').map(s => JSON.parse(s));
    assert.deepEqual(examples.map(e => e.recentKeystrokes[0].monoNs), [127234500, 127234500]);
    assert.equal(analyzeDataset([history]).totalEdits, 2);
});

test('every possible truncation retains exactly the previous CRC-verified gzip members', () => {
    const lengths = [457, 442, 205, 467, 441, 206];
    let last = 0, cut = 0;
    for (const length of lengths) {
        for (; cut < last + length; cut++) {
            assert.equal(scanMembers(history.subarray(0, cut), () => {}), last, 'byte ' + cut);
        }
        last += length;
    }
    assert.equal(last, history.length);
    assert.equal(scanMembers(history, () => {}), last);
});

test('a broken tail or checksum never contributes a partial edit and never changes the source', () => {
    const truncated = history.subarray(0, history.length - 2);
    assert.throws(() => readLogs([truncated]), /gzip/);
    const prefix = recoverPrefixes([truncated]);
    assert.equal(prefix.damaged, 1);
    assert.equal(prefix.discarded, 204);
    assert.equal(endText(new Replay(readLogs(prefix.kept))), '// код 🙂\nint n = 2;\n');
    const bad = Buffer.from(old[0]);
    bad[457 + 442 - 8] ^= 0x40;
    const before = Buffer.from(bad);
    const result = recoverPrefixes([bad, old[1]]);
    assert.equal(result.kept[0].length, 457);
    assert.equal(result.skipped, 0);
    assert.equal(new Replay(readLogs(result.kept)).changes.length, 1);
    assert.equal(endText(new Replay(readLogs(result.kept))), '// код 🙂\nint n = 2;\n');
    assert.deepEqual(bad, before);
    const lost = bad.subarray(0, 30);
    assert.equal(recoverPrefixes([lost]), null);
    assert.equal(recoverPrefixes([lost, old[1]]).skipped, 1);
    assert.equal(recoverPrefixes(old), null);
});

test('unknown schemas are refused before training and cannot masquerade as crash damage', async () => {
    for (const version of [3, '2', 0, null]) {
        const input = gzipSync(JSON.stringify({ schemaVersion:version, type:'sessionMeta' }));
        assert.throws(() => readLogs([old[0], input]), /версия/);
        await assert.rejects(() => readExport([input]), /версия/);
        assert.equal(recoverPrefixes([input]), null);
    }
});

test('inflater resets across several large members and streaming UTF-8 boundaries', () => {
    const chunky = Buffer.from('abc 🙂 xyz и ещё \n'.repeat(16000));
    const input = Buffer.concat([gzipSync(chunky), gzipSync(chunky), gzipSync(chunky)]);
    const pieces = [];
    assert.equal(scanMembers(input, bytes => pieces.push(Buffer.from(bytes))), input.length);
    assert.deepEqual(Buffer.concat(pieces), Buffer.concat([chunky, chunky, chunky]));
});

test('a large snapshot survives UTF-8 splits inside a JSON string and across gzip members', () => {
    const text = 'abc 🙂 xyz и ещё \n'.repeat(65000);
    const meta = {schemaVersion:2, sessionId:'large', timestamp:'2025-03-10T12:00:00Z'};
    const rows = [
        {...meta, type:'sessionMeta', seq:1},
        {...meta, type:'edit', seq:2, isSnapshot:true, document:'src/demo.cpp', offset:0,
            oldFragment:text, newFragment:text, docLength:text.length},
        {...meta, type:'sessionEnd', seq:3}
    ].map(row => JSON.stringify(row));
    const data = Buffer.from(rows.join('\n'));
    const boundary = data.indexOf('🙂') + 2;
    for (const payload of [data, Buffer.concat([gzipSync(data.subarray(0, boundary)), gzipSync(data.subarray(boundary))])]) {
        const replay = new Replay(readLogs([payload]));
        assert.equal(replay.openSessions, 0);
        assert.equal(endText(replay), text);
    }
});

test('a complete gzip stream without sessionEnd is readable and marked as unfinished', () => {
    const live = old[0].subarray(0, 457 + 442);
    const replay = new Replay(readLogs([live, old[1]]));
    assert.equal(replay.openSessions, 1);
    assert.equal(replay.changes.length, 2);
    assert.equal(recoverPrefixes([live]), null);
    assert.equal(new Replay(readLogs([live, ...old])).openSessions, 0);
});
