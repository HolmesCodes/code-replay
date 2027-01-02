import { tr } from './i18n.mjs';
import { iterateRawEvents } from './logs.mjs';
import { rope, size, slice, replace, lineAt, startOf } from './text.mjs';

const string = value => typeof value === 'string' ? value : '';
const PAGE_CHARS = 256 * 1024;
const MAX_OUTPUT = 1024 * 1024 * 1024;

function trainingWriter(append) {
    const docs = new Map();
    const viewports = new Map();
    const recentKeys = [];
    let session, lastPath;

    function clearSession(id) {
        const prefix = id + '\0';
        for (const k of docs.keys()) if (k.startsWith(prefix)) docs.delete(k);
        for (const k of viewports.keys()) if (k.startsWith(prefix)) viewports.delete(k);
    }

    return (e, origin) => {
        const sid = e.sessionId || 'legacy-' + origin;
        const path = string(e.relativePath) || string(e.document);
        const docKey = path ? sid + '\0' + path : '';
        if (e.type === 'sessionMeta') {
            recentKeys.length = 0;
            clearSession(sid);
            session = sid;
            lastPath = '';
        } else if (session !== sid) {
            recentKeys.length = 0;
            session = sid;
            lastPath = '';
        }
        if ((path && path !== lastPath) || e.type === 'fileSwitch' || (e.type === 'focusStatus' && !e.focused)) {
            recentKeys.length = 0;
        }
        if (path) lastPath = path;
        if (e.type === 'sessionEnd') {
            recentKeys.length = 0;
            clearSession(sid);
        } else if (e.type === 'scroll' && path) {
            viewports.set(docKey, {
                scrollYLines: e.scrollYLines ?? null,
                scrollXChars: e.scrollXChars ?? null,
                firstVisibleLine: e.firstVisibleLine ?? null,
                lastVisibleLine: e.lastVisibleLine ?? null
            });
        } else if (e.type === 'keystroke') {
            recentKeys.push({
                seq: e.seq ?? null,
                monoNs: e.monoNs ?? null,
                keyCode: e.keyCode ?? null,
                isAutoRepeat: Boolean(e.isAutoRepeat),
                phase: e.phase,
                keyName: e.keyName ?? null,
                keyChar: e.keyChar ?? null,
                modifiers: e.modifierNames ?? e.modifiers ?? null,
                holdMs: e.holdMs ?? null,
                flightMs: e.flightMs ?? null,
                interDownMs: e.interDownMs ?? null
            });
            if (recentKeys.length > 16) recentKeys.shift();
        } else if (e.type === 'edit' && path) {
            const snap = e.isSnapshot ?? (e.offset === 0 && e.oldFragment === e.newFragment);
            if (snap) {
                docs.set(docKey, rope(string(e.newFragment)));
            } else {
                const prev = docs.get(docKey) || null;
                const at = e.offset;
                const oldText = string(e.oldFragment);
                const newText = string(e.newFragment);
                if (at < 0 || at + oldText.length > size(prev) || slice(prev, at, at + oldText.length) !== oldText ||
                    (Number.isInteger(e.docLength) && size(prev) + newText.length - oldText.length !== e.docLength)) {
                    throw new Error(tr('Не удалось восстановить правку. Проверьте полноту записи.',
                        'One or more edits could not be reconstructed. Check the recording.'));
                }
                const prefix = slice(prev, Math.max(0, at - 2048), at);
                const suffix = slice(prev, at + oldText.length, Math.min(size(prev), at + oldText.length + 1024));
                const row = lineAt(prev, at);
                const col = at - startOf(prev, row);
                docs.set(docKey, replace(prev, at, oldText.length, newText));
                if (e.scrollYLines != null) {
                    viewports.set(docKey, {
                        scrollYLines: e.scrollYLines,
                        scrollXChars: e.scrollXChars ?? null,
                        firstVisibleLine: e.firstVisibleLine ?? null,
                        lastVisibleLine: e.lastVisibleLine ?? null
                    });
                }
                append(JSON.stringify({
                    sessionId: e.sessionId ?? null,
                    seq: e.seq ?? null,
                    timestamp: e.timestamp,
                    monoNs: e.monoNs ?? null,
                    dtMs: e.dtMs ?? null,
                    document: path,
                    language: string(e.language),
                    offset: at,
                    line: row,
                    column: col,
                    prefix,
                    suffix,
                    oldFragment: oldText,
                    newFragment: newText,
                    editKind: string(e.editKind) || (!newText ? 'delete' : oldText ? 'replace' : 'typing'),
                    commandName: e.commandName ?? null,
                    isUndo: Boolean(e.isUndo),
                    isRedo: Boolean(e.isRedo),
                    viewport: viewports.get(docKey) ?? null,
                    recentKeystrokes: recentKeys.slice()
                }));
            }
        }
    };
}

