import { tr, language } from './i18n.mjs';
import { clamp, formatTime } from './model.mjs';
import { clipPlan, CutList } from './clips.mjs';
import { clockText } from './render.mjs';

const $ = id => document.getElementById(id);
const precise = value => formatTime(value, true);
const pct = n => (n * 100) + '%';
const formatter = new Intl.PluralRules('ru');

export function clipCount(n) {
    const suffix = { one:'фрагмент', few:'фрагмента', many:'фрагментов', other:'фрагмента' }[formatter.select(n)];
    return n.toLocaleString(language) + ' ' + tr(suffix, n === 1 ? 'clip' : 'clips');
}

// A day and the combined timeline keep independent edit histories. No action mutates
// the replay, the original inputs, or data and HTML exports.
export class TimelineEditor {
    scopes = new Map();
    editing = false;
    drag = null;
    scale = 1;
    left = 0;

    constructor(actions) {
        this.actions = actions;
        $('editClips').onclick = () => this.setEditing(!this.editing);
        $('doneCuts').onclick = () => this.setEditing(false);
        $('previewCuts').onclick = () => {
            this.actions.pause();
            this.actions.seek(0);
            this.actions.play();
        };
        $('keepCut').onclick = () => this.change(() => this.cuts.apply());
        $('removeCut').onclick = () => this.change(() => this.cuts.apply('cut'));
        $('undoCut').onclick = () => this.change(() => this.cuts.undo());
        $('redoCut').onclick = () => this.change(() => this.cuts.redo());
        $('clearTrim').onclick = () => this.change(() => this.cuts.clear());
        $('markIn').onclick = () => this.mark(0);
        $('markOut').onclick = () => this.mark(1);
        const track = $('track');
        track.onpointerdown = e => this.start(e);
        track.onpointermove = e => this.move(e);
        track.onpointercancel = e => this.release(e, true);
        track.onpointerup = e => this.release(e, false);
        track.onpointerleave = () => { if (!this.drag) $('hint').hidden = true; };
        track.onkeydown = e => this.adjust(e);
        track.onlostpointercapture = e => this.release(e,true);
        $('zoomIn').onclick = () => this.zoom(this.scale * 2);
        $('zoomOut').onclick = () => this.zoom(this.scale / 2);
        $('zoomFit').onclick = () => this.zoom(1);
        const bar = $('overview');
        const pan = e => {
            const rect = bar.getBoundingClientRect();
            const t = (e.clientX - rect.x) * this.replay.duration / rect.width;
            this.pan(t - this.span / 2);
        };
        bar.onpointerdown = e => {
            if (e.button !== 0) return;
            this.actions.pause();
            bar.setPointerCapture(e.pointerId);
            pan(e);
        };
        bar.onpointermove = e => { if (bar.hasPointerCapture(e.pointerId)) pan(e); };
        bar.onkeydown = e => {
            if (e.code !== 'ArrowLeft' && e.code !== 'ArrowRight') return;
            e.preventDefault();
            e.stopPropagation();
            this.actions.pause();
            this.pan(this.left + (e.code === 'ArrowRight' ? 1 : -1) * this.span / 3);
        };
        $('seek').oninput = () => {
            if (this.replay && !this.drag) actions.seek(+$('seek').value / 1e6 * this.replay.duration);
        };
    }

    bind(replay, reset) {
        this.replay = replay;
        this.scale = 1;
        this.left = 0;
        if (reset) {
            this.scopes.clear();
            this.editing = false;
        }
        const [first, last] = replay.days.get(replay.day) || [0, replay.events.length - 1];
        if (!this.scopes.has(replay.day)) {
            this.scopes.set(replay.day, new CutList(replay.events[first].t, replay.events[last].t));
        }
        this.cuts = this.scopes.get(replay.day);
        this.drag = null;
        this.update();
    }

    get active() { return this.cuts?.active; }
    get span() { return this.replay.duration / this.scale; }
    get maxScale() { return Math.max(1, 2 ** Math.floor(Math.log2(this.replay.duration / 500))); }
    ratio(ms) { return (ms - this.left) / this.span; }

    zoom(scale) {
        this.actions.pause();
        const draft = this.cuts.draft;
        const center = draft ? (this.replay.displayTimeAt(draft[0]) + this.replay.displayTimeAt(draft[1])) / 2 :
            this.actions.time();
        const focus = center >= this.left && center <= this.left + this.span ? center : this.left + this.span / 2;
        this.scale = clamp(scale, 1, this.maxScale);
        this.pan(focus - this.span / 2);
    }

    pan(left) {
        this.left = clamp(left, 0, this.replay.duration - this.span);
        this.actions.redraw();
    }

    showPosition(ms, follow) {
        const pos = this.ratio(ms);
        if (follow && !this.drag && this.scale > 1 && (pos < 0 || pos > 1)) {
            this.pan(ms - this.span / 3);
            return;
        }
        $('head').hidden = pos < 0 || pos > 1;
        $('head').style.left = $('fill').style.width = pct(clamp(pos,0,1));
    }

