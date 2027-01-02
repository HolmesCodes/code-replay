import { language, registerTemplate, setLanguage, tr, kindLabel, plural } from './i18n.mjs';
import { Replay, readLogs, formatTime, clamp, dayId } from './model.mjs';
import { demoBytes } from './demo.mjs';
import { paint, clockText, position, caretAlpha } from './render.mjs';
import { drawKeyboard, keyboardLayout } from './keyboard.mjs';
import { download } from './export.mjs';
import { bindExportDialog, emptyClip } from './export-dialog.mjs';
import { bindDataDialog } from './data-dialog.mjs';
import { clipAt, clipPosition } from './clips.mjs';
import { TimelineEditor } from './timeline.mjs';
import { recoveryInfo } from './gzip.mjs';
import { parseRecording } from './background.mjs';
import { statistics } from './statistics.mjs';

const $ = id => document.getElementById(id);
let embedded = $('data').textContent.trim();
const embeddedPartial = document.documentElement.dataset.partial === 'true';
delete document.documentElement.dataset.partial;
$('data').textContent = '';
// The publisher's template and this script are the only markup included in a saved replay.
const playerCode = document.currentScript.textContent;
const stylesheet = $('sheet').textContent;
registerTemplate();
const explicitLocale = location.hash.slice(1);
setLanguage(['ru','en'].includes(explicitLocale) ? explicitLocale :
    document.documentElement.dataset.language || (navigator.language.startsWith('ru') ? 'ru' : 'en'));
const icons = {
    cut:'M8 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M8 18a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0M7 10l14 11M7 16 21 3',
    undo:'M9 5 3 11l6 6M4 11h10a7 7 0 0 1 7 7', redo:'m15 5 6 6-6 6M20 11H10a7 7 0 0 0-7 7',
    folder:'M3 19V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v3H6L3 19h16l3-8h-2',
    dataset:'M4 6c0 1.66 3.58 3 8 3s8-1.34 8-3-3.58-3-8-3-8 1.34-8 3m0 6c0 1.66 3.58 3 8 3s8-1.34 8-3M4 6v12c0 1.66 3.58 3 8 3s8-1.34 8-3V6',
    settings:'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h5m4 0h9M12 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0m6 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0m-6 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    keyboard:'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zm3 3h1m3 0h1m3 0h1m3 0h1M6 13h1m3 0h1m3 0h1m3 0h1M8 16h8',
    export:'M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
    previous:'M5 5v14M19 5 9 12l10 7z', next:'M19 5v14M5 5l10 7-10 7z',
    full:'M3 9V4h5m8 0h5v5M3 15v5h5m8 0h5v-5', close:'M6 6l12 12M18 6 6 18',
    calendar:'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2m3-2v4m8-4v4M3 10h18',
    play:'M7 4l13 8-13 8z', pause:'M7 5h3v14H7zM14 5h3v14h-3z'
};
function icon(name) {
    const fill = ['play','pause','next','previous'].includes(name) ? 'currentColor' : 'none';
    return '<svg viewBox="0 0 24 24" fill="' + fill + '" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="' + icons[name] + '"/></svg>';
}
for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = icon(el.dataset.icon);

let replay, sources, playing = false, time = 0, index = 0, last = 0, raf, pinned, manual, view;
let messageTimer, lastTab, lastFrame, lastScrollKey = '', lastKbKey = '';
let prevNonKbDisplay = 'badge';
let playbackPart = null, lastCaretOpacity = 1;
const trim = new TimelineEditor({play, pause, seek, toast, redraw:drawTimeline, time:() => time, playing:() => playing});
const tabs = new Map();
const dates = Object.fromEntries(['ru','en'].map(lang =>
    [lang, new Intl.DateTimeFormat(lang, {day:'2-digit', month:'short', year:'numeric'})]));
const localClock = new Intl.DateTimeFormat('en-GB', {hourCycle:'h23', hour:'2-digit', minute:'2-digit', second:'2-digit'});
const fileName = path => path.split(/[\\/]/).pop();
function ideLabel(meta, editor) {
    const name = meta?.ide || '';
    if (/^visual studio code$/i.test(name)) return 'VS Code';
    if (name) return name;
    const kind = meta?.editor || editor;
    if (kind === 'vscode') return 'VS Code';
    if (kind === 'jetbrains') return 'JetBrains';
    return '';
}
const number = (id, fallback, min, max) => clamp(Number($(id).value) || fallback, min, max);
const shortMode = () => number('gap', 1.5, 0.1, 60) * 1000;

