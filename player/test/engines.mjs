// Optional release checks. Install Playwright's Firefox and WebKit builds and a local Chrome first.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, firefox, webkit } from 'playwright-core';
import { demoBytes } from '../demo.mjs';

const dir = resolve('build/preview');
await mkdir(dir, {recursive:true});
const sample = Buffer.from(await readFile('src/test/resources/compatibility/recorder-2.2.0.gz.b64', 'utf8'), 'base64');

async function check(engine, fallback = false) {
    const browser = await engine.launch(fallback ? {channel:'chrome'} : {});
    const name = fallback ? 'chrome-mediarecorder' : engine.name();
    try {
        const page = await browser.newPage({offline:true, viewport:{width:1280, height:800}});
        const problems = [];
        page.on('pageerror', e => problems.push(e.message));
        page.on('request', r => { if (/^https?:/.test(r.url())) problems.push(r.url()); });
        if (fallback) await page.addInitScript(() => Object.defineProperty(window, 'VideoEncoder', { value:undefined }));
        await page.goto(pathToFileURL(resolve('player.html')).href + '#en');
        await page.evaluate(() => document.fonts.ready);
        assert.equal(await page.textContent('#project'), 'Range queries');
        await page.selectOption('#mode', 'typing');
        const track = await page.locator('#seek').boundingBox();
        for (const [fraction, button] of [[0.15, '#markIn'], [0.85, '#markOut']]) {
            await page.mouse.click(track.x + track.width * fraction, track.y + 32);
            assert.ok(Math.abs((await page.inputValue('#seek')) / 1e6 - fraction) < 0.003);
            await page.click(button);
        }
        assert.equal(await page.isVisible('#trimLabel'), true);
        await page.click('#export');
        await page.fill('#seconds', '2');
        await page.selectOption('#resolution', '1280x720');
        if (fallback) await page.selectOption('#format', 'webm');
        const pending = page.waitForEvent('download', {timeout:60000});
        await page.click('#render');
        const download = await Promise.race([pending, page.locator('#error:not(:empty)').waitFor().then(async () => {
            throw Error(name + ' ' + await page.textContent('#error'));
        })]);
        const path = resolve(dir, name + (fallback ? '.webm' : '.mp4'));
        await download.saveAs(path);
        const info = JSON.parse(execFileSync('ffprobe', ['-loglevel','error','-count_frames','-select_streams','v:0',
            '-show_entries','stream=codec_name,width,height,nb_read_frames:format=duration','-of','json',path]));
        const video = info.streams[0];
        assert.equal(video.width, 1280);
        assert.equal(video.height, 720);
        if (fallback) {
            assert.match(await page.textContent('#toast'), /approximate duration/);
            assert.ok(Number(video.nb_read_frames) > 0);
        } else {
            assert.equal(video.codec_name, 'h264');
            assert.equal(Number(info.format.duration), 2);
            assert.equal(Number(video.nb_read_frames), 60);
        }
        await page.setInputFiles('#files', { name:'partial.jsonl.gz', mimeType:'application/gzip', buffer:sample.subarray(0,-2) });
        await page.click('#recover', {timeout:5000});
        assert.equal(await page.isVisible('#recoveredTag'), true);
        await page.keyboard.press('End');
        assert.equal(await page.textContent('#stat'), '1 edit of 1');
        // A complete session and its mirror should trigger the local worker and yield one timeline.
        const demo = Buffer.from(demoBytes());
        assert.ok(demo.length * 2 > 256 * 1024);
        await page.setInputFiles('#files', ['session','mirror'].map(file => ({
            name:file+'.jsonl', mimeType:'application/json', buffer:demo
        })));
        await page.waitForFunction(() => document.getElementById('project').textContent === 'Range queries');
        assert.equal(await page.isVisible('#recoveredTag'), false);
        assert.equal(await page.isVisible('#loading'), false);
        await page.click('#editClips');
        await page.click('#zoomIn');
        assert.equal(await page.isVisible('#overview'), true);
        await page.click('#zoomFit');
        await page.click('#doneCuts');
        await page.click('#showData');
        const ready = page.waitForEvent('download');
        await page.click('#downloadMl');
        const data = await ready;
        const lines = (await readFile(await data.path(), 'utf8')).trim().split('\n');
        const original = demo.toString('utf8').trim().split('\n').map(line => JSON.parse(line));
        const edits = original.filter(e => e.type === 'edit' && !e.isSnapshot);
        assert.equal(lines.length, edits.length);
        for (const [i, line] of lines.entries()) {
            const row = JSON.parse(line);
            assert.equal(row.sessionId, edits[i].sessionId);
            assert.equal(row.seq, edits[i].seq);
            assert.equal(row.newFragment, edits[i].newFragment);
        }
        await data.delete();
        assert.deepEqual(problems, []);
        console.log(name, browser.version(), video.codec_name, video.nb_read_frames, 'frames, offline replay, recovery, zoom and', lines.length, 'deduplicated edits passed');
    } finally {
        await browser.close();
    }
}

for (const engine of [chromium, firefox, webkit]) await check(engine, engine === chromium);
