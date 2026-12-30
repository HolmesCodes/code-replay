import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { mkdir, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { demoBytes } from '../demo.mjs';

const dir = resolve('build/preview');
await mkdir(dir, { recursive:true });
const browser = await chromium.launch({ channel:'chrome', headless:true });
const errors = [], external = [];
try {
    const page = await browser.newPage({ locale:'ru-RU', viewport:{ width:1360, height:840 }, deviceScaleFactor:1 });
    page.on('pageerror', e => { errors.push(e); console.error(e); });
    page.on('console', m => { if (m.type() === 'error') console.error(m.text()); });
    page.on('request', req => { if (/^https?:/.test(req.url())) external.push(req.url()); });
    page.setDefaultTimeout(7500);
    await page.goto(pathToFileURL(resolve('player.html')).href);
    const text = id => page.locator('#' + id).textContent();
    const shot = name => page.screenshot({path:dir + '/' + name + '.png'});
    await page.evaluate(() => document.fonts.ready);
    await shot('player');
    assert.equal(await text('project'), 'Range queries');
    assert.equal(await page.locator('#day option').count(), 3);
    await page.click('#locale');
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    assert.equal(await text('export'), 'Export video');
    const untranslated = await page.evaluate(() => Array.from(
        document.querySelectorAll('body *:not(script,style,svg,svg *)')).flatMap(el => [
        ...[...el.childNodes].filter(n => n.nodeType === 3).map(n => n.nodeValue),
        el.getAttribute('aria-label'), el.title
    ]).filter(s => typeof s === 'string' && /[А-Яа-яЁё]/.test(s) && !s.includes('Переключить на русский')));
    assert.deepEqual(untranslated, []);
    await page.click('#locale');
    assert.equal(await text('export'), 'Экспорт видео');
    const timeline = await page.locator('#seek').boundingBox();
    async function scrub(ratio) {
        const {x,y,width} = timeline;
        await page.mouse.move(x, y + 35);
        await page.mouse.down();
        await page.mouse.move(x + width * ratio, y + 35, {steps:12});
        await page.mouse.up();
        assert.ok(Math.abs((await page.locator('#seek').inputValue()) / 1e6 - ratio) < 0.002);
    }
    await scrub(0.82);
    assert.match(await page.locator('nav [aria-current=true]').textContent(), /prefix.hpp/);
    await shot('seek');
    await scrub(0.2);
    assert.match(await page.locator('nav [aria-current=true]').textContent(), /main.cpp/);
    await page.click('#next');
    const before = await text('stat');
    await page.click('#back');
    assert.notEqual(await text('stat'), before);
    await page.click('#play');
    await page.waitForFunction(old => document.getElementById('stat').textContent !== old, await text('stat'));
    await page.keyboard.press('Space');
    assert.equal(await page.locator('#play').getAttribute('aria-label'), 'Воспроизвести');
    await page.click('#wall');
    await page.fill('#jumpTime','19:42:03.125');
    await page.click('#jumpGo');
    assert.match(await text('wall'), /19:42:03.125/);
    await page.selectOption('#mode','real');
    await page.selectOption('#day', {index:2});
    assert.match(await text('wall'), /13/);
    const counts = async () => (await text('stat')).match(/\d+/g).map(Number);
    const [dayStart, dayTotal] = await counts();
    assert.equal(dayStart, 0);
    assert.ok(dayTotal > 1 && dayTotal < 177);
    await page.click('#next');
    assert.deepEqual(await counts(), [1, dayTotal]);
    await page.keyboard.press('End');
    assert.deepEqual(await counts(), [dayTotal, dayTotal]);
    await page.keyboard.press('ArrowLeft');
    assert.deepEqual(await counts(), [dayTotal - 1, dayTotal]);
    await page.keyboard.press('ArrowRight');
    assert.deepEqual(await counts(), [dayTotal, dayTotal]);
    await page.selectOption('#mode','typing');
    await page.selectOption('#day', '');
    await page.click('#settings');
    await page.selectOption('#theme', 'paper');
    await page.selectOption('#keyDisplay', 'keyboard');
    await page.selectOption('#keyboardPos', 'dock');
    await page.click('#prefs .primary');
    await shot('light');
    await page.click('#settings');
    await page.selectOption('#theme','midnight');
    await page.selectOption('#keyboardPos', 'overlay-right');
    await page.click('#prefs .primary');
    await shot('kb-overlay-right');
    await page.click('#settings');
    await page.selectOption('#keyboardPos', 'dock');
    await page.click('#prefs .primary');
    await shot('kb-dock');
    // Toggle keyboard off via header button and verify
    await page.click('#kbToggle');
    assert.equal(await page.locator('#kbToggle').getAttribute('aria-pressed'), 'false');
    await page.setViewportSize({width:390,height:780});
    await shot('mobile');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    await page.setViewportSize({width:1360,height:840});
    await page.click('#showData');
    assert.ok((await page.locator('#statistics .statCard').count()) >= 6);
    await shot('ai-dataset');
    const download = async (control, name) => {
        const done = page.waitForEvent('download', {timeout:120000});
        await page.click(control);
        const result = await Promise.race([done,
            page.locator('#error:not(:empty)').waitFor({timeout:120000}).then(async () => { throw Error(await text('error')); })]);
        await result.saveAs(dir + '/' + name);
    };
    await download('#downloadMl', 'ml-dataset.jsonl');
    await page.click('#dataDialog .close');
    await scrub(0.15);
    await page.click('#markIn');
    await scrub(0.85);
    await page.click('#markOut');
    assert.equal(await page.locator('#trimLabel').isVisible(), true);
    const bounds = await text('trimLabel');
    await page.selectOption('#mode','real');
    assert.notEqual(await text('trimLabel'), bounds);
    await page.selectOption('#mode','typing');
    assert.equal(await text('trimLabel'), bounds);
    await page.click('#export');
    await page.selectOption('#lengthMode','original');
    assert.equal(await page.locator('#holdEnd').isVisible(), false);
    await page.selectOption('#lengthMode','target');
    await page.click('#cancel');
    await page.click('#clearTrim');
    assert.equal(await page.locator('#trimLabel').isVisible(), false);
    await page.click('#export');
    await page.selectOption('#videoKeyDisplay', 'keyboard');
    await page.selectOption('#videoKeyboardPos', 'dock');
    await shot('export');
    await page.click('#share summary');
    await download('#html', 'embedded.html');
    await page.click('#share summary');
    await download('#render','demo.mp4');
    console.log('MP4 saved');
    await page.click('#export');
    await page.selectOption('#format','webm');
    await page.selectOption('#resolution','1280x720');
    await download('#render','demo.webm');
    console.log('WebM saved');
    for (const [file, width, codec] of [['demo.mp4',1920,'h264'], ['demo.webm',1280,'vp9']]) {
        const probe = spawnSync('ffprobe', ['-loglevel','error','-count_frames','-select_streams','v:0',
            '-show_entries','stream=codec_name,width,height,avg_frame_rate,nb_read_frames:format=duration',
            '-of','json',dir + '/' + file], { encoding:'utf8' });
        if (probe.error?.code === 'ENOENT') continue;
        assert.equal(probe.status, 0, probe.stderr);
        const info = JSON.parse(probe.stdout);
        assert.equal(Number(info.format.duration), 10);
        assert.equal(info.streams[0].width, width);
        assert.ok(info.streams[0].codec_name === codec || (codec === 'vp9' && info.streams[0].codec_name === 'vp8'));
        assert.equal(info.streams[0].nb_read_frames, '300');
        console.log(file, info.format.duration, info.streams[0]);
    }
    await page.goto(pathToFileURL(dir + '/embedded.html').href);
    assert.equal(await text('project'), 'Range queries');
    assert.equal(await page.locator('#demoTag').isVisible(), false);
    await page.setInputFiles('#files', {name:'invalid.jsonl',mimeType:'application/json',buffer:Buffer.from('bad')});
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('JSON'));
    const bytes = demoBytes();
    await page.setInputFiles('#files', { name:'input.recording.jsonl.gz', mimeType:'application/gzip',
        buffer:Buffer.concat([gzipSync(bytes.subarray(0,1234)),gzipSync(bytes.subarray(1234))]) });
    await page.waitForFunction(() => document.querySelector('#toast').hidden);
    assert.equal(await text('project'), 'Range queries');
    await page.click('#export');
    await page.selectOption('#videoMode','trim');
    await page.click('#render');
    await page.click('#cancel');
    await page.waitForFunction(() => document.getElementById('error').textContent.includes('остановлен'));
    await page.click('#cancel');
    await page.keyboard.press('End');
    assert.equal(await page.locator('#seek').inputValue(), '1000000');
    await page.keyboard.press('Home');
    assert.equal(await page.locator('#seek').inputValue(), '0');
    const fixtures = await Promise.all(['2.1.0','2.2.0'].map(async v => Buffer.from(
        await readFile('src/test/resources/compatibility/recorder-' + v + '.gz.b64', 'utf8'), 'base64')));
    await page.setInputFiles('#files', { name:'live.jsonl.gz', mimeType:'application/gzip',
        buffer:fixtures[0].subarray(0, 457 + 442) });
    await page.waitForSelector('#unfinishedTag');
    assert.equal(await page.isVisible('#recovery'), false);
    assert.equal(await page.isVisible('#recoveredTag'), false);
    await page.setInputFiles('#files', { name:'demo.jsonl', mimeType:'application/json', buffer:Buffer.from(bytes) });
    await page.waitForSelector('#unfinishedTag', {state:'hidden'});
    const clipped = { name:'partial.jsonl.gz', mimeType:'application/gzip',
        buffer:Buffer.concat(fixtures).subarray(0, -2) };
    await page.setInputFiles('#files', clipped);
    await page.waitForSelector('#recovery[open]');
    await shot('recovery');
    await page.keyboard.press('Escape');
    assert.equal(await text('project'), 'Range queries');
    await page.setInputFiles('#files', clipped);
    await page.click('#recover');
    assert.equal(await text('project'), 'Synthetic example');
    assert.equal(await page.isVisible('#recoveredTag'), true);
    await page.keyboard.press('End');
    assert.deepEqual(await counts(), [2, 2]);
    await page.click('#showData');
    await download('#downloadRaw', 'recovered.jsonl');
    const restored = (await readFile(dir + '/recovered.jsonl', 'utf8')).trim().split('\n').map(s => JSON.parse(s));
    assert.equal(restored.length, 15);
    assert.equal(restored.at(-1).seq, 7);
    await page.click('#dataDialog .close');
    await page.click('#export');
    if (!await page.isVisible('#html')) await page.click('#share summary');
    await download('#html', 'partial.html');
    await page.goto(pathToFileURL(dir + '/partial.html').href);
    assert.equal(await page.isVisible('#recoveredTag'), true);
    assert.equal(await page.isVisible('#recovery'), false);
    await page.setInputFiles('#files', { ...clipped, buffer:Buffer.concat(fixtures) });
    await page.waitForSelector('#recoveredTag', {state:'hidden'});
    await page.keyboard.press('End');
    assert.deepEqual(await counts(), [2, 2]);
    console.log('Legacy sessions, recovery, cancellation and re-export passed.');
    if (process.env.REPLAY_LOG) {
        await page.setInputFiles('#files', process.env.REPLAY_LOG);
        await page.waitForFunction(() => document.getElementById('project').textContent === 'benchmark');
        await page.keyboard.press('End');
        await shot('benchmark');
        await page.keyboard.press('Home');
        assert.equal(await page.locator('#seek').inputValue(), '0');
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log('Browser smoke tests passed. No external requests.');
} finally {
    await browser.close();
}