function toast(text, duration = 5000) {
    clearTimeout(messageTimer);
    $('toast').textContent = text;
    $('toast').hidden = false;
    messageTimer = setTimeout(() => $('toast').hidden = true, duration);
}

function options() {
    return {
        theme: $('theme').value,
        font: $('font').value,
        fontSize: number('fontSize', 17, 10, 42),
        lineSpacing: +$('lineSpacing').value,
        showLines: $('lines').checked,
        scrollbars: $('scrollbars').checked,
        smoothScroll: $('smoothScroll').checked,
        follow: $('follow').checked,
        caret: $('caret').checked,
        keyDisplay: $('keyDisplay').value,
        keyboardPos: $('keyboardPos').value
    };
}

function syncKeyboardUi() {
    const mode = $('keyDisplay').value;
    if (mode !== 'keyboard') prevNonKbDisplay = mode;
    $('keyboardPosRow').hidden = mode !== 'keyboard';
    $('kbToggle').setAttribute('aria-pressed', String(mode === 'keyboard'));
}
syncKeyboardUi();

function context(canvas) {
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const dpr = devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
}

function drawTimeline() {
    const { ctx, w, h } = context($('wave'));
    const style = getComputedStyle(document.documentElement);
    const color = key => style.getPropertyValue('--' + key).trim();
    const bars = color('bars'), quiet = color('edge');
    ctx.clearRect(0, 0, w, h);
    const bins = new Float32Array(Math.max(1, Math.floor(w / 4)));
    const {left,span} = trim;
    const start = replay.editCountAt(replay.indexAt(left) - 1);
    const end = replay.editCountAt(replay.indexAt(left + span));
    for (let k = start; k < end; k++) {
        const i = replay.changes[k];
        const pos = Math.floor(bins.length * trim.ratio(replay.timeAt(i)));
        const weight = 1 + Math.log2(Math.max(1, replay.events[i].text.length + replay.events[i].old.length));
        for (let j = Math.max(0, pos - 3); j <= Math.min(bins.length - 1, pos + 3); j++) {
            bins[j] += weight / (1 + Math.abs(pos - j) * 1.8);
        }
    }
    const peak = bins.reduce((a, b) => Math.max(a, b), 1);
    for (let i = 0; i < bins.length; i++) {
        const height = bins[i] ? Math.round(5 + Math.sqrt(bins[i] / peak) * 27) : 2;
        ctx.fillStyle = bins[i] ? bars : quiet;
        ctx.fillRect(i * 4, 36 - height, 2.5, height);
    }
    ctx.font = '11px Menlo, Consolas, monospace';
    ctx.fillStyle = color('muted');
    const precise = span < 10000;
    const ticks = Math.max(1, Math.min(10, Math.floor(w / (precise ? 126 : 100)), Math.floor(span / (precise ? 100 : 1000))));
    for (let i = 0; i <= ticks; i++) {
        ctx.textAlign = !i ? 'left' : i === ticks ? 'right' : 'center';
        ctx.fillText(formatTime(left + i * span / ticks, precise), i * w / ticks, h - 5);
    }
    for (const [first] of replay.days.values()) {
        if (first <= replay.start || first >= replay.end) continue;
        ctx.fillStyle = color('day');
        ctx.fillRect(Math.floor(w * trim.ratio(replay.timeAt(first))), 4, 2, 33);
    }
    $('duration').textContent = formatTime(replay.duration);
    trim.showPosition(time, false);
    trim.update();
}

