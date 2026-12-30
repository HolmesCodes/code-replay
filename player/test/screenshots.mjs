import { chromium } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

// Use only the bundled demo, at a fixed size, with no browser UI or private workspace details.
const dir = resolve('docs/marketplace');
await mkdir(dir, { recursive:true });
const browser = await chromium.launch({ channel:'chrome', headless:true });
try {
    const page = await browser.newPage({ locale:'en-US', viewport:{ width:1280, height:800 }, deviceScaleFactor:1 });
    await page.goto(pathToFileURL(resolve('player.html')).href + '#ru');
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator('#project').textContent(), 'Range queries');
    const shot = async name => {
        await page.mouse.move(0, 0);
        await page.screenshot({path:resolve(dir, name + '.png'), animations:'disabled'});
    };
    const seek = async fraction => {
        const track = await page.locator('#seek').boundingBox();
        await page.mouse.click(track.x + fraction * track.width, track.y + 32);
    };
    await seek(0.422);
    await shot('../player');
    await page.click('#locale');
    await shot('01-replay');
    await page.click('#kbToggle');
    await seek(0.81);
    await shot('02-keyboard');
    await page.click('#kbToggle');
    await page.click('#export');
    await page.selectOption('#videoMode','typing');
    await page.fill('#holdEnd', '1');
    await page.locator('#holdEnd').blur();
    await shot('03-export');
    await page.click('#cancel');
    await page.click('#showData');
    await shot('04-data');
    await page.click('#dataDialog .close');
    await page.selectOption('#mode','typing');
    await page.click('#editClips');
    const track = await page.locator('#track').boundingBox();
    async function select(from, to) {
        await page.mouse.move(track.x + from * track.width, track.y + 18);
        await page.mouse.down();
        await page.mouse.move(track.x + to * track.width, track.y + 18, {steps:6});
        await page.mouse.up();
        await page.click('#keepCut');
    }
    await select(0.06, 0.28);
    await select(0.36, 0.63);
    await select(0.72, 0.95);
    assert.equal(await page.locator('#ranges .kept').count(), 3);
    await page.mouse.click(track.x + 0.54 * track.width, track.y + 42);
    await shot('05-trim');
    await page.click('#locale');
    await shot('../trim');
} finally {
    await browser.close();
}
