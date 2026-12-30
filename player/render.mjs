import { tr } from './i18n.mjs';
import { size, lineAt, breaks, startOf } from './text.mjs';
import { scanLine, stateBefore, syntaxFor } from './syntax.mjs';
import { displayColumn, lineWindow, drawCells } from './columns.mjs';
import { clamp } from './model.mjs';
import { drawKeyboard, keyboardLayout } from './keyboard.mjs';

export const themes = {
    midnight: {
        bg: '#10141b', ink: '#dce4f1', muted: '#64738b', faint: '#242c38', line: '#192432', selection: '#285578',
        accent: '#62e4c1', keyword: '#c69aff', type: '#73befb', literal: '#ffbd86', fn: '#7bdcd8',
        string: '#b8db87', comment: '#76889c', macro: '#fa8f9a', panel: '#151b24',
        scrollTrack: 'rgba(130, 150, 180, 0.08)', scrollThumb: 'rgba(145, 165, 195, 0.34)'
    },
    graphite: {
        bg: '#1e1f22', ink: '#bcbec4', muted: '#78818f', faint: '#323438', line: '#26282e', selection: '#214283',
        accent: '#f0d47a', keyword: '#cf8e6d', type: '#d2a8ff', literal: '#2aacb8', fn: '#56a8f5',
        string: '#6aab73', comment: '#7a7e85', macro: '#b3ae60', panel: '#27282c',
        scrollTrack: 'rgba(200, 205, 215, 0.07)', scrollThumb: 'rgba(170, 178, 192, 0.34)'
    },
    paper: {
        bg: '#fbfcfe', ink: '#242c3a', muted: '#8997aa', faint: '#e5e9f1', line: '#edf2fa', selection: '#c6e5fa',
        accent: '#05765f', keyword: '#8043a5', type: '#055ab3', literal: '#a25015', fn: '#006963',
        string: '#388025', comment: '#6b788b', macro: '#a2355d', panel: '#f4f6fb',
        scrollTrack: 'rgba(30, 45, 70, 0.06)', scrollThumb: 'rgba(70, 90, 120, 0.32)'
    }
};

// The same idle interval drives playback and encoded frames. The small number of
// alpha steps also lets the live player skip repainting a stationary editor.
export function caretAlpha(idleMs) {
    if (idleMs <= 450) return 1;
    const wave = Math.cos((idleMs - 450) * Math.PI / 530);
    return Math.round((0.6 + 0.4 * wave) * 20) / 20;
}

export function position(doc) {
    const row = lineAt(doc?.text, doc?.offset ?? 0);
    return { row, col: (doc?.offset ?? 0) - startOf(doc?.text, row) };
}

const clock = new Intl.DateTimeFormat('en-GB', { hourCycle:'h23', hour:'2-digit', minute:'2-digit', second:'2-digit' });
export const clockText = t => clock.format(t);