function draw(force = false) {
    if (!replay) return;
    const state = replay.seek(index);
    const path = pinned || state.active;
    const doc = state.files.get(path);
    const portion = time / replay.duration;
    $('now').textContent = formatTime(time);
    $('seek').value = Math.round(portion * 1e6);
    $('seek').setAttribute('aria-valuetext', formatTime(time) + tr(' из ', ' of ') + formatTime(replay.duration));
    trim.showPosition(time, playing);
    const wall = replay.wallTime(time);
    const datePart = window.innerWidth <= 620 ? '' : dates[language].format(wall) + '  ';
    $('wall').textContent = datePart + localClock.format(wall) +
        '.' + String(Math.floor(wall) % 1000).padStart(3, '0');
    const speedVal = +$('speed').value || 1;
    const opts = options();
    const keyMode = pinned ? 'none' : opts.keyDisplay;
    const keyWindow = Math.max(510, 380 * speedVal);
    const showBadge = playing && keyMode === 'badge' && state.keyIndex >= (playbackPart?.firstEvent ?? replay.start) && time - replay.timeAt(state.keyIndex) < keyWindow;
    $('key').hidden = !showBadge;
    if (showBadge) $('key').textContent = state.key.slice(0, 32);

    const activeKeys = keyMode === 'keyboard'
        ? replay.keyboardState(time, Math.max(260, 210 * speedVal), playbackPart?.firstEvent, playbackPart?.lastEvent)
        : null;
    let kbKey = '';
    if (activeKeys && activeKeys.size) {
        const parts = [];
        for (const [id, info] of activeKeys) parts.push(id + ':' + Math.round(info.intensity * 20));
        kbKey = parts.join(',');
    }

    const scrollOverride = (!manual && opts.smoothScroll) ? replay.interpolatedScroll(time, path, playbackPart?.firstEvent, playbackPart?.lastEvent) : null;
    const scrollKey = scrollOverride ? `${scrollOverride.y.toFixed(2)},${scrollOverride.x.toFixed(2)}` : '';
    const idleMs = state.activityIndex >= (playbackPart?.firstEvent ?? replay.start) ? Math.max(0, (time - replay.timeAt(state.activityIndex)) / speedVal) : 1000;
    const caretOpacity = playing ? caretAlpha(idleMs) : 1;

    if (!force && lastFrame === index && scrollKey === lastScrollKey && kbKey === lastKbKey && caretOpacity === lastCaretOpacity) return;
    lastCaretOpacity = caretOpacity;
    lastFrame = index;
    lastScrollKey = scrollKey;
    lastKbKey = kbKey;
    if (lastTab !== path || force) {
        for (const [p, el] of tabs) {
            el.setAttribute('aria-current', String(p === path));
            el.disabled = !state.files.has(p);
        }
        if (lastTab !== path) tabs.get(path)?.scrollIntoView({block:'nearest',inline:'nearest'});
        lastTab = path;
    }
    const { ctx, w, h } = context($('editor'));
    const kbLayout = keyMode === 'keyboard' ? keyboardLayout(w, h, opts.keyboardPos, 0) : null;
    const editorH = kbLayout ? kbLayout.editorH : h;
    view = paint(ctx, w, editorH, doc, { ...opts, manual, scrollOverride, caretOpacity });
    if (kbLayout) {
        drawKeyboard(ctx, w, h, activeKeys, { theme: opts.theme, pos: opts.keyboardPos, bottomInset: 0, os:state.meta?.os });
    }
    $('resetScroll').style.bottom = (kbLayout && opts.keyboardPos === 'dock') ? (kbLayout.dockH + 14) + 'px' : '';
    $('resetScroll').hidden = !manual;
    $('unpin').hidden = !pinned;
    const ide = replay.showIdeTag ? ideLabel(state.meta, replay.events[index]?.editor) : '';
    $('ideTag').hidden = !ide;
    if (ide) $('ideTag').textContent = ide;
    $('lang').textContent = doc?.lang || (path ? fileName(path).split('.').pop() : '');
    const { row, col } = position(doc);
    $('pos').textContent = doc ? tr('Стр. ', 'Ln ') + (row + 1) + tr(', стлб. ', ', Col ') + (col + 1) : '';
    $('kind').textContent = kindLabel(doc?.kind) || '';
    const n = replay.editCountAt(index);
    const label = tr({ one:'правка', few:'правки', many:'правок', other:'правок' }[plural.select(n)], n === 1 ? 'edit' : 'edits');
    $('stat').textContent = n.toLocaleString(language) + ' ' + label + tr(' из ', ' of ') + replay.changes.length.toLocaleString(language);
}

