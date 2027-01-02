import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readLogs, Replay } from '../model.mjs';
import { statistics } from '../statistics.mjs';
import { readExport } from './read-export.mjs';
import { scanMembers } from '../gzip.mjs';
import { resolveKeyIds, keyLabel } from '../keyboard.mjs';

const encode = events => new TextEncoder().encode(events.map(e => JSON.stringify(e)).join('\n') + '\n');
const stamp = ms => new Date(1748000000000 + ms).toISOString();
const snapshot = {type:'edit', isSnapshot:true, document:'main.cpp', offset:0, oldFragment:'', newFragment:''};
const session = rows => encode(rows.map(([ms, fields], i) => ({sessionId:'a', seq:i+1, document:'main.cpp',
    monoNs:ms*1e6, timestamp:stamp(ms), ...fields})));

test('bad CRC blocks JSON, including invalid UTF-8 bytes and members over the buffer size', () => {
    const valid = gzipSync(session([[0,snapshot]]));
    const large = Buffer.alloc(9*1024*1024, 0xFF);
    const second = gzipSync(large);
    let count = 0;
    assert.equal(scanMembers(second, chunk => count += chunk.length), second.length);
    assert.equal(count, large.length);
    second[second.length - 8] ^= 0x20;
    const damaged = Buffer.concat([valid, second]);
    count = 0;
    assert.equal(scanMembers(damaged, chunk => count += chunk.length), valid.length);
    assert.equal(count, session([[0,snapshot]]).length);
    const lengths = [];
    assert.equal(readLogs([damaged], lengths).length, 1);
    assert.deepEqual(lengths,[valid.length]);
    assert.throws(() => readLogs([damaged]), /gzip/);
    assert.throws(() => scanMembers(damaged, () => {}, 256), /768/);
});

test('session origin follows seq, even if the first input row has the wrong wall clock', async () => {
    const a = [
        {...snapshot, sessionId:'a', seq:1, monoNs:0, timestamp:stamp(0)},
        {...snapshot, isSnapshot:false, sessionId:'a', seq:2, monoNs:1e6, timestamp:stamp(4000),newFragment:'x'}
    ];
    const b = [{...snapshot, sessionId:'b', seq:1, timestamp:stamp(2000)}];
    const inputs = [encode([a[1]]),encode(b),encode(a)];
    const rows = readLogs(inputs);
    assert.deepEqual(rows.map(e => e.sid), ['a','a','b']);
    const raw = await readExport(inputs,false);
    assert.deepEqual(raw.trim().split('\n').map(s => JSON.parse(s)), [...a,...b]);
    assert.equal(JSON.parse(await readExport(inputs)).newFragment,'x');
    assert.equal(statistics(rows).totalEdits, 1);
});

test('multi-page export keeps Unicode, overlaps and legacy files in canonical order', async () => {
    const edits = Array.from({length:1100}, (_,i) => ({...snapshot, sessionId:'long',seq:i+1, isSnapshot:false,
        offset:i*3, timestamp:stamp(i), newFragment:'🙂я', contextBefore:'語'.repeat(700)}));
    const reversed = [gzipSync(encode([...edits].reverse())),encode(edits.slice(0,200))];
    const raw = (await readExport(reversed, false)).trim().split('\n');
    assert.equal(raw.length, edits.length);
    for (let i=0; i<edits.length; i++) assert.deepEqual(JSON.parse(raw[i]),edits[i]);
    const training = (await readExport(reversed)).trim().split('\n');
    assert.equal(training.length, edits.length);
    const last = JSON.parse(training.at(-1));
    assert.equal(last.column, 1099 * 3);
    assert.equal(last.prefix, '🙂я'.repeat(1099).slice(-2048));
    const legacy = encode([{...snapshot,isSnapshot:false,timestamp:stamp(0),newFragment:'x'}]);
    const separate = (await readExport([legacy, legacy])).trim().split('\n');
    assert.equal(separate.length,2);
    assert.equal(JSON.parse(separate[1]).suffix,'');
});

test('the first edit in a new session cannot inherit a broken document or key', () => {
    const bad = {type:'edit',oldFragment:'z',newFragment:'x',offset:0};
    const log = session([[0,snapshot],[1,bad],[2,bad],[3,{type:'keystroke',keyChar:'x'}],
        [4,{...snapshot,document:'second.h'}],[100,{...bad,sessionId:'b',oldFragment:''}]]);
    const m = new Replay(readLogs([log]));
    assert.equal(m.warnings, 1);
    assert.deepEqual(m.paths,['main.cpp','second.h']);
    const end = m.seek(m.end);
    assert.equal(end.files.has('second.h'),false);
    assert.equal(end.files.get('main.cpp').broken,undefined);
    assert.equal(end.key,'');
    assert.equal(m.keyboardState(100).size,0);
    assert.ok(m.seek(4).files.get('main.cpp').broken);
});

