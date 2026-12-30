// Optional stress test. Only use the generated sample or the synthetic JVM test log.
import { chromium } from 'playwright-core';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';

const count = 25000;
const days = process.argv[2] ? 1 : Number(process.env.REPLAY_TEST_DAYS ?? 1);
assert.ok(Number.isInteger(days) && days > 0 && days <= 6);
const total = days * count;
const eventCount = days * (count * 4 + 3);
const temp = await mkdtemp(resolve(tmpdir(), 'replay-large-'));
const name = 'Synthetic stress test';
const inputs = [];

async function sample(day) {
    const source = resolve(temp, 'session-' + day + '.jsonl.gz');
    inputs.unshift(source); // Reverse chronological order exercises out-of-order export pages.
    const pieces = [];
    let seq = 0, batch = '';
    function event(ms, type, fields) {
        batch += JSON.stringify({schemaVersion:2, type, seq:++seq, sessionId:'perf-' + day, monoNs:ms*1e6,
            timestamp:new Date(1762000000000 + day * 86400000 + ms).toISOString(), ...fields}) + '\n';
        if (batch.length > 131072) {
            pieces.push(gzipSync(batch));
            batch = '';
        }
    }
    const document = 'src/demo.cpp';
    event(0,'sessionMeta',{project:name});
    event(0,'edit',{document,language:'C++',isSnapshot:true,offset:0,oldFragment:'',newFragment:''});
    const text = '    for (int i = 0; i < n; ++i) values[i] += i;\n';
    for (let i=0; i<count; i++) {
        const keyChar = text[i%text.length];
        const ms = (i+1)*150;
        event(ms,'keystroke',{document,phase:'down',keyChar});
        event(ms+1,'edit',{document,offset:i,oldFragment:'',newFragment:keyChar,language:'C++',docLength:i+1});
        event(ms+2,'caret',{document,offset:i+1});
        event(ms+60,'keystroke',{document,phase:'up',keyChar,holdMs:60});
    }
    event(count*150+100,'sessionEnd',{});
    pieces.push(gzipSync(batch));
    await writeFile(source, Buffer.concat(pieces));
}

const browser = await chromium.launch({channel:'chrome'});
try {
    if (process.argv[2]) inputs.push(process.argv[2]);
    else for (let i=0; i<days; i++) await sample(i);
    console.log(days, 'session(s),',eventCount,'events');
    const page = await browser.newPage({offline:true,timezoneId:'UTC',viewport:{width:1280,height:720}});
    const faults = [];
    let workers = 0;
    page.on('pageerror', e => faults.push(e.message));
    page.on('worker', () => workers++);
    page.on('request', r => { if (/^https?:/.test(r.url())) faults.push(r.url()); });
    await page.goto(pathToFileURL(resolve('player.html')).href+'#en');
    await page.evaluate(() => {
        window.intervals = [];
        new PerformanceObserver(list => window.intervals.push(...list.getEntries().map(e => e.duration)))
            .observe({entryTypes:['longtask']});
    });
    const start = Date.now();
    await page.setInputFiles('#files', inputs);
    await page.waitForFunction(title => document.querySelector('#project').textContent === title, name);
    console.log('Load including disk input and initial draw', Date.now()-start, 'ms');
    console.log('Long tasks while loading (ms)',await page.evaluate(() => window.intervals.slice()));
    if (days > 1) {
        const firstDay = await page.locator('#day option').nth(1).getAttribute('value');
        assert.equal(await page.locator('#day option').count(), days + 1);
        await page.selectOption('#day',firstDay);
        await page.locator('#play').focus();
        await page.keyboard.press('End');
        assert.equal((await page.textContent('#stat')).replace(/\D/g,''),String(count).repeat(2));
        await page.selectOption('#day','');
        await page.locator('#play').focus();
    }
    const timings = await page.evaluate(() => {
        const results = [];
        const seek = document.getElementById('seek');
        for (let i=1; i<=100; i++) {
            const start = performance.now();
            seek.value = (i*7919 % 100)*10000;
            seek.dispatchEvent(new Event('input'));
            results.push(performance.now()-start);
        }
        return results.sort((a,b) => a-b);
    });
    console.log('Seek and draw, median',timings[49].toFixed(2),'ms, p95',timings[94].toFixed(2),'ms');
    await page.keyboard.press('End');
    assert.equal((await page.textContent('#stat')).replace(/[^\d]/g,''),String(total).repeat(2));
    await page.click('#export');
    await page.selectOption('#lengthMode','original');
    await page.waitForFunction(() => document.getElementById('render').disabled);
    await page.selectOption('#lengthMode','target');
    await page.click('#cancel');
    const open = await page.evaluate(() => {
        const start = performance.now();
        document.getElementById('showData').click();
        return performance.now()-start;
    });
    console.log('Open statistics from the index',open.toFixed(2),'ms');
    assert.equal((await page.textContent('#statistics b')).replace(/\D/g,''),String(eventCount));
    await page.click('#downloadMl');
    await page.click('#dataDialog .close');
    await page.click('#showData');
    for (const [button,expected] of [['#downloadRaw',eventCount],['#downloadMl',total]]) {
        const start = Date.now();
        const ready = page.waitForEvent('download',{timeout:120000});
        await page.click(button);
        const file = await ready;
        const path = await file.path();
        const ms = Date.now()-start;
        let lines = 0, last;
        const stream = createInterface({input:createReadStream(path)});
        for await (const line of stream) {
            const row = JSON.parse(line);
            if (!process.argv[2]) {
                assert.equal(row.sessionId,'perf-' + Math.floor(lines / (expected / days)));
                if (expected === total) assert.equal(row.offset, lines % count);
                else assert.equal(row.seq,lines % (count*4+3) + 1);
            }
            lines++;
            last = line;
        }
        assert.equal(lines,expected);
        const row = JSON.parse(last);
        if (expected === total) assert.equal(row.offset,count-1);
        else assert.equal(row.type,'sessionEnd');
        console.log(button,lines,'records,', (await stat(path)).size, 'bytes in',ms,'ms');
        await file.delete();
    }
    assert.ok(workers >= 4);
    assert.deepEqual(faults,[]);
    console.log('Local workers',workers,'UI tasks above 50ms (includes the loop of 100 seeks)',
        await page.evaluate(() => window.intervals.map(Math.round)));
} finally {
    await browser.close();
    await rm(temp,{recursive:true,force:true});
}
