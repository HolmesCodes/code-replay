import { size, slice } from './text.mjs';

const segmenter = typeof Intl.Segmenter === 'function' && new Intl.Segmenter('und', {granularity:'grapheme'});
const complex = /[\p{M}\u1100-\u115f\u200b-\u200f\u2329-\u232a\u2600-\u27bf\u2e80-\ud7ff\ud800-\udfff\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6]/;
const wide = /[\u1100-\u115f\u2329-\u232a\u2e80-\ua4cf\uac00-\ud7ff\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}\uFE0F]/u;

function advance(col, glyph, tab) {
    if (glyph === '\t') return col + tab - col % tab;
    if (/^[\p{M}\u200b-\u200f]/u.test(glyph)) return col;
    return col + (wide.test(glyph) ? 2 : 1);
}

// Most code needs no map. Only allocate a UTF-16 to display-column table for tabs
// or graphemes that do not occupy exactly one cell per code unit.
function measure(raw, col, tab, offsets) {
    if (complex.test(raw)) {
        const clusters = segmenter ? segmenter.segment(raw) : raw;
        let pos = 0;
        for (const item of clusters) {
            const glyph = item.segment ?? item;
            offsets?.fill(col, pos, pos + glyph.length);
            pos += glyph.length;
            col = advance(col,glyph,tab);
        }
    } else {
        for (let i = 0; i < raw.length; i++) {
            if (offsets) offsets[i] = col;
            col += raw[i] === '\t' ? tab - col % tab : 1;
        }
    }
    if (offsets) offsets[raw.length] = col;
    return col;
}

// For long generated lines use the immutable rope to avoid repeatedly scanning
// megabytes to the left of the viewport. Tabs depend only on the starting column mod tab.
const widths = new WeakMap();
function rangeEnd(node, from, to, col, tab) {
    if (!node || from >= size(node) || to <= 0 || from >= to) return col;
    const full = from <= 0 && to >= node.size;
    const saved = full && widths.get(node);
    if (saved && saved.tab === tab && saved.base === col % tab) return col + saved.delta;
    let end;
    if (node.text) {
        const raw = node.text.slice(Math.max(from,0),to);
        end = raw.includes('\t') || complex.test(raw) ? measure(raw,col,tab) : col + raw.length;
    } else {
        const left = size(node.left);
        const mid = rangeEnd(node.left,from,to,col,tab);
        end = rangeEnd(node.right,from-left,to-left,mid,tab);
    }
    if (full) widths.set(node,{tab, base:col%tab, delta:end-col});
    return end;
}

export function displayColumn(text, start, end, tab = 4) {
    if (end - start > 8192) return rangeEnd(text,start,end,0,tab);
    const raw = slice(text,start,end);
    return raw.includes('\t') || complex.test(raw) ? measure(raw,0,tab) : raw.length;
}

export function lineWindow(text, start, end, scroll, columns, tab = 4) {
    let from = start, to = end, base = 0;
    if (end - start > 8192) {
        const target = Math.floor(scroll) - 48;
        let hi = end;
        while (from < hi && target > 0) {
            const mid = (from + hi + 1) >>> 1;
            if (rangeEnd(text,start,mid,0,tab) <= target) from = mid;
            else hi = mid - 1;
        }
        base = rangeEnd(text,start,from,0,tab);
        to = Math.min(end, from + 4 * columns + 128);
    }
    const raw = slice(text,from,to);
    let offsets;
    if (raw.includes('\t') || complex.test(raw)) {
        offsets = new Uint32Array(raw.length + 1);
        measure(raw,base,tab,offsets);
    }
    const column = i => offsets ? offsets[i] : base + i;
    const at = pos => column(Math.max(0, Math.min(pos - from,raw.length)));
    const width = to < end ? displayColumn(text,start,end,tab) : column(raw.length);
    return {raw, from, to, column, at, width, offsets};
}

// Canvas font fallback can choose a different advance for CJK and emoji. Anchor each
// wide cluster independently. Group the common single-cell runs in one draw call.
export function drawCells(ctx, view, start, end, x, y, cw) {
    const {raw, column, offsets} = view;
    if (!offsets) {
        ctx.fillText(raw.slice(start,end),x + column(start)*cw,y);
        return;
    }
    let i = start;
    while (i > 0 && i < end && column(i-1) === column(i)) i++;
    while (i < end) {
        if (raw[i] === '\t') { i++; continue; }
        let j = i + 1;
        if (column(j) === column(i) + 1) {
            while (j < end && raw[j] !== '\t' && column(j+1) === column(j) + 1) j++;
        } else {
            while (j < raw.length && column(j) === column(i)) j++;
        }
        const w = column(j) - column(i);
        if (w > 0) ctx.fillText(raw.slice(i,j),x + column(i)*cw,y,w*cw);
        i = j;
    }
}