test('scroll stays linear within a burst, stops at a cut and never creeps over a pause', () => {
    const scroll = y => ({type:'scroll',scrollYLines:y,scrollXChars:0});
    const m = new Replay(readLogs([session([[0,snapshot],[10,scroll(0)],[50,scroll(8)],[900,scroll(14)]])]));
    assert.equal(m.interpolatedScroll(20,'main.cpp').y,2);
    assert.equal(m.interpolatedScroll(20,'main.cpp',0,1),null);
    assert.equal(m.interpolatedScroll(170,'main.cpp'),null);
});

test('held keys fade after 1800 ms, without a 255-event cutoff or a second Shift', () => {
    const key = (keyChar, fields) => ({type:'keystroke',phase:'down',keyCode:0,keyChar,...fields});
    const rows = [[0,snapshot],[1,key('',{keyCode:16,keyLocation:2})],[12,key('Ф',{modifiers:64})],
        [60,key('ф',{phase:'up'})],[65,key('',{phase:'up',keyCode:16,keyLocation:2})],[100,key('ы')]];
    for (let i=0;i<350;i++) rows.push([300+i,key('а')]);
    rows.push([3000,{type:'sessionEnd'}]);
    const m = new Replay(readLogs([session(rows)]));
    assert.equal(m.keyboardState(50).has('ShiftRight'),false);
    assert.equal(m.keyboardState(50).get('ShiftLeft').held,true);
    assert.equal(m.keyboardState(500).get('KeyS').held,true);
    assert.ok(m.keyboardState(1901).get('KeyS').intensity > 0.99);
    assert.equal(m.keyboardState(2200).has('KeyS'),false);
    assert.deepEqual(resolveKeyIds(key('№')),['Digit3','ShiftRight']);
    assert.deepEqual(resolveKeyIds(key('.',{cyrillic:true})),['Slash']);
    assert.deepEqual(resolveKeyIds(key('',{keyCode:127})),['Delete']);
    assert.deepEqual(resolveKeyIds({type:'action',key:'$Paste',os:'Linux'}),['ControlLeft','KeyV']);
    assert.equal(keyLabel({id:'MetaLeft'},'Windows 11'),'Win');
    assert.equal(keyLabel({id:'AltRight'},'Linux'),'Alt');
});

test('conflicting copies and malformed v2 values are never silently merged', () => {
    const row = {...snapshot, sessionId:'session', seq:1, timestamp:stamp(0), monoNs:0, schemaVersion:2};
    const copy = encode([row]);
    assert.equal(readLogs([copy, copy]).length, 1);
    for (const fields of [{newFragment:'x'}, {document:'else.cpp'}, {monoNs:1000}]) {
        assert.throws(() => readLogs([copy, encode([{...row, ...fields}])]), /номером|sequence number/);
    }
    for (const fields of [{offset:-1}, {isSnapshot:'false'}, {docLength:1.5}, {monoNs:-10},
        {seq:0.1}, {sessionId:42}, {timestamp:-1}, {monoNs:1e90}]) {
        assert.throws(() => readLogs([encode([{...row, ...fields}])]));
    }
});

test('incremental timeline construction agrees with synchronous seeks and honors cancellation', async () => {
    const keys = Array.from({length:20000}, (_,i) => [i+1, {type:'caret',offset:0}]);
    const events = readLogs([session([[0,snapshot], ...keys, [20001,{type:'sessionEnd'}]])]);
    const controller = new AbortController();
    const replay = await Replay.load(events, controller.signal);
    const sync = new Replay(events);
    for (const index of [0,4095,4096,4097,19999,12000,10]) {
        assert.deepEqual(replay.seek(index),sync.seek(index));
    }
    controller.abort();
    await assert.rejects(Replay.load(events, controller.signal), {name:'AbortError'});
});