    plan(replay = this.replay) { return clipPlan(replay, this.cuts); }

    change(edit) {
        if (!this.cuts) return;
        this.actions.pause();
        edit();
        this.update();
    }

    setEditing(value) {
        this.change(() => {
            if (!value && this.cuts.draft) this.cuts.apply();
            this.editing = value;
            if (!value && this.scale > 1) this.zoom(1);
        });
    }

    shortcut(e) {
        if (e.ctrlKey || e.metaKey) {
            if (!this.editing || e.code !== 'KeyZ') return false;
            $(e.shiftKey ? 'redoCut' : 'undoCut').click();
        } else if (e.code === 'KeyT') this.setEditing(!this.editing);
        else if (this.editing && ['Equal','Minus','Digit0'].includes(e.code)) {
            this.zoom(e.code === 'Digit0' ? 1 : this.scale * (e.code === 'Equal' ? 2 : 0.5));
        }
        else if (this.editing && e.code === 'Escape') {
            if (this.cuts.draft) this.change(() => { this.cuts.draft = null; });
            else this.setEditing(false);
        } else if (this.editing && this.cuts.draft && (e.code === 'Backspace' || e.code === 'Delete')) {
            $('removeCut').click();
        } else return false;
        return true;
    }

    mark(edge) {
        if (!this.cuts) return;
        this.change(() => {
            const here = this.replay.wallTime(this.actions.time());
            const cuts = this.cuts;
            const separate = this.editing || cuts.parts.length > 1;
            const pair = (cuts.draft || (separate ? cuts.full[0] : cuts.parts[0])).slice();
            pair[edge] = here;
            if (pair[0] >= pair[1]) {
                this.actions.toast(tr('Начало должно быть раньше конца.', 'The start must come before the end.'));
            } else if (separate) {
                this.editing = true;
                cuts.select(...pair);
            } else cuts.commit([pair]);
        });
    }

    // Labels and overlays live on the source timeline. Omit ranges removed by the current time mode.
    update() {
        if (!this.cuts) return;
        const {cuts, editing, replay} = this;
        const parts = this.drag?.preview || cuts.parts;
        const plan = this.drag?.preview ? clipPlan(replay, {active:true,effective:parts}) : this.plan();
        const draft = cuts.draft;
        const edited = cuts.edited || !!this.drag?.preview;
        const toTime = t => replay.displayTimeAt(t);
        const toRatio = t => this.ratio(toTime(t));
        $('zoomFit').textContent = this.scale + '×';
        $('zoomOut').disabled = $('zoomFit').disabled = this.scale === 1;
        $('zoomIn').disabled = this.scale >= this.maxScale;
        $('overview').hidden = this.scale === 1;
        if (this.scale > 1) {
            $('timelineWindow').style.left = 'min(calc(100% - 3px),' + pct(this.left / replay.duration) + ')';
            $('timelineWindow').style.width = pct(1 / this.scale);
            $('overview').setAttribute('aria-valuenow',String(Math.round(this.left * 100 / (replay.duration - this.span))));
            $('overview').setAttribute('aria-valuetext',precise(this.left) + ' – ' + precise(this.left + this.span));
        }
        $('track').classList.toggle('editing', editing);
        $('editClips').setAttribute('aria-pressed', String(editing));
        $('cutBar').hidden = !editing;
        $('trimLabel').hidden = $('clearTrim').hidden = !cuts.active;
        $('trimLabel').textContent = plan.parts.length === 1 ?
            precise(plan.parts[0].clipStart) + ' – ' + precise(plan.parts[0].clipEnd) :
            clipCount(plan.parts.length) + ' · ' + precise(plan.duration);
        $('cutInfo').textContent = draft ? precise(toTime(draft[0])) + ' – ' + precise(toTime(draft[1])) :
            tr('Выделите фрагмент на шкале', 'Drag across the timeline to select');
        $('keepCut').textContent = edited ? tr('Добавить', 'Add clip') : tr('Оставить', 'Keep');
        $('keepCut').disabled = !draft;
        $('removeCut').disabled = !draft || !cuts.proposed('cut').length ||
            !parts.some(([a,b]) => a < draft[1] && b > draft[0]);
        $('undoCut').disabled = !draft && !cuts.past.length;
        $('redoCut').disabled = !!draft || !cuts.future.length;
        $('previewCuts').disabled = !plan.duration;
        const layer = $('ranges');
        const width = layer.clientWidth;
        layer.replaceChildren();
        const region = (left, right, cls) => {
            left = Math.max(left,0);
            right = Math.min(right,1);
            if (right <= left) return;
            const area = document.createElement('div');
            area.className = cls;
            area.style.left = pct(left);
            area.style.width = pct(right - left);
            layer.append(area);
            return area;
        };
        const handle = (index, edge, t) => {
            if (toRatio(t) < 0 || toRatio(t) > 1) return;
            const element = document.createElement('span');
            element.dataset.index = index;
            element.dataset.edge = edge;
            element.className = 'handle' + (index < 0 ? ' draft' : '');
            element.style.left = pct(toRatio(t));
            element.tabIndex = 0;
            element.setAttribute('role','slider');
            const name = edge ? tr('Конец', 'End') : tr('Начало', 'Start');
            element.setAttribute('aria-label', name + (index < 0 ? '' : ' ' + (index + 1)));
            element.setAttribute('aria-valuemin', '0');
            element.setAttribute('aria-valuemax', String(Math.ceil(replay.duration)));
            element.setAttribute('aria-valuenow', String(Math.round(toTime(t))));
            element.setAttribute('aria-valuetext', precise(toTime(t)));
            layer.append(element);
        };
        let cursor = 0;
        if (edited) {
            parts.forEach(([a,b], i) => {
                const left = toRatio(a), right = toRatio(b);
                region(cursor, left, 'removed');
                const kept = region(left, right, 'kept');
                if (kept && editing) {
                    if ((Math.min(right,1) - Math.max(left,0)) * width > 48) kept.textContent = i + 1;
                    if (!draft) { handle(i, 0, a); handle(i, 1, b); }
                }
                cursor = right;
            });
            region(cursor, 1, 'removed');
        }
        if (draft) {
            region(toRatio(draft[0]), toRatio(draft[1]), 'selection');
            handle(-1, 0, draft[0]);
            handle(-1, 1, draft[1]);
        }
    }

