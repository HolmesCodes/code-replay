import { clamp } from './model.mjs';

// Keep boundaries on the source clock. Display time changes with playback mode and pause length.
function merge(parts) {
    const result = [];
    for (const [a, b] of parts.slice().sort((x, y) => x[0] - y[0])) {
        if (b <= a) continue;
        const previous = result.at(-1);
        if (previous && a <= previous[1]) previous[1] = Math.max(previous[1], b);
        else result.push([a, b]);
    }
    return result;
}

function subtract(parts, [left, right]) {
    const result = [];
    for (const [a, b] of parts) {
        if (a < left) result.push([a, Math.min(b, left)]);
        if (b > right) result.push([Math.max(a, right), b]);
    }
    return result;
}

const equal = (a, b) => a.length === b.length && a.every(([lo, hi], i) => lo === b[i][0] && hi === b[i][1]);

export class CutList {
    constructor(first, last) {
        this.full = [[first, last]];
        this.parts = this.full;
        this.past = [];
        this.future = [];
        this.draft = null;
    }

    get edited() { return !equal(this.parts, this.full); }
    get active() { return this.edited || this.draft !== null; }
    get effective() { return this.draft ? this.proposed('keep') : this.parts; }

    select(a, b) {
        const [start, end] = this.full[0];
        const from = clamp(Math.min(a, b), start, end);
        const to = clamp(Math.max(a, b), start, end);
        this.draft = Number.isFinite(to - from) && to > from ? [from, to] : null;
    }

    proposed(action) {
        if (!this.draft) return this.parts;
        if (action === 'cut') return subtract(this.parts, this.draft);
        return this.edited ? merge([...this.parts, this.draft]) : [this.draft];
    }

    commit(next) {
        if (!next.length || next.some(([a, b]) => !Number.isFinite(b - a) || b <= a ||
            a < this.full[0][0] || b > this.full[0][1])) return false;
        this.draft = null;
        const parts = merge(next);
        if (!equal(this.parts, parts)) {
            this.past.push(this.parts);
            if (this.past.length > 100) this.past.shift();
            this.future.length = 0;
            this.parts = parts;
        }
        return true;
    }

    apply(action = 'keep') { return this.commit(this.proposed(action)); }
    clear() { this.draft = null; this.commit(this.full); }

    undo() {
        if (this.draft) { this.draft = null; return; }
        if (!this.past.length) return;
        this.future.push(this.parts);
        this.parts = this.past.pop();
    }

    redo() {
        if (!this.future.length) return;
        this.draft = null;
        this.past.push(this.parts);
        this.parts = this.future.pop();
    }

    // Called while dragging. Only commit on release, so a drag is one undo operation.
    resized(index, edge, value) {
        const result = this.parts.slice();
        const [from, to] = result[index];
        const left = this.parts[index - 1]?.[1] ?? this.full[0][0];
        const right = this.parts[index + 1]?.[0] ?? this.full[0][1];
        const step = Math.min(1, to - from);
        result[index] = edge === 0 ? [clamp(value, left, to - step), to] : [from, clamp(value, from + step, right)];
        return result;
    }
}

export function clipPlan(replay, cuts) {
    const bounds = cuts?.active ? cuts.effective : [[null, null]];
    const parts = [];
    let duration = 0;
    for (const [from, to] of bounds) {
        const clip = replay.clipBounds(from, to);
        if (clip.clipEnd <= clip.clipStart) continue;
        parts.push({ ...clip, offset:duration });
        duration += clip.clipEnd - clip.clipStart;
    }
    return { parts, duration, skipped:bounds.length - parts.length };
}

// The join belongs to the next range. The last sample belongs to the end of the last range.
export function clipAt(plan, elapsed) {
    let lo = 0, hi = plan.parts.length;
    while (lo + 1 < hi) {
        const mid = (lo + hi) >>> 1;
        if (plan.parts[mid].offset <= elapsed) lo = mid;
        else hi = mid;
    }
    const part = plan.parts[lo];
    return { part, time:clamp(part.clipStart + elapsed - part.offset, part.clipStart, part.clipEnd) };
}

export function clipPosition(plan, time) {
    for (const part of plan.parts) {
        if (time < part.clipEnd) return part.offset + Math.max(0, time - part.clipStart);
    }
    return plan.duration;
}

export function activeFrameCount(frames, seconds, hold) {
    const tail = clamp(hold || 0, 0, Math.min(5, seconds * 0.35));
    return Math.min(frames, Math.max(2, Math.round((1 - tail / seconds) * frames)));
}

// Round cumulative boundaries once. Reserve at least one frame per included range so a
// short part of a long timelapse cannot silently disappear between two frame timestamps.
export function framePlan(plan, frames, seconds, hold, rate, fps) {
    const count = activeFrameCount(frames, seconds, rate ? 0 : hold);
    if (!plan.parts.length || count < plan.parts.length) throw new RangeError('Not enough frames for the selection');
    let first = 0;
    const ranges = plan.parts.map((part, i) => {
        const remaining = plan.parts.length - 1 - i;
        const end = part.offset + part.clipEnd - part.clipStart;
        const limit = remaining ? clamp(Math.round(count * end / plan.duration), first + 1, count - remaining) : count;
        const range = { ...part, first, limit };
        first = limit;
        return range;
    });
    let cursor = 0;
    const speedScale = Math.max(0.25, rate || plan.duration * fps / (count * 1000));
    return i => {
        while (cursor + 1 < ranges.length && i >= ranges[cursor].limit) cursor++;
        while (cursor > 0 && i < ranges[cursor].first) cursor--;
        const range = ranges[cursor];
        const span = range.clipEnd - range.clipStart;
        const localFrame = i - range.first;
        const delta = rate > 0 ? localFrame * 1000 * rate / fps : span * localFrame / Math.max(1, range.limit - range.first - 1);
        const time = i >= range.limit - 1 ? range.clipEnd : range.clipStart + Math.min(delta, span);
        return { ...range, time, speedScale, progress:(range.offset + time - range.clipStart) / plan.duration };
    };
}