export function paint(ctx, w, h, doc, options) {
    const {
        theme: id, font, fontSize, lineSpacing, follow, showLines, caret, manual,
        scrollbars = true, scrollOverride = null, caretOpacity = 1
    } = options;
    const c = themes[id] || themes.midnight;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    ctx.fillStyle = c.bg;
    ctx.fillRect(0, 0, w, h);
    if (!doc) { ctx.restore(); return; }
    const lh = Math.round(fontSize * lineSpacing);
    const padding = Math.round(fontSize * 0.9);
    const total = breaks(doc.text) + 1;
    const { row, col } = position(doc);
    ctx.font = fontSize + 'px "' + font.replace(/["\\]/g, '') + '", "SFMono-Regular", Menlo, Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.fontKerning = 'none';
    const cw = ctx.measureText('M').width;
    const gutter = showLines ? Math.round((Math.max(3, String(total).length) + 3.9) * cw) : padding;
    const sbSize = scrollbars ? 8 : 0;
    const contentW = Math.max(32, w - gutter - padding - sbSize);
    const contentH = Math.max(lh, h - padding * 2 - sbSize);
    const visible = Math.max(1, contentH / lh);
    const columns = Math.max(2, Math.floor(contentW / cw));
    let sy = manual?.y ?? scrollOverride?.y ?? doc.y;
    let sx = manual?.x ?? scrollOverride?.x ?? doc.x;
    const caretStart = startOf(doc.text, row);
    const logicalCol = displayColumn(doc.text, caretStart, caretStart + col, doc.tabSize);
    if (!manual) {
        const auto = follow || !doc.hasScroll;
        if ((auto || (row >= Math.floor(sy) && row < sy + (doc.rows || visible))) && (row < sy || row + 1 > sy + visible)) {
            sy = Math.max(0, row - Math.floor(visible * 0.65));
        }
        if ((auto || (logicalCol >= Math.floor(sx) && logicalCol < sx + (doc.columns || columns))) &&
                (logicalCol < sx || logicalCol + 1 > sx + columns)) {
            sx = Math.max(0, logicalCol - Math.floor(columns * 0.72));
        }
    }
    sy = clamp(sy, 0, Math.max(0, total - 1));
    sx = Math.max(0, sx);
    const first = Math.floor(sy);
    const last = Math.min(total - 1, Math.ceil(sy + visible) + 1);
    const ranges = doc.range ? [doc.range] : doc.carets.filter(x => x[1] !== x[2]).map(x => x.slice(1));
    const carets = doc.carets.length ? doc.carets : [[doc.offset]];
    if (showLines) {
        ctx.fillStyle = c.faint;
        ctx.fillRect(gutter - padding, 0, 1, h);
    }
    const syntax = syntaxFor(doc.lang);
    let lexState = stateBefore(doc.text, first, syntax);
    let maxVisibleCols = columns;
    for (let i = first; i <= last; i++) {
        const y = Math.round(padding + (i - sy) * lh);
        const mid = y + lh / 2 + 0.5;
        const start = startOf(doc.text, i);
        const end = i === total - 1 ? size(doc.text) : startOf(doc.text, i + 1) - 1;
        const view = lineWindow(doc.text, start, end, sx, columns, doc.tabSize);
        maxVisibleCols = Math.max(maxVisibleCols, view.width);
        const left = gutter - sx * cw;
        const xAt = at => left + view.at(at) * cw;
        if (i === row) {
            ctx.fillStyle = c.line;
            ctx.fillRect(0, y, w, lh);
            ctx.fillStyle = c.accent;
            ctx.fillRect(0, y, 3, lh);
        }
        if (showLines) {
            ctx.fillStyle = i === row ? c.accent : c.muted;
            ctx.textAlign = 'right';
            ctx.fillText(i + 1, gutter - padding * 2, mid);
            ctx.textAlign = 'left';
        }
        ctx.save();
        ctx.beginPath();
        ctx.rect(gutter - 2, y, w - gutter + 2 - sbSize, lh);
        ctx.clip();
        for (const [a, b] of ranges) {
            if (a >= b || a > end || b <= start) continue;
            const x1 = xAt(Math.max(a, start));
            ctx.fillStyle = c.selection;
            ctx.fillRect(x1, y, xAt(Math.min(b, end)) - x1 + (b > end ? cw : 0), lh);
        }
        lexState = scanLine(view.raw, syntax, lexState, (a, b, color) => {
            if (view.column(b) < sx - 2 || view.column(a) > sx + columns + 2) return;
            ctx.fillStyle = c[color];
            drawCells(ctx, view, a, b, left, mid, cw);
        });
        if (caret && caretOpacity > 0.02) {
            ctx.save();
            ctx.globalAlpha = caretOpacity;
            ctx.fillStyle = c.accent;
            for (const [at] of carets) {
                if (at < view.from || at > view.to) continue;
                ctx.fillRect(Math.round(xAt(at)), y + 2, Math.max(2, Math.round(fontSize / 9)), lh - 4);
            }
            ctx.restore();
        }
        ctx.restore();
    }

    // Subtle IDE-style vertical & horizontal scrollbars
    if (scrollbars) {
        const margin = 4;
        const barThick = 6;
        if (total > visible || sy > 0.05) {
            const trackH = Math.max(24, h - margin * 2 - barThick - 4);
            const maxScrollY = Math.max(1, total - Math.min(total, visible * 0.5));
            const thumbH = clamp(trackH * (visible / Math.max(total, visible)), 24, trackH);
            const thumbY = margin + clamp(sy / maxScrollY, 0, 1) * (trackH - thumbH);
            ctx.fillStyle = c.scrollTrack;
            ctx.beginPath();
            ctx.roundRect(w - barThick - margin, margin, barThick, trackH, 3);
            ctx.fill();
            ctx.fillStyle = c.scrollThumb;
            ctx.beginPath();
            ctx.roundRect(w - barThick - margin, thumbY, barThick, thumbH, 3);
            ctx.fill();
        }
        const maxCols = Math.max(maxVisibleCols, sx + columns);
        if (maxCols > columns + 2 || sx > 0.1) {
            const trackX = gutter;
            const trackW = Math.max(24, w - trackX - margin * 2 - barThick - 4);
            const maxScrollX = Math.max(1, maxCols - columns);
            const thumbW = clamp(trackW * (columns / maxCols), 28, trackW);
            const thumbX = trackX + clamp(sx / maxScrollX, 0, 1) * (trackW - thumbW);
            ctx.fillStyle = c.scrollTrack;
            ctx.beginPath();
            ctx.roundRect(trackX, h - barThick - margin, trackW, barThick, 3);
            ctx.fill();
            ctx.fillStyle = c.scrollThumb;
            ctx.beginPath();
            ctx.roundRect(thumbX, h - barThick - margin, thumbW, barThick, 3);
            ctx.fill();
        }
    }

    if (doc.broken) {
        ctx.fillStyle = '#b53c49';
        ctx.fillRect(0, h - 34, w, 34);
        ctx.fillStyle = 'white';
        ctx.font = '14px system-ui';
        ctx.fillText(tr('Расхождение в записи. Показано последнее корректное состояние.', 'Recording mismatch. Showing the last valid state.'), 12, h - 17);
    }
    ctx.restore();
    return { y: sy, x: sx, lh, cw, total, row, col };
}

export function videoFrame(ctx, width, height, replay, time, options) {
    const lo = options.firstEvent ?? replay.start;
    const hi = options.lastEvent ?? replay.end;
    const state = replay.seek(Math.min(hi, Math.max(replay.indexAt(time), replay.firstSnapshot)));
    const c = themes[options.theme] || themes.midnight;
    const scale = Math.min(width / 1280, height / 720);
    const w = width / scale, h = height / scale;
    const top = options.chrome ? 52 : 0;
    const clipStart = options.clipStart ?? 0;
    const clipEnd = options.clipEnd ?? replay.duration;
    const clipSpan = Math.max(1, clipEnd - clipStart);
    const progress = options.progress ?? clamp((time - clipStart) / clipSpan, 0, 1);
    const speedScale = options.speedScale ?? 1;
    const idleMs = state.activityIndex >= lo ? Math.max(0, time - replay.timeAt(state.activityIndex)) / speedScale : 1000;
    const caretOpacity = caretAlpha(idleMs);

    const smooth = options.smoothScroll !== false;
    const scrollOverride = smooth ? replay.interpolatedScroll(time, state.active, lo, hi) : null;

    ctx.save();
    ctx.scale(scale, scale);
    ctx.fillStyle = c.panel;
    ctx.fillRect(0, 0, w, h);
    if (options.chrome) {
        ctx.font = '500 16px system-ui';
        ctx.fillStyle = c.accent;
        ctx.beginPath();
        ctx.moveTo(24,18);
        ctx.lineTo(24,34);
        ctx.lineTo(37,26);
        ctx.closePath();
        ctx.fill();
        ctx.fillStyle = c.ink;
        ctx.fillText(state.active, 53, 32, w - 260);
        ctx.textAlign = 'right';
        ctx.fillStyle = c.muted;
        ctx.font = '400 15px "JetBrains Mono", monospace';
        ctx.fillText(clockText(replay.wallTime(time)), w - 24, 32);
        ctx.textAlign = 'left';
    }
    ctx.translate(0, top);
    const bodyH = h - top;
    const keyDisplay = options.keyDisplay || (options.showKeys ? 'badge' : 'none');
    const keyboardPos = options.keyboardPos || 'dock';
    const bottomInset = options.chrome ? 4 : 0;
    const useKeyboard = keyDisplay === 'keyboard';
    const editorH = useKeyboard ? keyboardLayout(w, bodyH, keyboardPos, bottomInset).editorH : bodyH;

    paint(ctx, w, editorH, state.files.get(state.active), {
        ...options,
        scrollOverride,
        caretOpacity
    });

    if (useKeyboard) {
        const kbFadeMs = Math.max(260, 210 * speedScale);
        const activeKeys = replay.keyboardState(time, kbFadeMs, lo, hi);
        drawKeyboard(ctx, w, bodyH, activeKeys, {
            theme: options.theme,
            pos: keyboardPos,
            os: state.meta?.os,
            bottomInset
        });
    } else if (keyDisplay === 'badge') {
        // Scale key badge display duration by video speed so pressed keys remain readable in timelapses
        const keyWindowMs = Math.max(510, 380 * speedScale);
        if (state.keyIndex >= lo && time - replay.timeAt(state.keyIndex) < keyWindowMs) {
            const label = state.key.slice(0, 32);
            ctx.font = '600 16px "JetBrains Mono", monospace';
            const badgeW = Math.min(w - 40, Math.max(44, ctx.measureText(label).width + 26));
            const left = w - badgeW - 24;
            ctx.fillStyle = c.line;
            ctx.beginPath();
            ctx.roundRect(left, bodyH - 66, badgeW, 40, 8);
            ctx.fill();
            ctx.strokeStyle = c.accent;
            ctx.stroke();
            ctx.fillStyle = c.ink;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(label, left + badgeW / 2, bodyH - 46, badgeW - 16);
        }
    }
    if (options.chrome) {
        ctx.fillStyle = c.accent;
        ctx.fillRect(0, bodyH - 4, w * progress, 4);
    }
    ctx.restore();
}