    pointer(e) {
        const rect = $('track').getBoundingClientRect();
        const ratio = clamp((e.clientX - rect.left) / rect.width, 0, 1);
        const time = this.left + ratio * this.span;
        const at = this.replay.wallTime(time);
        $('hint').hidden = false;
        $('hint').textContent = precise(time) + ' · ' + clockText(at);
        const margin = Math.min(rect.width / 2, $('hint').offsetWidth / 2);
        $('hint').style.left = clamp(rect.width * ratio, margin, rect.width - margin) + 'px';
        return { time, at, y:e.clientY - rect.top };
    }

    start(e) {
        if (!this.replay || this.drag || e.button !== 0) return;
        e.preventDefault();
        const handle = e.target.closest('.handle');
        const {at, time, y} = this.pointer(e);
        const resume = this.actions.playing();
        this.actions.pause();
        $('track').setPointerCapture(e.pointerId);
        if (e.shiftKey && !this.editing) this.setEditing(true);
        const selecting = this.editing && y < 36;
        this.drag = {
            id:e.pointerId, x:e.clientX, start:at, previous:this.cuts.draft, resume,
            type:handle ? 'resize' : selecting ? 'select' : 'seek',
            index:Number(handle?.dataset.index), edge:Number(handle?.dataset.edge)
        };
        if (!handle) this.actions.seek(time);
    }

    move(e) {
        if (!this.replay) return;
        const {time, at} = this.pointer(e);
        const drag = this.drag;
        if (!drag || drag.id !== e.pointerId) return;
        if (drag.type === 'select' && (drag.moved || Math.abs(drag.x - e.clientX) > 3)) {
            drag.moved = true;
            this.cuts.select(drag.start, at);
            this.update();
        } else if (drag.type === 'resize') {
            if (drag.index < 0) this.cuts.select(drag.previous[1 - drag.edge], at);
            else drag.preview = this.cuts.resized(drag.index, drag.edge, at);
            this.update();
        }
        this.actions.seek(time);
    }

    release(e, cancel) {
        const drag = this.drag;
        if (!drag || drag.id !== e.pointerId) return;
        this.drag = null;
        if ($('track').hasPointerCapture(e.pointerId)) $('track').releasePointerCapture(e.pointerId);
        if (cancel) this.cuts.draft = drag.previous;
        else if (drag.preview) this.cuts.commit(drag.preview);
        $('hint').hidden = true;
        this.update();
        if (drag.type === 'seek' && drag.resume && this.actions.time() < this.replay.duration) this.actions.play();
    }

    adjust(e) {
        if (!e.target.matches('.handle') || !['ArrowLeft','ArrowRight'].includes(e.code)) return;
        e.preventDefault();
        e.stopPropagation();
        const index = +e.target.dataset.index, edge = +e.target.dataset.edge;
        const bounds = index < 0 ? this.cuts.draft : this.cuts.parts[index];
        const delta = (e.code === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 1000 : e.altKey ? 1 : 50);
        const time = clamp(this.replay.displayTimeAt(bounds[edge]) + delta, 0, this.replay.duration);
        const at = this.replay.wallTime(time);
        this.change(() => {
            if (index < 0) this.cuts.select(bounds[1 - edge], at);
            else this.cuts.commit(this.cuts.resized(index, edge, at));
        });
        this.actions.seek(time);
        $('ranges').querySelector('[data-index="' + index + '"][data-edge="' + edge + '"]')?.focus();
    }
}