function seek(ms, exactIndex) {
    time = clamp(ms, 0, replay.duration);
    index = exactIndex ?? replay.indexAt(time);
    if (exactIndex == null && index < replay.firstSnapshot && replay.firstSnapshot <= replay.end) {
        index = replay.firstSnapshot;
    }
    if (!playing) trim.showPosition(time, true);
    const reset = !!manual || !!pinned;
    manual = pinned = null;
    draw(reset);
}

function pause() {
    cancelAnimationFrame(raf);
    playing = false;
    playbackPart = null;
    $('play').querySelector('i').innerHTML = icon('play');
    $('play').title = tr('Воспроизвести (Пробел)', 'Play (Space)');
    $('play').setAttribute('aria-label', tr('Воспроизвести', 'Play'));
    if (replay) draw(true);
}

function play() {
    if (!replay || document.querySelector('dialog[open]')) return;
    if (playing) return pause();
    const plan = trim.plan();
    if (!plan.duration) return toast(emptyClip());
    let elapsed = clipPosition(plan, time);
    if (elapsed >= plan.duration - 1) elapsed = 0;
    function preview(value) {
        const sample = clipAt(plan, value);
        playbackPart = sample.part;
        seek(sample.time, Math.min(sample.part.lastEvent, Math.max(replay.firstSnapshot, replay.indexAt(sample.time))));
    }
    playing = true;
    preview(elapsed);
    $('play').querySelector('i').innerHTML = icon('pause');
    $('play').title = tr('Пауза (Пробел)', 'Pause (Space)');
    $('play').setAttribute('aria-label', tr('Пауза', 'Pause'));
    last = performance.now();
    function frame(stamp) {
        if (!playing) return;
        elapsed = Math.min(plan.duration, elapsed + Math.max(0, stamp - last) * +$('speed').value);
        preview(elapsed);
        last = stamp;
        if (elapsed >= plan.duration) pause();
        else raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);
}

function changeScope(fromStart, reset = false) {
    if (!replay) return;
    if (!reset) pause();
    const wall = replay.wallTime(time);
    replay.configure($('day').value, $('mode').value, shortMode());
    trim.bind(replay, reset);
    drawTimeline();
    lastFrame = null;
    if (fromStart) seek(0);
    else seek(replay.displayTimeAt(wall));
}

function step(direction) {
    if (!replay) return;
    pause();
    const i = replay.stepIndex(index, direction);
    seek(direction < 0 && replay.editCountAt(i) === 0 ? 0 : replay.timeAt(i), i);
}

function refreshDates() {
    $('project').textContent = replay.meta.project || tr('История кода', 'Editing history');
    $('day').replaceChildren(new Option(tr('Все дни', 'All days'), ''));
    for (const [id, [first]] of replay.days) {
        $('day').add(new Option(dates[language].format(replay.events[first].t).replace(' г.', ''), id));
    }
}

$('locale').onclick = () => {
    setLanguage(language === 'en' ? 'ru' : 'en');
    if (!replay) return;
    pause();
    refreshDates();
    $('day').value = replay.day;
    trim.update();
    draw(true);
};

