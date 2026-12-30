import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';

const file = path => readFile(path, 'utf8');
const parts = ['# Third-party notices', 'The offline player bundles minified code from the following packages.'];
for (const name of ['pako', 'mp4-muxer', 'webm-muxer', '@fontsource/jetbrains-mono']) {
    const { version } = JSON.parse(await file('node_modules/' + name + '/package.json'));
    parts.push('## ' + name + ' ' + version, (await file('node_modules/' + name + '/LICENSE')).trim());
    if (name === 'pako') {
        const source = await file('node_modules/pako/lib/zlib/inflate.js');
        const notice = source.match(/^\/\/ \(C\)[^\n]+(?:\n\/\/[^\n]*)+/m)?.[0];
        if (!notice?.includes('This notice may not be removed')) throw Error('Review the pako notice');
        parts.push(notice);
    }
}
const notices = parts.join('\n\n') + '\n';
await writeFile('THIRD_PARTY_NOTICES.md', notices);

const icon = (await file('src/main/resources/META-INF/pluginIcon_dark.svg')).trim()
    .replace('<svg ', '<svg class="mark" aria-hidden="true" ').replace('stroke="#6CE2C4"', 'stroke="currentColor"');
const page = (await file('player/template.html')).replace('<!--ICON-->', () => icon);
const shell = page.replace('<!--RECORDINGS-->', '<!--ARCHIVE-->');
const options = {bundle:true, minify:true, write:false,
    supported:{'template-literal':false, 'inline-script':false},
    target:['chrome110','firefox115','safari16.4'], charset:'utf8', legalComments:'inline'};
const worker = await build({...options, entryPoints:['player/log-worker.mjs']});
const bundle = await build({...options, entryPoints:['player/app.mjs'],
    define:{REPLAY_SHELL:JSON.stringify(shell), LOG_WORKER:JSON.stringify(worker.outputFiles[0].text)}});
const fontDir = 'node_modules/@fontsource/jetbrains-mono/';
let css = await file(fontDir + '400.css') + await file(fontDir + '600.css');
for (const [, path] of css.matchAll(/url\(\.\/(files\/[a-z0-9.-]+)\)/g)) {
    const bytes = await readFile(fontDir + path);
    css = css.replace('./' + path, 'data:font/woff2;base64,' + bytes.toString('base64'));
}
css += await file('player/style.css');
const script = '/*\n' + await file('LICENSE') + '\n' + notices + '*/\n' + bundle.outputFiles[0].text;
const safe = script.replace(/<\/script/gi, match => '<\\/' + match.slice(2));
await writeFile('player.html', page.replace('/* STYLES */', () => css).replace('/* SCRIPT */', () => safe));

// Gradle verifies the generated player without requiring Node.js in an IDE or source-only build.
const inputs = (await readdir('player')).filter(name => /\.(html|mjs|css)$/.test(name)).map(name => 'player/' + name);
inputs.push('LICENSE', 'package-lock.json', 'src/main/resources/META-INF/pluginIcon_dark.svg', 'player.html', 'THIRD_PARTY_NOTICES.md');
const hashes = [];
for (const name of inputs.sort()) hashes.push(createHash('sha256').update(await readFile(name)).digest('hex') + '  ' + name);
await writeFile('player/manifest.sha256', hashes.join('\n') + '\n');
