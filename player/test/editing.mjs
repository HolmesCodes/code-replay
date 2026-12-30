// Real pointer events, not calls to the editor model. The recordings here are synthetic.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const dir = resolve('build/preview');
await mkdir(dir, {recursive:true});
const browser = await chromium.launch({channel:'chrome', headless:true});
const url = pathToFileURL(resolve('player.html')).href;
const faults = [];
const page = await browser.newPage({offline:true, locale:'ru-RU', viewport:{width:1280, height:720}});
page.on('pageerror', e => faults.push(e.message));
page.on('request', r => { if (/^https?:/.test(r.url())) faults.push(r.url()); });
page.setDefaultTimeout(7500);
const parts = () => page.locator('#ranges .kept').count();
const label = () => page.textContent('#trimLabel');
const click = selector => page.click(selector);
const handle = '.handle[data-index="0"][data-edge="1"]';

async function drag(from, to, row = 19) {
    const {x,y,width} = await page.locator('#track').boundingBox();
    await page.mouse.move(x + width * from, y + row);
    await page.mouse.down();
    await page.mouse.move(x + width * to, y + row, {steps:11});
    await page.mouse.up();
}
async function download(button, name) {
    const done = page.waitForEvent('download', {timeout:30000});
    await click(button);
    const file = await Promise.race([done,
        page.locator('#error:not(:empty)').waitFor({timeout:30000}).then(async () => { throw Error(await page.textContent('#error')); })]);
    const path = resolve(dir, name);
    await file.saveAs(path);
    return path;
}
async function inView(selector) {
    const rect = await page.locator(selector).boundingBox();
    const {width,height} = page.viewportSize();
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width + 1 &&
        rect.y >= 0 && rect.y + rect.height <= height + 1, selector + ' clipped at ' + width + '×' + height);
}