function install(bytes, demo = false, next = new Replay(readLogs(bytes)), partial = false) {
    pause();
    replay = next;
    replay.stats ??= statistics(next.events);
    $('play').disabled = $('export').disabled = $('showData').disabled = false;
    if (!demo && next.meta.font) {
        const font = next.meta.font;
        if (![...$('font').options].some(o => o.value === font)) $('font').add(new Option(font, font));
        $('font').value = font;
        if (Number.isFinite(next.meta.fontSize)) $('fontSize').value = clamp(next.meta.fontSize, 10, 42);
        const height = next.events.find(e => e.lineHeight > 0)?.lineHeight;
        if (height && next.meta.fontSize > 0) {
            const spacing = String(+clamp(height / next.meta.fontSize, 1, 2.5).toFixed(2));
            const list = $('lineSpacing');
            if (![...list.options].some(o => o.value === spacing)) list.add(new Option(spacing, spacing));
            list.value = spacing;
        }
        if (['light', 'dark'].includes(next.meta.theme)) $('theme').value = next.meta.theme === 'light' ? 'paper' : 'graphite';
    }
    document.documentElement.dataset.theme = $('theme').value;
    sources = bytes;
    lastFrame = lastTab = null;
    $('demoTag').hidden = !demo;
    $('ideTag').hidden = true;
    $('recoveredTag').hidden = !partial;
    $('unfinishedTag').hidden = partial || !next.openSessions;
    refreshDates();
    if (replay.days.size === 1) $('day').value = [...replay.days.keys()][0];
    $('mode').value = demo || replay.original > 600000 ? 'trim' : 'real';
    $('tabs').replaceChildren();
    tabs.clear();
    const counts = new Map();
    for (const path of replay.paths) counts.set(fileName(path), (counts.get(fileName(path)) || 0) + 1);
    for (const path of replay.paths) {
        const tab = document.createElement('button');
        const badge = document.createElement('b');
        const ext = fileName(path).split('.').pop().toLowerCase();
        badge.textContent = ['cpp','cxx','cc'].includes(ext) ? 'C++' : ext.slice(0, 3).toUpperCase();
        tab.title = path;
        const duplicate = counts.get(fileName(path)) > 1;
        tab.append(badge, document.createTextNode(duplicate ? path : fileName(path)));
        tab.onclick = () => {
            pause();
            manual = null;
            pinned = path === replay.state.active ? null : path;
            draw(true);
        };
        $('tabs').append(tab);
        tabs.set(path, tab);
    }
    changeScope(true, true);
    if (next.warnings) toast(tr('Есть правки, которые нельзя восстановить. Проверьте полноту записи.', 'Some edits could not be replayed. Check that the recording is complete.'), 10000);
}

function toBytes(text) {
    return Uint8Array.fromBase64 ? Uint8Array.fromBase64(text) : Uint8Array.from(atob(text), c => c.charCodeAt(0));
}
function toBase64(bytes) {
    if (bytes.toBase64) return bytes.toBase64();
    let result = '';
    for (let i = 0; i < bytes.length; i += 24576) result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
    return result;
}

let pendingRecovery = null;
async function openRecording(files, partial = false) {
    // Leave the current playback and its cuts intact until the new input has been checked.
    const controller = new AbortController();
    const {signal} = controller;
    const loading = $('loading');
    const size = files.reduce((total, f) => total + (f.size ?? f.byteLength), 0);
    const status = $('loadStatus');
    status.textContent = tr('Читаем файлы…', 'Reading files…');
    loading.oncancel = $('cancelLoad').onclick = () => controller.abort();
    if (size >= 256 * 1024) loading.showModal();
    let parsed, next;
    try {
        const chunks = [];
        for (const f of files) {
            signal.throwIfAborted();
            chunks.push(f instanceof Uint8Array ? f : new Uint8Array(await f.arrayBuffer()));
        }
        parsed = await parseRecording(chunks, signal, rows => {
            status.textContent = tr('Прочитано событий — ', 'Events read — ') + rows.toLocaleString(language);
        });
        next = await Replay.load(parsed.events, signal, (loaded, count) => {
            status.textContent = tr('Готовим шкалу ', 'Building timeline ') + Math.floor(100 * loaded / count) + '%';
        });
        signal.throwIfAborted();
    } catch (error) {
        if (!signal.aborted) throw error;
        if (!replay) install([demoBytes()], true);
        return;
    } finally {
        if (loading.open) loading.close();
        loading.oncancel = $('cancelLoad').onclick = null;
    }
    const {inputs, lengths, stats} = parsed;
    next.stats = stats;
    const candidate = recoveryInfo(inputs, lengths);
    if (!candidate) install(inputs, false, next, partial);
    else {
        const { kept, damaged, skipped, discarded } = candidate;
        pendingRecovery = { kept, next };
        const n = next.events.length;
        const events = { one:'событие', few:'события', many:'событий', other:'события' }[plural.select(n)];
        const size = { one:'байт', few:'байта', many:'байт', other:'байта' }[plural.select(discarded)];
        $('recoverySummary').textContent = tr(
            'Можно открыть ' + n.toLocaleString('ru') + ' ' + events + '. Будет пропущено ' +
                discarded.toLocaleString('ru') + ' ' + size + '.',
            'Available events — ' + n.toLocaleString('en') + '. Excluded bytes — ' + discarded.toLocaleString('en') + '.'
        ) + (inputs.length > 1 ? tr(' Повреждено файлов — ', ' Damaged files — ') + damaged +
            tr(', пропущено целиком — ', ', skipped entirely — ') + skipped + '.' : '');
        if (!replay) {
            $('demoTag').hidden = true;
            $('ideTag').hidden = true;
            $('play').disabled = $('export').disabled = $('showData').disabled = true;
        }
        $('recovery').showModal();
    }
}
$('recovery').onclose = () => { pendingRecovery = null; };
$('recover').onclick = () => {
    if (!pendingRecovery) return;
    const { kept, next } = pendingRecovery;
    $('recovery').close();
    install(kept, false, next, true);
};