// The normal case is a direct stream from input to output. When sessions are opened
// backwards or a mirror overlaps a session, spool only out-of-order lines. Blob pages
// can be backed by the browser's temporary storage, unlike a graph of parsed objects.
class ReorderBuffer {
    pages = [];
    recent = new Map();
    chunks = [];
    size = 0;

    constructor(count) {
        this.page = new Uint32Array(count);
        this.start = new Uint32Array(count);
        this.end = new Uint32Array(count);
        this.origin = new Uint32Array(count);
    }

    add(index, line, origin) {
        this.origin[index] = origin;
        this.page[index] = this.pages.length;
        this.start[index] = this.size;
        this.end[index] = this.size += line.length;
        this.chunks.push(line);
        if (this.size >= PAGE_CHARS) this.flush();
    }

    flush() {
        if (!this.size) return;
        this.pages.push(new Blob(this.chunks));
        this.chunks.length = 0;
        this.size = 0;
    }

    async drain(index, consume) {
        this.flush();
        for (; index < this.page.length; index++) {
            const id = this.page[index];
            if (!this.recent.has(id)) {
                if (this.recent.size >= 8) this.recent.delete(this.recent.keys().next().value);
                this.recent.set(id, await this.pages[id].text());
            }
            const line = this.recent.get(id).slice(this.start[index], this.end[index]);
            if (!line) throw Error(tr('Пропущено событие.', 'Missing event.'));
            consume(JSON.parse(line), this.origin[index], line);
        }
    }
}

export function exportOrder(events) {
    const order = new Uint32Array(events.length);
    for (let i = 0; i < events.length; i++) order[i] = events[i].sourceRow;
    return order;
}

export async function datasetBlob(inputs, order, training) {
    const pages = [], chunks = [];
    let chars = 0, bytes = 0;
    function flush() {
        if (!chars) return;
        const page = new Blob(chunks);
        bytes += page.size;
        if (bytes > MAX_OUTPUT) throw Error(tr('Выгрузка больше 1 ГиБ. Откройте меньше сессий.',
            'Export exceeds 1 GiB. Load fewer sessions.'));
        pages.push(page);
        chars = chunks.length = 0;
    }
    function append(line) {
        chunks.push(line, '\n');
        chars += line.length + 1;
        if (chars >= PAGE_CHARS) flush();
    }

    const consume = training ? trainingWriter(append) : (_event, _origin, line) => append(line);
    let last = 0;
    for (const row of order) if (row > last) last = row;
    const rank = new Uint32Array(last + 1);
    for (let i = 0; i < order.length; i++) rank[order[i]] = i + 1;
    let next = 0, pending;
    iterateRawEvents(inputs, (e, row, origin, line) => {
        if (!rank[row]) return; // A duplicate from the same session and sequence number.
        const index = rank[row] - 1;
        if (index === next) {
            consume(e, origin, line);
            next++;
        } else {
            pending ??= new ReorderBuffer(order.length);
            pending.add(index, line, origin);
        }
    });
    if (pending) await pending.drain(next, consume);
    else if (next !== order.length) throw Error(tr('Пропущено событие.', 'Missing event.'));
    flush();
    return new Blob(pages, {type:'application/x-ndjson;charset=utf-8'});
}
