import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CutList, clipPlan, clipAt, clipPosition, framePlan } from '../clips.mjs';
import { MAX_VIDEO_BYTES, VideoBuffer, VideoSizeError, finishWebm } from '../container.mjs';
import { Replay, readLogs } from '../model.mjs';
import { demoBytes } from '../demo.mjs';

test('cut, keep, undo and redo use source time and leave the input unchanged', () => {
    const edits = new CutList(0, 1000);
    edits.select(650, 400);
    assert.deepEqual(edits.effective, [[400,650]]);
    assert.equal(edits.apply('cut'), true);
    assert.deepEqual(edits.parts, [[0,400],[650,1000]]);
    edits.select(320,480);
    edits.apply();
    assert.deepEqual(edits.parts, [[0,480],[650,1000]]);
    edits.commit(edits.resized(1, 0, 780));
    edits.undo();
    assert.deepEqual(edits.parts, [[0,480],[650,1000]]);
    edits.redo();
    assert.deepEqual(edits.parts, [[0,480],[780,1000]]);
    edits.select(0,1000);
    assert.equal(edits.apply('cut'), false);
    edits.clear();
    assert.equal(edits.active, false);
    edits.undo();
    assert.deepEqual(edits.parts, [[0,480],[780,1000]]);
    assert.deepEqual(edits.full, [[0,1000]]);
});

test('preview jumps to the first kept frame at a seam, including a cut between days', () => {
    const data = demoBytes();
    const before = data.slice();
    const replay = new Replay(readLogs([data]));
    const cuts = new CutList(replay.events[0].t,replay.events.at(-1).t);
    const picks = [3,20,131,160].map(i => replay.events[replay.changes[i]].t);
    cuts.select(picks[0],picks[1]);
    cuts.apply();
    cuts.select(picks[2],picks[3]);
    cuts.apply();
    for (const mode of ['real','typing','trim','real']) {
        replay.configure('', mode);
        const plan = clipPlan(replay, cuts);
        assert.equal(plan.parts.length, 2);
        const [first, second] = plan.parts;
        const seam = first.clipEnd - first.clipStart;
        assert.equal(clipAt(plan, seam).time, second.clipStart);
        assert.equal(clipPosition(plan, first.clipEnd + 1), seam);
        assert.equal(clipAt(plan, plan.duration).time, second.clipEnd);
        const sample = framePlan(plan,300,10,0.5,0,30);
        for (let i=0; i<300; i++) {
            const {time,firstEvent,lastEvent} = sample(i);
            assert.ok(time <= first.clipEnd || time >= second.clipStart);
            assert.ok(firstEvent <= lastEvent);
        }
        assert.equal(sample(299).time,second.clipEnd);
        assert.equal(sample(0).time,first.clipStart);
    }
    assert.deepEqual(data, before);
});

test('short clips never vanish between timelapse frames', () => {
    const plan = {duration:100001, parts:[
        {clipStart:0,clipEnd:50000,offset:0},
        {clipStart:60000,clipEnd:60001,offset:50000},
        {clipStart:65000,clipEnd:115000,offset:50001}
    ]};
    const sample = framePlan(plan,10,1,0,0,10);
    const frames = Array.from({length:10},(_,i) => sample(i).time);
    assert.ok(frames.includes(60001));
    assert.deepEqual([...frames].sort((a,b) => a-b),frames);
    assert.throws(() => framePlan(plan,2,1,0,0,2),RangeError);
});

test('WebM duration patch never touches the same bytes in SeekHead', () => {
    const bytes = Uint8Array.from([
        0x1a,0x45,0xdf,0xa3,0x80,
        0x18,0x53,0x80,0x67,0xff,
        0x11,0x4d,0x9b,0x74,0x8b, 0x44,0x89,0x88, 1,2,3,4,5,6,7,8,
        0x15,0x49,0xa9,0x66,0x8b, 0x44,0x89,0x88, 0,0,0,0,0,0,0,0
    ]);
    const before = bytes.slice(0,-8);
    finishWebm(bytes.buffer, 2000);
    assert.deepEqual(bytes.slice(0,-8),before);
    assert.equal(new DataView(bytes.buffer).getFloat64(bytes.length-8),2000);
    assert.throws(() => finishWebm(before.buffer, 100));
    assert.throws(() => finishWebm(new Uint8Array(30).buffer, 100));
});

test('video pages support header rewrites, cross-page offsets and hard size limits', async () => {
    const file = new VideoBuffer();
    const source = new Uint8Array(1024 * 1024 + 128).fill(1);
    file.write(source,0);
    file.write(new Uint8Array([9,8,7]), 8);
    file.write(new Uint8Array([2,3]), 1024 * 1024 - 1);
    source.set([9,8,7],8);
    source.set([2,3],1024 * 1024 - 1);
    const blob = await file.finish('mp4',1000);
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),source);
    assert.throws(() => file.write(source,MAX_VIDEO_BYTES), VideoSizeError);
});
