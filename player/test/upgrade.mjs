import { chromium } from 'playwright-core';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { Replay, readLogs } from '../model.mjs';
import { statistics } from '../statistics.mjs';
import { readExport } from './read-export.mjs';
import { slice } from '../text.mjs';

const root = process.argv[2];
const dir = resolve(root, '.code-recordings/sessions');
const logs = readdirSync(dir).sort().map(p => resolve(dir, p));
const mirror = resolve(root, '.code-recordings/files/src/demo.cpp.recording.jsonl.gz');
const bytes = [mirror, ...logs.toReversed()].map(p => readFileSync(p));
const model = new Replay(readLogs(bytes));
assert.equal(model.days.size, 3);
assert.equal(model.events.length, 24);
assert.equal(model.warnings, 0);
const days = [...model.days.keys()];
for (const dayIndex of [2, 0, 1]) {
    const value = dayIndex + 1;
    model.configure(days[dayIndex], 'real');
    assert.equal(model.changes.length, 1);
    assert.equal(slice(model.seek(model.end).files.get('src/demo.cpp').text), '// код 🙂\nint n = ' + value + ';\n');
    assert.equal(slice(model.seek(model.stepIndex(model.end, -1)).files.get('src/demo.cpp').text),
        '// код 🙂\nint n = ' + (value - 1) + ';\n');
}
const rows = text => text.trim().split('\n').map(s => JSON.parse(s));
assert.deepEqual(rows(await readExport(bytes)), rows(readFileSync(resolve(root, 'data/training_examples.jsonl'), 'utf8')));
const expected = JSON.parse(readFileSync(resolve(root, 'data/stats.json'), 'utf8'));
const stats = statistics(model.events);
assert.equal(stats.files, expected.documents);
assert.equal(stats.sessions, expected.sessions);
assert.equal(stats.totalEdits, expected.changes);
assert.deepEqual({...stats.byType}, expected.events);
assert.deepEqual({...stats.byEditKind}, expected.editKinds);
for (const name of ['hold','flight','interDown']) assert.deepEqual(stats[name], expected.keyTiming[name]);

// Exercise the HTML copied from the ZIP, disconnected from any local server or remote resource.
const browser = await chromium.launch({ channel:'chrome', headless:true });
try {
    const page = await browser.newPage({offline:true});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => { if (/^https?:/.test(r.url())) errors.push(r.url()); });
    await page.goto(pathToFileURL(resolve(root, 'player.html')).href + '#en');
    await page.setInputFiles('#files', [mirror, ...logs.toReversed()]);
    await page.waitForFunction(() => document.getElementById('project').textContent === 'Upgrade test', null, {timeout:8000});
    assert.equal(await page.locator('#day option').count(), 4);
    await page.keyboard.press('End');
    assert.equal(await page.textContent('#stat'), '3 edits of 3');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await page.textContent('#stat'), '2 edits of 3');
    assert.equal(await page.isVisible('#recoveredTag'), false);
    assert.deepEqual(errors, []);
} finally {
    await browser.close();
}
