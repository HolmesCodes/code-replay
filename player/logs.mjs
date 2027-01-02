import { tr } from './i18n.mjs';
import { isGzip, scanMembers, MAX_DECODED, oversized } from './gzip.mjs';

const safeNumber = n => Number.isFinite(n) ? n : 0;
const string = value => typeof value === 'string' ? value : '';
const MAX_LINE = 128 * 1024 * 1024;

export function iterateRawEvents(inputs, onEvent, lengths) {
    let total = 0, rows = 0;
    function parse(line, origin) {
        if (!line.trim()) return;
        rows++;
        if (rows > 1500000) throw new Error(tr('В записи больше 1,5 млн событий. Откройте меньше сессий.', 'More than 1.5 million events. Load fewer sessions.'));
        let e;
        try { e = JSON.parse(line); }
        catch { throw new Error(tr('Некорректный JSON в строке ', 'Invalid JSON at line ') + rows + '.'); }
        if (!e || typeof e.type !== 'string') throw new Error(tr('Нет типа события в строке ', 'Missing event type at line ') + rows + '.');
        if (e.schemaVersion !== undefined && ![1, 2].includes(e.schemaVersion)) {
            throw new Error(tr('Неизвестная версия записи. Откройте её в совместимом плеере.',
                'Unsupported recording version. Open it in a compatible player.'));
        }
        if (e.schemaVersion === 2 && (!string(e.sessionId) || !Number.isSafeInteger(e.seq) || e.seq < 0 ||
            (e.monoNs != null && (!Number.isInteger(e.monoNs) || e.monoNs < 0 || e.monoNs > 2 ** 63)))) {
            throw Error(tr('Некорректные данные сеанса в строке ', 'Invalid session fields at line ') + rows + '.');
        }
        onEvent(e, rows, origin, line);
    }

    inputs.forEach((bytes, index) => {
        const fragments = [];
        let pending = 0;
        function add(piece) {
            pending += piece.length;
            if (pending > MAX_LINE) throw Error(tr('Строка записи слишком велика.', 'Recording line too long.'));
            fragments.push(piece);
        }
        const decoder = new TextDecoder('utf-8', { fatal: true });
        function consume(chunk) {
            total += chunk.byteLength;
            if (total > MAX_DECODED) throw oversized();
            // A large snapshot can span hundreds of chunks. Join it just once, at the newline.
            const text = decoder.decode(chunk, { stream: true });
            let start = 0;
            for (;;) {
                const end = text.indexOf('\n', start);
                if (end === -1) break;
                const piece = text.slice(start, end);
                if (fragments.length) {
                    add(piece);
                    parse(fragments.join(''), index);
                    fragments.length = 0;
                    pending = 0;
                } else parse(piece, index);
                start = end + 1;
            }
            if (start < text.length) add(text.slice(start));
        }
        let valid = bytes.length;
        if (isGzip(bytes)) {
            valid = scanMembers(bytes, consume, MAX_DECODED - total);
            if (valid !== bytes.length && (!lengths || (!valid && inputs.length === 1))) {
                throw new Error(tr('Повреждён или обрезан gzip. Попробуйте открыть запись после остановки.', 'Corrupt or incomplete gzip. Try again after recording stops.'));
            }
        } else {
            for (let i = 0; i < bytes.length; i += 65536) consume(bytes.subarray(i, i + 65536));
        }
        if (lengths) lengths.push(valid);
        add(decoder.decode());
        parse(fragments.join(''), index);
    });
}

// Mirrors may repeat an event. Compare playback fields only on an actual collision.
// Keep the original row index for exporting the matching, unmodified source line.
function sameEvent(left, right) {
    for (const key of Object.keys(left)) {
        if (key === 'sourceRow' || left[key] === right[key]) continue;
        if (typeof left[key] !== 'object' || JSON.stringify(left[key]) !== JSON.stringify(right[key])) return false;
    }
    return Object.keys(left).length === Object.keys(right).length;
}

