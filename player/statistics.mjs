import { readLogs } from './logs.mjs';

function metricStats(values) {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const mid = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    const p90 = values[Math.floor(values.length * 0.9)];
    return { count: values.length, meanMs:+mean.toFixed(2), medianMs:+median.toFixed(2), p90Ms:+p90.toFixed(2) };
}

function sample(values, value) {
    if (Number.isFinite(value) && value >= 0 && value < 10000) values.push(value);
}

// Consume the canonical, deduplicated replay stream once. Computing statistics never
// needs the original JSON strings or a second copy of the decompressed recording.
export function statistics(events) {
    const byType = Object.create(null);
    const byEditKind = Object.create(null);
    const sessions = new Set(), files = new Set();
    const holds = [], flights = [], interDowns = [];
    let typedChars = 0, activeTypingMs = 0, lastEdit, recoveries = 0;
    let keySession, keyPath, down, up;
    for (const e of events) {
        byType[e.type] = (byType[e.type] || 0) + 1;
        sessions.add(e.sid);
        if (e.path) files.add(e.path);
        if (keySession !== e.sid || e.type === 'fileSwitch' || e.focused === false || (e.path && e.path !== keyPath)) {
            keySession = e.sid;
            keyPath = e.path;
            down = up = null;
        }
        const now = e.mono ?? e.stamp;
        if (e.type === 'keystroke') {
            sample(holds, e.holdMs);
            const press = e.phase === 'down' && !e.isAutoRepeat;
            sample(flights, e.flightMs ?? (press && up != null ? now - up : null));
            sample(interDowns, e.interDownMs ?? (press && down != null ? now - down : null));
            if (press) down = now;
            if (e.phase === 'up') up = now;
        }
        if (e.type !== 'edit') continue;
        if (e.snapshot) {
            if (e.kind === 'recovery') recoveries++;
            continue;
        }
        byEditKind[e.kind] = (byEditKind[e.kind] || 0) + 1;
        if (e.kind === 'typing' || e.kind === 'newline') {
            for (const _ of e.text) typedChars++;
        }
        if (lastEdit?.sid === e.sid) {
            const gap = now - (lastEdit.mono ?? lastEdit.stamp);
            if (gap > 0 && gap <= 5000) activeTypingMs += gap;
        }
        lastEdit = e;
    }
    const totalEdits = Object.values(byEditKind).reduce((a,b) => a + b, 0);
    const deletions = (byEditKind.delete || 0) + (byEditKind.undo || 0);
    return {
        totalEvents:events.length, sessions:sessions.size, files:files.size, totalEdits, recoveries, byType, byEditKind,
        wpm:activeTypingMs > 1000 ? Math.round(typedChars * 12000 / activeTypingMs) : null,
        activeSeconds:+(activeTypingMs / 1000).toFixed(1),
        correctionRate:totalEdits ? +(deletions * 100 / totalEdits).toFixed(1) : 0,
        hold:metricStats(holds), flight:metricStats(flights), interDown:metricStats(interDowns)
    };
}

export function analyzeDataset(inputs) {
    return statistics(readLogs(inputs));
}