try {
    await page.goto(url);
    await page.evaluate(() => document.fonts.ready);
    await page.selectOption('#mode','typing');
    await click('#editClips');
    await drag(0.08,0.28);
    await click('#keepCut');
    await drag(0.88,0.60);
    await click('#keepCut');
    assert.equal(await parts(), 2);
    const initial = await label();
    assert.match(initial, /2 фрагмента/);
    await drag(0.28,0.39);
    assert.equal(await parts(), 2);
    const extended = await label();
    assert.notEqual(extended, initial);
    await page.keyboard.press('Control+z');
    assert.equal(await label(), initial);
    await page.keyboard.press('Control+Shift+z');
    assert.equal(await label(), extended);
    await page.focus(handle);
    await page.keyboard.press('ArrowLeft');
    assert.notEqual(await label(), extended);
    assert.equal(await page.locator(handle).evaluate(el => el === document.activeElement), true);
    await click('#undoCut');
    await drag(0.16,0.22);
    await click('#removeCut');
    assert.equal(await parts(), 3);
    const three = await label();
    await drag(0.1,0.71,40);
    assert.equal(await label(), three);
    await page.mouse.move(0,0);
    await page.screenshot({path:resolve(dir,'montage.png')});
    await click('#zoomIn');
    assert.equal(await page.textContent('#zoomFit'), '2×');
    assert.equal(await page.isVisible('#overview'),true);
    await drag(0.31,0.43);
    assert.ok(await page.isEnabled('#keepCut'));
    await page.keyboard.press('Escape');
    await page.focus('#overview');
    const beforePan = await page.getAttribute('#overview','aria-valuenow');
    await page.keyboard.press('ArrowLeft');
    assert.notEqual(await page.getAttribute('#overview','aria-valuenow'),beforePan);
    await click('#zoomFit');
    assert.equal(await label(),three);
    assert.equal(await parts(),3);
    assert.equal(await page.isVisible('#overview'),false);
    const rightEdge = () => page.locator('#ranges .kept').last().evaluate(el => el.style.left);
    const previousPosition = await rightEdge();
    await page.selectOption('#mode','real');
    assert.notEqual(await rightEdge(), previousPosition);
    await page.selectOption('#mode','typing');
    assert.equal(await label(), three);
    await page.selectOption('#day',{index:2});
    assert.equal(await parts(), 0);
    await page.selectOption('#day','');
    assert.equal(await label(), three);
    await page.selectOption('#speed','32');
    await click('#previewCuts');
    await page.waitForFunction(() => document.querySelector('#play').getAttribute('aria-label') === 'Воспроизвести');
    assert.ok(Math.abs((await page.inputValue('#seek')) / 1e6 - 0.88) < 0.005);
    for (const [width, height] of [[320,568],[390,780],[800,600],[1024,640],[1280,720]]) {
        await page.setViewportSize({width,height});
        for (const selector of ['#editClips','#keepCut','#removeCut','#doneCuts','#play','#export']) await inView(selector);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        await click('#export');
        assert.match(await page.textContent('#summary'), /3 фрагмента/);
        await inView('#render');
        await click('#share summary');
        await inView('#render');
        await click('#share summary');
        await click('#cancel');
    }
    await click('#doneCuts');
    assert.equal(await parts(), 3);
    await click('#clearTrim');
    await page.keyboard.down('Shift');
    await drag(0.08,0.34);
    await page.keyboard.up('Shift');
    assert.equal(await page.isEnabled('#keepCut'), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#trimLabel'), false);
    await page.keyboard.press('Escape');
    assert.equal(await page.isVisible('#cutBar'), false);
    console.log('Mouse, resize, keyboard, day filters, preview and small windows passed');

    const input = [];
    function event(ms,type, fields) {
        input.push(JSON.stringify({type, seq:input.length+1, sessionId:'synthetic', schemaVersion:2,
            timestamp:new Date(1770900000000 + ms).toISOString(), monoNs:ms*1e6, ...fields}));
    }
    event(0,'sessionMeta',{project:'Splice test'});
    for (const [ms,name] of [[0,'first'],[2500,'excluded'],[7000,'last']]) {
        const relativePath = name + '.cpp';
        event(ms,'fileSwitch',{relativePath});
        event(ms,'edit',{relativePath, offset:0,isSnapshot:true,oldFragment:'',newFragment:name});
    }
    event(10000,'sessionEnd',{});
    await page.setInputFiles('#files', {name:'splice.jsonl',mimeType:'application/json',buffer:Buffer.from(input.join('\n'))});
    await page.waitForFunction(() => document.querySelector('#project').textContent === 'Splice test');
    await page.selectOption('#mode','real');
    await click('#editClips');
    await drag(0.2,0.8);
    await click('#removeCut');
    assert.equal(await parts(), 2);
    await click('#doneCuts');
    await page.evaluate(() => {
        // Capture the active filename sent to the video canvas on every encoded frame.
        window.frameNames = [];
        const original = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function(text, ...rest) {
            if (!this.canvas.id && String(text).endsWith('.cpp')) window.frameNames.push(text);
            original.call(this,text,...rest);
        };
        document.body.appendChild(document.createTextNode('do-not-copy-extension-markup'));
    });
    await click('#export');
    await page.selectOption('#resolution','1280x720');
    await page.fill('#seconds','2');
    await page.fill('#holdEnd','0');
    await page.selectOption('#format','mp4');
    const video = await download('#render','splice.mp4');
    const names = await page.evaluate(() => window.frameNames);
    assert.deepEqual(names, [...Array(30).fill('first.cpp'), ...Array(30).fill('last.cpp')]);
    const probe = spawnSync('ffprobe',['-loglevel','error','-count_frames','-select_streams','v:0',
        '-show_entries','stream=nb_read_frames:format=duration','-of','json',video], {encoding:'utf8'});
    if (probe.error?.code !== 'ENOENT') {
        assert.equal(probe.status, 0, probe.stderr);
        const info = JSON.parse(probe.stdout);
        assert.equal(Number(info.format.duration),2);
        assert.equal(Number(info.streams[0].nb_read_frames),60);
    }
    await click('#export');
    await click('#share summary');
    const html = await download('#html','untrimmed.html');
    assert.ok(!(await readFile(html,'utf8')).includes('do-not-copy-extension-markup'));
    await page.goto(pathToFileURL(html).href);
    assert.equal(await page.textContent('#project'),'Splice test');
    assert.match(await page.textContent('#tabs'),/excluded.cpp/);
    console.log('60 frames in two clips. The middle file appears only in the full replay.');

    // A worker that never answers must not prevent cancelling or replace the open recording.
    await page.evaluate(() => {
        window.Worker = class {
            postMessage() { window.waitingForWorker = true; }
            terminate() { window.workerReleased = true; }
        };
    });
    await page.setInputFiles('#files', {name:'large.jsonl',mimeType:'application/json',buffer:Buffer.alloc(270000,32)});
    await page.waitForFunction(() => window.waitingForWorker);
    assert.equal(await page.isVisible('#loading'), true);
    await click('#cancelLoad');
    await page.waitForFunction(() => window.workerReleased);
    assert.equal(await page.isVisible('#loading'), false);
    assert.equal(await page.isEnabled('#open'), true);
    assert.equal(await page.textContent('#project'), 'Splice test');

    await page.evaluate(() => {
        window.VideoEncoder = class {
            static isConfigSupported() { return Promise.resolve({supported:true}); }
            configure() {}
            encode() {}
            flush() {
                window.flushing = true;
                return new Promise(() => {});
            }
            close() { window.encoderClosed = true; }
        };
    });
    await click('#export');
    await page.fill('#seconds','');
    assert.equal(await page.isEnabled('#render'), false);
    await page.fill('#seconds','1');
    await page.selectOption('#resolution','1280x720');
    await click('#render');
    await page.waitForFunction(() => window.flushing);
    await click('#cancel');
    await page.waitForFunction(() => window.encoderClosed && !document.getElementById('render').disabled);
    await click('#cancel');
    console.log('Cancellation releases a stalled worker and an encoder stuck in flush');

    await page.addInitScript(() => {
        Object.defineProperty(window, 'VideoEncoder', {value:undefined});
        window.MediaRecorder = class {
            static isTypeSupported(type) { return type.startsWith('video/webm'); }
            constructor(stream) {
                this.state = 'inactive';
                window.captureTracks = stream.getTracks();
            }
            start() {
                this.state = 'recording';
                queueMicrotask(() => this.onerror({error:Error('simulated recorder failure')}));
            }
            stop() { throw Error('stop failed'); }
        };
    });
    await page.goto(url);
    await click('#export');
    await page.waitForFunction(() => document.getElementById('render').disabled);
    await page.selectOption('#format','webm');
    const canvases = await page.locator('canvas').count();
    await click('#render');
    await page.waitForFunction(() => document.querySelector('#error').textContent.includes('simulated recorder failure'));
    assert.equal(await page.locator('canvas').count(),canvases);
    assert.deepEqual(await page.evaluate(() => window.captureTracks.map(x => x.readyState)),['ended']);
    assert.equal(await page.isEnabled('#render'),true);
    console.log('Missing codec and failed MediaRecorder cleanup passed');
    assert.deepEqual(faults, []);
} catch (error) {
    await page.screenshot({path:resolve(dir,'editing-failed.png')});
    console.error(faults);
    throw error;
} finally {
    await browser.close();
}