async function loadFiles(fileList) {
    const files = Array.from(fileList);
    if (!files.length || $('open').disabled || document.querySelector('dialog[open]')) return;
    pause();
    try {
        if (files.reduce((sum, f) => sum + f.size, 0) > 256 * 1024 * 1024) throw Error(tr('Выберите файлы суммарно до 256 МБ.', 'Select up to 256 MiB of files at once.'));
        $('open').disabled = true;
        $('toast').hidden = true;
        await openRecording(files);
    } catch (e) { toast(e.message, 9000); }
    finally { $('open').disabled = false; $('files').value = ''; }
}

$('files').onchange = e => loadFiles(e.target.files);
$('open').onclick = () => $('files').click();
document.ondragover = e => {
    e.preventDefault();
    if (!document.querySelector('dialog[open]')) $('drop').hidden = false;
};
document.ondragleave = e => { if (!e.relatedTarget) $('drop').hidden = true; };
document.ondrop = e => {
    e.preventDefault();
    $('drop').hidden = true;
    if (!document.querySelector('dialog[open]')) loadFiles(e.dataTransfer.files);
};

function showDayRange() {
    const [a, b] = replay.days.get($('jumpDay').value);
    $('jumpRange').textContent = tr('Запись с ', 'Recorded from ') + clockText(replay.events[a].t) + tr(' до ', ' to ') + clockText(replay.events[b].t);
}
$('wall').onclick = () => {
    if (!replay) return;
    pause();
    const wall = replay.wallTime(time);
    $('jumpDay').replaceChildren(...Array.from($('day').options).slice(1).map(o => o.cloneNode(true)));
    const day = dayId(wall);
    $('jumpDay').value = replay.days.has(day) ? day : dayId(replay.events[index].t);
    $('jumpTime').value = clockText(wall) + '.' + String(Math.floor(wall) % 1000).padStart(3, '0');
    showDayRange();
    $('jump').showModal();
};
$('jumpDay').onchange = showDayRange;
$('jumpGo').onclick = () => {
    if (!$('jumpTime').reportValidity()) return;
    const day = $('jumpDay').value;
    if (replay.day && day !== replay.day) {
        $('day').value = day;
        changeScope(true);
    }
    const [a, b] = replay.days.get(day);
    const wall = new Date(day + 'T' + $('jumpTime').value.replace(',', '.')).getTime();
    if (!Number.isFinite(wall)) return;
    seek(replay.displayTimeAt(clamp(wall, replay.events[a].t, replay.events[b].t)));
    $('jump').close();
};
$('mode').onchange = () => changeScope(false);
$('day').onchange = () => changeScope(true);
$('play').onclick = play;
$('back').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('unpin').onclick = $('resetScroll').onclick = () => { manual = pinned = null; draw(true); };
$('surface').addEventListener('wheel', e => {
    if (!view || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    pause();
    manual = { y: clamp(view.y + e.deltaY / view.lh, 0, view.total - 1), x: Math.max(0, view.x + e.deltaX / view.cw) };
    draw(true);
}, { passive:false });

$('full').onclick = async () => {
    try {
        if (document.fullscreenElement) await document.exitFullscreen();
        else await document.documentElement.requestFullscreen();
    } catch { toast(tr('Полноэкранный режим недоступен.', 'Full screen is unavailable.')); }
};
document.addEventListener('keydown', e => {
    if (!replay || document.querySelector('dialog[open]') || e.target.matches('select,input:not([type=range]),textarea')) return;
    if (trim.shortcut(e)) { e.preventDefault(); return; }
    if (e.ctrlKey || e.altKey || e.metaKey || (e.code === 'Space' && e.target.matches('button,summary'))) return;
    if (e.code === 'Space') play();
    else if (e.code === 'KeyF') $('full').click();
    else if (e.code === 'KeyK') $('kbToggle').click();
    else if (e.code === 'BracketLeft') $('markIn').click();
    else if (e.code === 'BracketRight') $('markOut').click();
    else if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
        const dir = e.code === 'ArrowLeft' ? -1 : 1;
        if (e.shiftKey) seek(time + dir * 5000);
        else step(dir);
    } else if (e.code === 'Home') seek(0);
    else if (e.code === 'End') seek(replay.duration);
    else return;
    e.preventDefault();
});

