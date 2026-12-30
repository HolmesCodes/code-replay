import { language, tr, kindLabel } from './i18n.mjs';
import { download } from './export.mjs';
import { exportLogs } from './background.mjs';

const $ = id => document.getElementById(id);

// Statistics and local JSONL export
function card(value, label) {
    const el = document.createElement('div');
    el.className = 'statCard';
    const b = document.createElement('b');
    b.textContent = value;
    const s = document.createElement('span');
    s.textContent = label;
    el.append(b, s);
    return el;
}

export function bindDataDialog(current, pause) {
    $('showData').onclick = () => {
        const {replay} = current();
        if (!replay) return;
        pause();
        const s = replay.stats;
        const ms = stat => stat ? stat.medianMs.toLocaleString(language) + tr(' мс', ' ms') : '—';
        const seconds = Math.round(s.activeSeconds);
        const active = seconds < 60 ? s.activeSeconds.toLocaleString(language) + tr(' с', ' s') :
            seconds < 3600 ? Math.floor(seconds / 60) + tr(' мин ', ' min ') + seconds % 60 + tr(' с', ' s') :
            Math.floor(seconds / 3600) + tr(' ч ', ' h ') + Math.floor(seconds / 60) % 60 + tr(' мин', ' min');
        const grid = $('statistics');
        grid.replaceChildren(
            card(s.totalEvents.toLocaleString(language), tr('Всего событий', 'Events')),
            card(s.totalEdits.toLocaleString(language), tr('Правок', 'Edits')),
            card(s.sessions + ' / ' + s.files, tr('Сеансы / файлы', 'Sessions / files')),
            card((s.byType.keystroke || 0).toLocaleString(language), tr('Нажатия и отпускания клавиш', 'Key presses and releases')),
            card((s.byType.scroll || 0).toLocaleString(language) + ' / ' + (s.byType.caret || 0).toLocaleString(language),
                tr('Прокрутка / движения курсора', 'Scrolls / caret movements')),
            card(active, tr('Время набора', 'Active typing time')),
            card(s.wpm != null ? s.wpm + ' WPM' : '—', tr('Скорость набора', 'Typing speed')),
            card(ms(s.hold), tr('Удержание клавиши (медиана)', 'Median key hold')),
            card(ms(s.flight), tr('От отпускания до нажатия (медиана)', 'Median release to next press')),
            card(ms(s.interDown), tr('Интервал между нажатиями (медиана)', 'Median time between presses'))
        );
        $('dataStatus').hidden = true;
        const pills = $('editKinds');
        pills.replaceChildren();
        for (const [k, v] of Object.entries(s.byEditKind).sort((a, b) => b[1] - a[1])) {
            const pill = document.createElement('span');
            pill.className = 'kindPill';
            pill.textContent = (kindLabel(k) || k) + ' ' + v.toLocaleString(language);
            pills.append(pill);
        }
        $('dataDialog').showModal();
    };
    let dataJob;
    $('downloadMl').onclick = () => saveData(true);
    $('downloadRaw').onclick = () => saveData(false);
    $('dataDialog').onclose = () => dataJob?.abort();
    async function saveData(training) {
        const {replay, sources} = current();
        if (!sources || dataJob) return;
        dataJob = new AbortController();
        const status = $('dataStatus');
        status.hidden = false;
        status.textContent = tr('Готовлю файл. Закройте окно, чтобы отменить.', 'Preparing file. Close this dialog to cancel.');
        $('downloadMl').disabled = $('downloadRaw').disabled = true;
        try {
            const blob = await exportLogs(sources, replay.events, training, dataJob.signal);
            dataJob.signal.throwIfAborted();
            download(blob, training ? 'code-replay-ml-dataset.jsonl' : 'code-replay-events.jsonl');
            status.textContent = tr('Файл готов.', 'File ready.');
        } catch (e) {
            if (!dataJob.signal.aborted) status.textContent = e.message;
        } finally {
            dataJob = null;
            $('downloadMl').disabled = $('downloadRaw').disabled = false;
        }
    }
}
