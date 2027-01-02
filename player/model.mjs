export { readLogs } from './logs.mjs';
export { analyzeDataset } from './statistics.mjs';
import { rope, replace, slice, size } from './text.mjs';
import { resolveKeyIds } from './keyboard.mjs';

export const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const pad = n => String(n).padStart(2, '0');

export function dayId(ms) {
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

export function formatTime(ms, precise = false) {
    const n = Math.floor(ms / 1000);
    const hours = Math.floor(n / 3600);
    return (hours ? hours + ':' : '') + pad(Math.floor(n / 60) % 60) + ':' + pad(n % 60)
        + (precise ? '.' + String(Math.floor(ms % 1000)).padStart(3, '0') : '');
}

const newState = () => ({
    files: new Map(),
    sessionDocs: new Map(),
    sessionMetas: new Map(),
    syncGroup: '',
    active: '',
    key: '',
    keyIndex: -1,
    activityIndex: -1,
    edits: 0
});
const copyState = state => ({
    ...state,
    files: new Map(state.files),
    sessionDocs: new Map(state.sessionDocs),
    sessionMetas: new Map(state.sessionMetas)
});

function apply(state, e, i) {
    const syncGroup = e.syncGroup || '';
    if (state.sid !== e.sid) {
        if (state.syncGroup && syncGroup && state.syncGroup === syncGroup) {
            state.sid = e.sid;
            state.meta = e.meta || state.sessionMetas.get(e.sid) || state.meta;
            state.key = '';
            state.keyIndex = -1;
        } else {
            const edits = state.edits;
            Object.assign(state, newState(), { sid: e.sid, syncGroup, meta: undefined, edits });
        }
    }
    if (e.meta) {
        state.meta = e.meta;
        state.sessionMetas.set(e.sid, e.meta);
    }
    if (e.type === 'sessionMeta' || e.type === 'fileSwitch' || e.focused === false) {
        state.key = '';
        state.keyIndex = -1;
    }
    if (!e.path) return;
    if (e.type === 'fileSwitch' || e.focused === true || !state.active) state.active = e.path;
    if (e.key) {
        state.key = e.key;
        state.keyIndex = i;
    }
    if (e.type === 'edit' || e.type === 'caret' || e.type === 'selection' || e.type === 'keystroke') {
        state.activityIndex = i;
    }
    if (!['edit', 'caret', 'selection', 'scroll'].includes(e.type)) return;
    const prev = state.files.get(e.path);
    const doc = { text: null, offset: 0, x: 0, y: 0, carets: [], ...prev };
    if (e.type === 'edit') {
        if (state.syncGroup) {
            const docKey = e.sid + '\0' + e.path;
            const sdoc = { text: null, ...state.sessionDocs.get(docKey) };
            if (e.snapshot) {
                sdoc.text = rope(e.text);
                sdoc.broken = false;
                state.sessionDocs.set(docKey, sdoc);
                doc.text = sdoc.text;
                doc.broken = false;
            } else {
                state.edits++;
                if (e.at < 0 || e.at + e.old.length > size(sdoc.text) ||
                    slice(sdoc.text, e.at, e.at + e.old.length) !== e.old ||
                    (Number.isInteger(e.length) && size(sdoc.text) + e.text.length - e.old.length !== e.length)) {
                    sdoc.broken = true;
                }
                if (!sdoc.broken) sdoc.text = replace(sdoc.text, e.at, e.old.length, e.text);
                state.sessionDocs.set(docKey, sdoc);
                if (!sdoc.broken && prev && !prev.broken &&
                    size(sdoc.text) === size(prev.text) && slice(sdoc.text) === slice(prev.text)) {
                    return;
                }
                state.active = e.path;
                doc.text = sdoc.text;
                doc.broken = sdoc.broken;
                doc.kind = e.kind;
            }
        } else if (e.snapshot) {
            doc.text = rope(e.text);
            doc.broken = false;
        } else {
            state.edits++;
            state.active = e.path;
            if (e.at < 0 || e.at + e.old.length > size(doc.text) ||
                slice(doc.text, e.at, e.at + e.old.length) !== e.old ||
                (Number.isInteger(e.length) && size(doc.text) + e.text.length - e.old.length !== e.length)) {
                doc.broken = true;
            }
            if (!doc.broken) doc.text = replace(doc.text, e.at, e.old.length, e.text);
            doc.kind = e.kind;
        }
        doc.lang = e.lang || doc.lang;
        doc.tabSize = e.tabSize || doc.tabSize;
        doc.offset = clamp(Number.isFinite(e.caret) ? e.caret : e.at + (e.snapshot ? 0 : e.text.length), 0, size(doc.text));
        doc.carets = [[doc.offset, doc.offset, doc.offset]];
        doc.range = null;
    }
    if (e.type === 'caret') {
        doc.offset = clamp(e.caret, 0, size(doc.text));
        doc.carets = e.carets;
        doc.range = null;
    }
    if (e.range) doc.range = e.range;
    if (e.y !== undefined) {
        doc.y = Math.max(e.y, 0);
        doc.x = Math.max(e.x, 0);
        doc.rows = e.rows;
        doc.columns = e.columns;
        doc.hasScroll = true;
    }
    state.files.set(e.path, doc);
}

// Construct checkpoints in small batches. Tests and the demo consume them synchronously.
// A long import can yield to the browser between batches without exposing partial state.
function* buildIndex(events) {
    const index = {};
    index.checkpoints = new Map();
    index.scrollsByPath = new Map();
    index.keyEvents = [];
    index.stride = 384;
    index.days = new Map();
    const paths = new Set();
    const editors = new Set();
    const ides = new Set();
    index.warnings = 0;
    const openSessions = new Set();
    const state = newState();
    let day, midnight = -Infinity;
    for (let i = 0; i < events.length; i++) {
        if (i && (i & 4095) === 0) yield i;
        const e = events[i];
        if (e.editor) editors.add(e.editor);
        if (e.meta) {
            index.meta = e.meta;
            if (e.meta.editor) editors.add(e.meta.editor);
            if (e.meta.ide) ides.add(e.meta.ide);
        }
        if (e.type === 'sessionMeta') openSessions.add(e.sid);
        else if (e.type === 'sessionEnd') openSessions.delete(e.sid);
        if (e.t >= midnight) {
            day = dayId(e.t);
            const next = new Date(e.t);
            midnight = next.setHours(24, 0, 0, 0);
            index.days.set(day, [i, i]);
        }
        index.days.get(day)[1] = i;
        if (e.path && e.y !== undefined) {
            let list = index.scrollsByPath.get(e.path);
            if (!list) { list = []; index.scrollsByPath.set(e.path, list); }
            list.push(i);
        }
        if (e.type === 'keystroke' || e.type === 'action' || e.type === 'fileSwitch' || e.focused === false) {
            index.keyEvents.push(i);
        }
        if (i % index.stride === 0) index.checkpoints.set(i, copyState(state));
        const inSameSync = Boolean(state.syncGroup && e.syncGroup && state.syncGroup === e.syncGroup);
        const alreadyBroken = e.type === 'edit' && (inSameSync
            ? Boolean(state.sessionDocs.get(e.sid + '\0' + e.path)?.broken)
            : (state.sid === e.sid && Boolean(state.files.get(e.path)?.broken)));
        apply(state, e, i);
        if (e.type === 'edit') {
            paths.add(e.path);
            const nowBroken = state.syncGroup
                ? Boolean(state.sessionDocs.get(e.sid + '\0' + e.path)?.broken)
                : Boolean(state.files.get(e.path)?.broken);
            if (!alreadyBroken && nowBroken) index.warnings++;
        }
    }
    index.meta ??= {};
    index.editors = [...editors];
    index.ides = [...ides];
    index.showIdeTag = editors.has('vscode') || ides.size > 1;
    index.openSessions = openSessions.size;
    index.paths = [...paths];
    return index;
}

function immediateIndex(events) {
    const builder = buildIndex(events);
    let step;
    do { step = builder.next(); } while (!step.done);
    return step.value;
}

export class Replay {
    static async load(events, signal, progress) {
        const builder = buildIndex(events);
        let deadline = performance.now() + 12;
        for (;;) {
            signal.throwIfAborted();
            const step = builder.next();
            if (step.done) return new Replay(events, step.value);
            if (performance.now() >= deadline) {
                progress?.(step.value, events.length);
                if (globalThis.scheduler?.yield) await globalThis.scheduler.yield();
                else await new Promise(resolve => setTimeout(resolve, 0));
                deadline = performance.now() + 12;
            }
        }
    }

    constructor(events, index = immediateIndex(events)) {
        this.events = events;
        Object.assign(this, index);
        this.cursor = -1;
        this.state = newState();
        this.configure();
    }

    // Video export needs its own cursor but can share immutable events and checkpoints.
    fork() {
        const copy = Object.assign(Object.create(Replay.prototype), this);
        copy.state = copyState(this.state);
        return copy;
    }

    configure(day = '', mode = 'real', limit = 1500) {
        const events = this.events;
        let [start, end] = this.days.get(day) || [0, events.length - 1];
        this.original = events[end].t - events[start].t;
        this.changes = [];
        let firstDocument = -1;
        for (let i = start; i <= end; i++) {
            if (events[i].type !== 'edit') continue;
            if (firstDocument === -1) firstDocument = i;
            if (!events[i].snapshot) this.changes.push(i);
        }
        // A later recovery snapshot must never replace earlier edits at the start of playback.
        this.firstSnapshot = firstDocument >= 0 && events[firstDocument].snapshot ? firstDocument : -1;
        // Anchor typing to text changes. A held arrow key or browsing files is not a typing burst.
        // Keep a short lead-in and tail, including automatic caret updates and the key release.
        const margin = 225;
        if (mode === 'typing' && this.changes.length) {
            const first = this.changes[0], last = this.changes.at(-1);
            while (start + 1 < first && events[start + 1].t < events[first].t - margin) start++;
            while (end > last && events[end].t > events[last].t + margin) end--;
        }
        this.day = day;
        this.mode = mode;
        this.start = start;
        this.end = end;
        this.times = new Float64Array(end - start + 1);
        let elapsed = 0, lastActive = start;
        for (let i = start; i <= end; i++) {
            const e = events[i];
            const edit = e.type === 'edit' && !e.snapshot;
            if (mode === 'typing' && this.changes.length) {
                if (edit || i === end) {
                    const gap = e.t - events[lastActive].t;
                    const left = lastActive === start && start < this.changes[0] ? 0 : margin;
                    const kept = Math.min(left + margin, gap);
                    for (let j = lastActive + 1; j < i; j++) {
                        const delta = events[j].t - events[lastActive].t;
                        this.times[j - start] = elapsed + (gap === kept ? delta
                            : Math.min(left, delta) + Math.max(0, margin - (gap - delta)));
                    }
                    elapsed += kept;
                    lastActive = i;
                }
            } else if (i > start) {
                const gap = e.t - events[i - 1].t;
                elapsed += mode === 'real' ? gap : Math.min(limit, gap);
            }
            this.times[i - start] = elapsed;
        }
        this.duration = elapsed || 1;
    }

    timeAt(index) {
        return this.times[clamp(index, this.start, this.end) - this.start];
    }

    // Count only edits in the selected day. A key release or sessionEnd after an edit
    // still represents the same version of the text.
    editCountAt(index) {
        let lo = 0, hi = this.changes.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.changes[mid] <= index) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    stepIndex(index, direction) {
        const target = this.editCountAt(index) + direction;
        if (target <= 0) {
            const initial = Math.max(this.firstSnapshot, this.indexAt(0));
            const beforeEdit = (this.changes[0] ?? this.end + 1) - 1;
            return Math.max(this.start, Math.min(initial, beforeEdit));
        }
        return this.changes[target - 1] ?? this.end;
    }

    indexAt(ms) {
        let lo = 0, hi = this.times.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (this.times[mid] <= ms) lo = mid + 1;
            else hi = mid;
        }
        return this.start + Math.max(0, lo - 1);
    }

    /**
     * Smoothly interpolates recorded scroll coordinates between consecutive scroll samples
     * within the same session when they belong to a continuous scrolling motion.
     */
    interpolatedScroll(ms, path, minIndex = this.start, maxIndex = this.end) {
        const list = this.scrollsByPath.get(path);
        if (!list || list.length < 2) return null;
        const cur = this.indexAt(ms);
        let lo = 0, hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (list[mid] <= cur) lo = mid + 1;
            else hi = mid;
        }
        const prevIdx = list[lo - 1];
        const nextIdx = list[lo];
        if (prevIdx == null || nextIdx == null || prevIdx < minIndex || nextIdx > maxIndex) return null;
        const prev = this.events[prevIdx], next = this.events[nextIdx];
        if (prev.sid !== next.sid) return null;
        const realGap = next.t - prev.t;
        if (realGap <= 0 || realGap > 450) return null;
        const t0 = this.timeAt(prevIdx), t1 = this.timeAt(nextIdx);
        if (t1 <= t0) return null;
        const r = clamp((ms - t0) / (t1 - t0), 0, 1);
        const eased = realGap <= 100 ? r : r * r * (3 - 2 * r);
        return {
            x: Math.max(0, prev.x + (next.x - prev.x) * eased),
            y: Math.max(0, prev.y + (next.y - prev.y) * eased)
        };
    }

    /**
     * Returns currently held and recently pressed keys for the On-screen keyboard visualization.
     * A binary search finds the end of the visible window, then only nearby events are scanned.
     */
    keyboardState(ms, fadeMs = 260, minIndex = this.start, maxIndex = this.end) {
        const active = new Map();
        const list = this.keyEvents;
        if (!list.length) return active;
        const cur = Math.min(maxIndex, this.indexAt(ms));
        const curSid = this.events[cur]?.sid;
        let lo = 0, hi = list.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (list[mid] <= cur) lo = mid + 1;
            else hi = mid;
        }
        const endPos = lo - 1;
        if (endPos < 0) return active;

        const maxHold = 1800;
        const lookback = fadeMs + maxHold;
        let startPos = endPos;
        while (startPos > 0) {
            const prevIdx = list[startPos - 1];
            if (prevIdx < minIndex) break;
            if (curSid && this.events[prevIdx].sid !== curSid) break;
            if (ms - this.timeAt(prevIdx) > lookback) break;
            startPos--;
        }
        while (startPos <= endPos && list[startPos] < minIndex) startPos++;
        if (startPos > endPos) return active;

        const downAt = new Map();
        const lastHit = new Map();
        let lastKeystrokeMs = -Infinity;

        for (let p = startPos; p <= endPos; p++) {
            const idx = list[p];
            const ev = this.events[idx];
            if (curSid && ev.sid !== curSid) continue;
            const evTime = this.timeAt(idx);
            if (ev.focused === false || ev.type === 'fileSwitch') {
                downAt.clear();
                lastHit.clear();
                lastKeystrokeMs = -Infinity;
                continue;
            }
            if (ev.type === 'action') {
                if (evTime - lastKeystrokeMs <= 90) continue;
                for (const id of resolveKeyIds(ev)) {
                    lastHit.set(id, {timeMs:evTime});
                }
                continue;
            }
            lastKeystrokeMs = evTime;
            const [id, inferred] = resolveKeyIds(ev);
            if (!id) continue;
            if (ev.phase === 'down') {
                if (ev.editor !== 'vscode') downAt.set(id, evTime);
                lastHit.set(id, {timeMs:evTime});
                // A character alone cannot identify which Shift was pressed. An explicit
                // modifier wins, and an inferred flash must never create a second held key.
                if (inferred && !downAt.has('ShiftLeft') && !downAt.has('ShiftRight') &&
                        (ev.editor === 'vscode' || ev.modifiers == null || (ev.modifiers & 64))) {
                    lastHit.set(inferred, {timeMs:evTime});
                }
            } else {
                downAt.delete(id);
                lastHit.set(id, {timeMs:evTime});
            }
        }

        for (const [id, info] of lastHit) {
            const heldSince = downAt.get(id);
            if (heldSince !== undefined) {
                const heldAge = ms - heldSince;
                if (heldAge >= 0 && heldAge <= maxHold) {
                    active.set(id, { intensity: 1, held: true });
                    continue;
                }
                const age = ms - (heldSince + maxHold);
                if (age >= 0 && age < fadeMs) {
                    active.set(id, { intensity: 1 - age / fadeMs, held: false });
                }
            } else {
                const age = ms - info.timeMs;
                if (age >= 0 && age < fadeMs) {
                    active.set(id, { intensity: 1 - age / fadeMs, held: false });
                }
            }
        }
        return active;
    }

    wallTime(ms) {
        const i = this.indexAt(ms);
        if (i === this.end) return this.events[i].t;
        const fraction = (ms - this.timeAt(i)) / (this.timeAt(i + 1) - this.timeAt(i) || 1);
        return this.events[i].t + (this.events[i + 1].t - this.events[i].t) * clamp(fraction, 0, 1);
    }

    // Clip endpoints belong to the source recording. Percentages would drift across long
    // pauses when switching from real time to typing-only or choosing an export mode.
    clipBounds(from, to) {
        const boundary = (wall, upper) => {
            let lo = this.start, hi = this.end + 1;
            while (lo < hi) {
                const mid = (lo + hi) >>> 1;
                const t = this.events[mid].t;
                if (t < wall || (upper && t === wall)) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        };
        return {
            clipStart: from == null ? 0 : this.displayTimeAt(from),
            clipEnd: to == null ? this.duration : this.displayTimeAt(to),
            firstEvent: from == null ? this.start : boundary(from, false),
            lastEvent: to == null ? this.end : boundary(to, true) - 1
        };
    }

    displayTimeAt(wall) {
        const events = this.events;
        if (wall < events[this.start].t) return 0;
        if (wall >= events[this.end].t) return this.duration;
        let lo = this.start, hi = this.end;
        while (lo + 1 < hi) {
            const mid = (lo + hi) >>> 1;
            if (events[mid].t <= wall) lo = mid;
            else hi = mid;
        }
        const fraction = (wall - events[lo].t) / (events[hi].t - events[lo].t || 1);
        return this.timeAt(lo) + fraction * (this.timeAt(hi) - this.timeAt(lo));
    }

    seek(index) {
        index = clamp(index, 0, this.events.length - 1);
        const base = index - index % this.stride;
        if (index < this.cursor || this.cursor < base - 1) {
            this.state = copyState(this.checkpoints.get(base));
            this.cursor = base - 1;
        }
        while (this.cursor < index) {
            this.cursor++;
            apply(this.state, this.events[this.cursor], this.cursor);
        }
        return this.state;
    }
}