$('kbToggle').onclick = () => {
    $('keyDisplay').value = $('keyDisplay').value === 'keyboard' ? prevNonKbDisplay : 'keyboard';
    syncKeyboardUi();
    draw(true);
};
$('settings').onclick = () => { pause(); syncKeyboardUi(); $('prefs').showModal(); };
$('prefs').oninput = () => {
    syncKeyboardUi();
    if (document.documentElement.dataset.theme !== $('theme').value) {
        document.documentElement.dataset.theme = $('theme').value;
        drawTimeline();
    }
    draw(true);
};
$('gap').onchange = () => changeScope(false);
$('demo').onclick = () => { $('prefs').close(); install([demoBytes()], true); };
for (const button of document.querySelectorAll('.close')) {
    button.onclick = () => button.closest('dialog').close();
}

bindExportDialog({current:() => replay, trim, options, shortMode, pause, toast});
bindDataDialog(() => ({replay, sources}), pause);

$('html').onclick = () => {
    const total = sources.reduce((sum, bytes) => sum + bytes.length, 0);
    if (total > 96 * 1024 * 1024) {
        $('error').textContent = tr('Для HTML откройте меньше записей. Максимум 96 МБ.',
            'Load fewer recordings for HTML export. The limit is 96 MiB.');
        return;
    }
    const [header, footer] = REPLAY_SHELL.split('<!--ARCHIVE-->');
    const parts = [header.replace('<html lang="ru"', '<html lang="ru" data-language="' + language + '"' +
        ($('recoveredTag').hidden ? '' : ' data-partial="true"')).replace('/* STYLES */', () => stylesheet)];
    for (const bytes of sources) {
        // Every non-final chunk is a multiple of three bytes, so it cannot add base64 padding.
        for (let begin = 0; begin < bytes.length; begin += 3 * 262144) {
            parts.push(new Blob([toBase64(bytes.subarray(begin, begin + 3 * 262144))]));
        }
        parts.push('\n');
    }
    parts.push(footer.replace('/* SCRIPT */', () => playerCode));
    download(new Blob(parts, {type:'text/html;charset=utf-8'}), 'code-replay.html');
};
document.fonts.load('17px "JetBrains Mono"', 'Hello Мир').then(() => draw(true));
function followPixelRatio() {
    matchMedia('(resolution: ' + devicePixelRatio + 'dppx)').addEventListener('change', () => {
        followPixelRatio();
        if (replay) { drawTimeline(); draw(true); }
    }, {once:true});
}
followPixelRatio();
new ResizeObserver(() => { if (replay) { drawTimeline(); draw(true); } }).observe($('surface'));

async function startPlayer() {
    try {
        if (embedded && !embedded.startsWith('<!--')) {
            $('open').disabled = $('play').disabled = $('export').disabled = $('showData').disabled = true;
            const chunks = embedded.split(/\s+/).map(toBytes);
            embedded = null;
            await openRecording(chunks, embeddedPartial);
        } else install([demoBytes()], true);
    } catch (error) {
        toast(error.message + tr(' Откройте другую запись.', ' Open a different recording.'), 15000);
        $('play').disabled = $('export').disabled = $('showData').disabled = true;
    } finally {
        $('open').disabled = false;
        embedded = null;
    }
}
startPlayer();