test('syncGroupId sessions interleave chronologically while non-synced sessions stay isolated', async () => {
    const syncId = '550e8400-e29b-41d4-a716-446655440000';
    const clion = encode([
        { schemaVersion:2, sessionId:'clion-1', seq:1, type:'sessionMeta', editor:'jetbrains', ideName:'CLion', os:'Mac OS X', syncGroupId:syncId, timestamp:stamp(1000), monoNs:0 },
        { schemaVersion:2, sessionId:'clion-1', seq:2, type:'edit', editor:'jetbrains', relativePath:'main.cpp', offset:0, oldFragment:'int x = 0;\n', newFragment:'int x = 0;\n', isSnapshot:true, docLength:11, timestamp:stamp(1010), monoNs:10e6 },
        { schemaVersion:2, sessionId:'clion-1', seq:3, type:'scroll', editor:'jetbrains', relativePath:'main.cpp', scrollYLines:2, scrollXChars:0, timestamp:stamp(1200), monoNs:200e6 },
        { schemaVersion:2, sessionId:'clion-1', seq:4, type:'keystroke', editor:'jetbrains', relativePath:'main.cpp', phase:'down', keyChar:'1', timestamp:stamp(1490), monoNs:490e6 },
        { schemaVersion:2, sessionId:'clion-1', seq:5, type:'edit', editor:'jetbrains', relativePath:'main.cpp', offset:8, oldFragment:'0', newFragment:'1', isSnapshot:false, docLength:11, timestamp:stamp(1500), monoNs:500e6 },
        { schemaVersion:2, sessionId:'clion-1', seq:6, type:'edit', editor:'jetbrains', relativePath:'main.cpp', offset:9, oldFragment:'', newFragment:'2', isSnapshot:false, docLength:12, timestamp:stamp(2500), monoNs:1500e6 },
        { schemaVersion:2, sessionId:'clion-1', seq:7, type:'sessionEnd', editor:'jetbrains', timestamp:stamp(3000), monoNs:2000e6 }
    ]);
    const vscode = encode([
        { schemaVersion:2, sessionId:'vscode-1', seq:1, type:'sessionMeta', editor:'vscode', ideName:'Visual Studio Code', os:'Mac OS X', syncGroupId:syncId, timestamp:stamp(1100), monoNs:0 },
        { schemaVersion:2, sessionId:'vscode-1', seq:2, type:'edit', editor:'vscode', relativePath:'main.cpp', offset:0, oldFragment:'int x = 0;\n', newFragment:'int x = 0;\n', isSnapshot:true, docLength:11, timestamp:stamp(1110), monoNs:10e6 },
        { schemaVersion:2, sessionId:'vscode-1', seq:3, type:'scroll', editor:'vscode', relativePath:'main.cpp', scrollYLines:9, scrollXChars:1, timestamp:stamp(1300), monoNs:200e6 },
        { schemaVersion:2, sessionId:'vscode-1', seq:4, type:'edit', editor:'vscode', relativePath:'main.cpp', offset:8, oldFragment:'0', newFragment:'1', isSnapshot:false, docLength:11, timestamp:stamp(2000), monoNs:900e6 },
        { schemaVersion:2, sessionId:'vscode-1', seq:5, type:'sessionEnd', editor:'vscode', timestamp:stamp(2900), monoNs:1800e6 }
    ]);
    const solo = encode([
        { schemaVersion:2, sessionId:'solo-1', seq:1, type:'sessionMeta', editor:'jetbrains', ideName:'CLion', os:'Mac OS X', timestamp:stamp(1250), monoNs:0 },
        { schemaVersion:2, sessionId:'solo-1', seq:2, type:'edit', editor:'jetbrains', relativePath:'solo.cpp', offset:0, oldFragment:'a', newFragment:'a', isSnapshot:true, docLength:1, timestamp:stamp(1260), monoNs:10e6 }
    ]);

    // Synced sessions interleave strictly by timestamp, regardless of input order.
    const events = readLogs([vscode, clion]);
    assert.deepEqual(events.map(e => `${e.sid}:${e.seq}`), [
        'clion-1:1', 'clion-1:2', 'vscode-1:1', 'vscode-1:2',
        'clion-1:3', 'vscode-1:3', 'clion-1:4', 'clion-1:5',
        'vscode-1:4', 'clion-1:6', 'vscode-1:5', 'clion-1:7'
    ]);
    assert.equal(events[0].meta.editor, 'jetbrains');
    assert.equal(events[0].meta.syncGroup, syncId);
    assert.equal(events[2].meta.editor, 'vscode');
    assert.equal(events[2].meta.syncGroup, syncId);
    assert.ok(events.every(e => e.syncGroup === syncId));
    assert.ok(events.every((e, i) => i === 0 || e.t >= events[i - 1].t));

    // Duplicate mirror + session still deduplicates cleanly; conflicting syncGroupId throws.
    assert.equal(readLogs([vscode, clion, vscode]).length, events.length);
    const badSync = encode([
        { schemaVersion:2, sessionId:'vscode-1', seq:1, type:'sessionMeta', editor:'vscode', ideName:'Visual Studio Code', os:'Mac OS X', syncGroupId:'other-group', timestamp:stamp(1100), monoNs:0 }
    ]);
    assert.throws(() => readLogs([vscode, badSync]), /номером|sequence number/);

    // Non-synced session starting at 1250 is NOT interleaved into the synced cluster starting at 1000.
    const withSolo = readLogs([vscode, solo, clion]);
    assert.deepEqual(withSolo.slice(-2).map(e => e.sid), ['solo-1', 'solo-1']);

    // Training dataset export reconstructs interleaved edits & isolated viewports without leaking keys.
    const training = (await readExport([vscode, clion])).trim().split('\n').map(l => JSON.parse(l));
    assert.equal(training.length, 3);
    assert.deepEqual(training.map(r => [r.sessionId, r.seq, r.prefix, r.newFragment, r.viewport?.scrollYLines, r.recentKeystrokes.length]), [
        ['clion-1', 5, 'int x = ', '1', 2, 1],
        ['vscode-1', 4, 'int x = ', '1', 9, 0],
        ['clion-1', 6, 'int x = 1', '2', 2, 0]
    ]);
});