// Only compact replay fields live for the lifetime of the page. sourceRow lets the
// dataset exporter stream the original telemetry in exactly the same order later.
export function readLogs(inputs, lengths, progress) {
    const groups = new Map();
    const paths = new Map();

    iterateRawEvents(inputs, (e, rows, origin) => {
        if (progress && (rows & 8191) === 0) progress(rows);
        const groupId = string(e.sessionId) || 'legacy-' + origin;
        let group = groups.get(groupId);
        if (!group) {
            group = { events: [], seqs: new Map(), sid: groupId };
            groups.set(groupId, group);
        }
        const stamp = Date.parse(string(e.timestamp));
        const mono = Number.isFinite(e.monoNs) && e.monoNs >= 0 ? e.monoNs / 1e6 : null;
        if (!Number.isFinite(stamp)) throw new Error(tr('Нет времени в строке ', 'Missing timestamp at line ') + rows + '.');
        const path = string(e.relativePath) || string(e.document) || '';
        if (path && !paths.has(path)) paths.set(path, path);
        const ev = { type:e.type, seq:Number.isSafeInteger(e.seq) ? e.seq : rows, sourceRow:rows,
            stamp, mono, path:paths.get(path), sid:group.sid };
        const editor = string(e.editor);
        if (editor) ev.editor = editor;
        if (e.type === 'sessionMeta') {
            ev.meta = { project: string(e.project), font: string(e.font), fontSize: e.fontSize,
                theme: string(e.theme), lineSpacing: e.lineSpacing, ide: string(e.ideName), os: string(e.os),
                includeKeys: e.includeKeys, editor, syncGroup: string(e.syncGroupId) };
        }
        if (e.type === 'edit') {
            if (!path || !Number.isSafeInteger(e.offset) || e.offset < 0 || typeof e.newFragment !== 'string' ||
                typeof e.oldFragment !== 'string' || (e.isSnapshot !== undefined && typeof e.isSnapshot !== 'boolean') ||
                (e.docLength !== undefined && (!Number.isSafeInteger(e.docLength) || e.docLength < 0))) {
                throw new Error(tr('Некорректная правка в строке ', 'Invalid edit at line ') + rows + '.');
            }
            ev.at = e.offset;
            ev.text = e.newFragment;
            ev.snapshot = e.isSnapshot ?? (e.offset === 0 && e.oldFragment === e.newFragment);
            ev.old = ev.snapshot ? '' : e.oldFragment;
            ev.kind = string(e.editKind) || (ev.old ? ev.text ? 'replace' : 'delete' : 'typing');
            ev.lang = string(e.language);
            ev.caret = e.caretOffset;
            ev.length = e.docLength;
            if (Number.isInteger(e.tabSize) && e.tabSize > 0 && e.tabSize <= 64) ev.tabSize = e.tabSize;
        }
        if (e.type === 'scroll' || (e.type === 'edit' && (e.scrollY != null || e.scrollYLines != null))) {
            ev.y = safeNumber(e.scrollYLines ?? e.scrollY / e.lineHeight);
            ev.x = safeNumber(e.scrollXChars ?? e.scrollX / e.charWidth);
            ev.rows = safeNumber(e.viewportHeight / e.lineHeight);
            ev.columns = safeNumber(e.viewportWidth / e.charWidth);
            ev.lineHeight = safeNumber(e.lineHeight);
        }
        if (e.type === 'caret') {
            ev.caret = safeNumber(e.offset);
            ev.carets = Array.isArray(e.carets) ? e.carets.slice(0, 2048).map(c => [
                safeNumber(c?.offset), safeNumber(c?.selectionStart), safeNumber(c?.selectionEnd)
            ]) : [[ev.caret, safeNumber(e.selectionStart), safeNumber(e.selectionEnd)]];
        }
        if (e.type === 'selection') ev.range = [safeNumber(e.startOffset), safeNumber(e.endOffset)];
        if (e.type === 'action') ev.key = string(e.actionId);
        if (e.type === 'keystroke') {
            ev.modifiers = e.modifiers;
            ev.holdMs = e.holdMs;
            ev.flightMs = e.flightMs;
            ev.interDownMs = e.interDownMs;
            ev.isAutoRepeat = Boolean(e.isAutoRepeat);
            ev.phase = e.phase === 'up' ? 'up' : 'down';
            if (Number.isInteger(e.keyCode)) ev.keyCode = e.keyCode;
            if (Number.isInteger(e.keyLocation)) ev.keyLoc = e.keyLocation;
            const kc = string(e.keyChar);
            const kn = string(e.keyName);
            if (kc) ev.keyChar = kc;
            if (kn) ev.keyName = kn;
            if (ev.phase === 'down') {
                ev.key = (kc === ' ' ? 'Space' : kc.trim()) || kn;
            }
        }
        if (e.type === 'focusStatus') ev.focused = e.focused;
        if (Number.isSafeInteger(e.seq) && e.sessionId) {
            const previous = group.seqs.get(e.seq);
            if (previous) {
                if (!sameEvent(previous, ev)) {
                    throw Error(tr('Разные события с одним номером. Откройте файлы по отдельности.',
                        'Conflicting events with the same sequence number. Open each file separately.'));
                }
                return;
            }
            group.seqs.set(e.seq, ev);
        }
        group.events.push(ev);
    }, lengths);

    const events = [];
    let last = -Infinity;
    const ordered = [...groups.values()];
    for (const group of ordered) {
        group.seqs.clear();
        group.events.sort((a, b) => a.seq - b.seq);
        const first = group.events[0];
        group.base = first.stamp - (first.mono ?? 0);
        let syncGroup = '', groupEditor = '';
        for (const e of group.events) {
            if (e.meta) {
                if (!syncGroup && e.meta.syncGroup) syncGroup = e.meta.syncGroup;
                if (!groupEditor && e.meta.editor) groupEditor = e.meta.editor;
            }
            if (!groupEditor && e.editor) groupEditor = e.editor;
        }
        group.syncGroup = syncGroup;
        group.editor = groupEditor;
    }
    ordered.sort((a, b) => a.base - b.base || (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
    const clusters = [];
    const bySync = new Map();
    for (const group of ordered) {
        if (!group.syncGroup) {
            clusters.push({ groups: [group] });
        } else {
            let cluster = bySync.get(group.syncGroup);
            if (!cluster) {
                cluster = { groups: [] };
                bySync.set(group.syncGroup, cluster);
                clusters.push(cluster);
            }
            cluster.groups.push(group);
        }
    }
    for (const cluster of clusters) {
        if (cluster.groups.length === 1) {
            const group = cluster.groups[0];
            const base = group.base;
            // File-only histories can start in the middle of a session. Do not add the
            // missing lead-in a second time when the preceding session overlaps its base.
            const start = Math.max(last - (group.events[0].mono ?? 0), base);
            let cyrillic = false, os = '';
            for (const e of group.events) {
                if (e.meta) os = e.meta.os;
                if (e.type === 'action') e.os = os;
                if (e.type === 'keystroke' && e.keyChar) {
                    if (/[а-яё№]/i.test(e.keyChar)) cyrillic = true;
                    else if (/[a-z]/i.test(e.keyChar)) cyrillic = false;
                    e.cyrillic = cyrillic;
                }
                if (group.editor && !e.editor) e.editor = group.editor;
                if (group.syncGroup) e.syncGroup = group.syncGroup;
                e.t = last = Math.max(last, start + (e.mono ?? e.stamp - base));
                if (Math.abs(e.t) > 8640000000000000) throw Error(tr('Недопустимое время записи.', 'Invalid recording time.'));
                events.push(e);
            }
            continue;
        }
        const members = cluster.groups;
        members.sort((a, b) => (a.sid < b.sid ? -1 : a.sid > b.sid ? 1 : 0));
        const rawTs = [];
        let firstRawT = Infinity;
        for (const group of members) {
            const base = group.base;
            const times = new Float64Array(group.events.length);
            let cyrillic = false, os = '', groupLast = -Infinity;
            for (let i = 0; i < group.events.length; i++) {
                const e = group.events[i];
                if (e.meta) os = e.meta.os;
                if (e.type === 'action') e.os = os;
                if (e.type === 'keystroke' && e.keyChar) {
                    if (/[а-яё№]/i.test(e.keyChar)) cyrillic = true;
                    else if (/[a-z]/i.test(e.keyChar)) cyrillic = false;
                    e.cyrillic = cyrillic;
                }
                if (group.editor && !e.editor) e.editor = group.editor;
                if (group.syncGroup) e.syncGroup = group.syncGroup;
                const rawT = Math.max(groupLast, base + (e.mono ?? e.stamp - base));
                groupLast = rawT;
                times[i] = rawT;
            }
            if (times[0] < firstRawT) firstRawT = times[0];
            rawTs.push(times);
        }
        const shift = Math.max(0, last - firstRawT);
        const heads = new Int32Array(members.length);
        let remaining = 0;
        for (const group of members) remaining += group.events.length;
        while (remaining > 0) {
            let best = -1, bestT = Infinity;
            for (let j = 0; j < members.length; j++) {
                const p = heads[j];
                if (p < members[j].events.length) {
                    const t = rawTs[j][p];
                    if (best === -1 || t < bestT) {
                        bestT = t;
                        best = j;
                    }
                }
            }
            const e = members[best].events[heads[best]++];
            remaining--;
            e.t = last = Math.max(last, bestT + shift);
            if (Math.abs(e.t) > 8640000000000000) throw Error(tr('Недопустимое время записи.', 'Invalid recording time.'));
            events.push(e);
        }
    }
    if (!events.some(e => e.type === 'edit')) throw new Error(tr('Здесь пока нет правок или начального снимка.', 'No edits or initial snapshot in this recording.'));
    return events;
}
