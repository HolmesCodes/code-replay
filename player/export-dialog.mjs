import { language, plural, tr } from './i18n.mjs';
import { formatTime, clamp } from './model.mjs';
import { download, exportVideo, estimatedBytes, videoSupport, formatUnavailable } from './export.mjs';
import { MAX_VIDEO_BYTES, WARN_VIDEO_BYTES, VideoSizeError } from './container.mjs';
import { activeFrameCount } from './clips.mjs';
import { clipCount } from './timeline.mjs';

const $ = id => document.getElementById(id);

export const emptyClip = () => tr('Фрагмент пропущен в этом режиме. Выберите реальное время.',
    'This mode skips the selected clip. Switch to real time.');

export function bindExportDialog({current, trim, options, shortMode, pause, toast}) {
    let video, job, videoKeyTouched = false;

    function syncKeyboardPosition() {
        $('videoKeyboardPosRow').hidden = $('videoKeyDisplay').value !== 'keyboard';
    }

    function videoOptions() {
        const fps = +$('fps').value;
        const mode = $('lengthMode').value;
        const [width, height] = $('resolution').value.split('x').map(Number);
        const plan = trim.plan(video);
        const span = plan.duration;
        const rate = mode === 'natural' ? +$('speed').value : mode === 'original' ? 1 : 0;
        const seconds = rate ? span / 1000 / rate : +$('seconds').value;
        const holdEnd = rate ? 0 : clamp(Number($('holdEnd').value) || 0, 0, 5);
        return {
            ...options(), fps, width, height, format: $('format').value, seconds, holdEnd,
            plan, rate, chrome: $('chrome').checked,
            keyDisplay: $('videoKeyDisplay').value,
            keyboardPos: $('videoKeyboardPos').value
        };
    }
    function estimate() {
        if (video.mode !== $('videoMode').value) video.configure(video.day, $('videoMode').value, shortMode());
        $('holdRow').hidden = $('secondsRow').hidden = $('lengthMode').value !== 'target';
        syncKeyboardPosition();
        const opts = videoOptions();
        const { seconds, fps, plan } = opts;
        const frames = Math.max(2, Math.round(seconds * fps));
        const estimate = $('estimate');
        const warnings = [];
        let blocked = false;
        if (!Number.isFinite(seconds) || seconds <= 0 || ($('lengthMode').value === 'target' && !$('seconds').validity.valid)) {
            $('estimate').textContent = tr('Укажите длительность от 1 до 3600 секунд.', 'Enter a duration between 1 and 3600 seconds.');
            $('codecNotice').hidden = true;
            $('render').disabled = true;
            supportTicket++;
            return;
        }
        if (!plan.duration || activeFrameCount(frames, seconds, opts.holdEnd) < plan.parts.length) {
            warnings.push(!plan.duration ? emptyClip() : tr('Увеличьте длительность, чтобы показать каждый фрагмент.',
                'Increase duration to include a frame for every clip.'));
            blocked = true;
        } else if (plan.skipped) {
            warnings.push(tr('В этом режиме часть фрагментов пропущена. Чтобы оставить их, выберите реальное время.',
                'This mode skips some clips. Choose Real time to include them.'));
        }
        const size = estimatedBytes(opts);
        if (size >= MAX_VIDEO_BYTES) { warnings.push(new VideoSizeError().message); blocked = true; }
        else if (size > WARN_VIDEO_BYTES) warnings.push(tr('Большое видео. Закройте лишние вкладки перед экспортом.',
            'Large video. Close unused tabs before export.'));
        estimate.textContent = preciseSpan(plan.duration) + ' → ' + (frames / fps).toLocaleString(language,{maximumFractionDigits:3}) +
            tr(' с · ', ' s · ') + frames.toLocaleString(language) + tr(' ' + ({one:'кадр',few:'кадра',many:'кадров',other:'кадра'}[plural.select(frames)]), ' frames');
        $('summary').textContent = $('day').selectedOptions[0].text + ' · ' +
            (trim.active ? clipCount(plan.parts.length) : tr('Вся запись','Whole recording'));
        const ticket = ++supportTicket;
        const status = $('codecNotice');
        function show() {
            status.textContent = warnings.join(' ');
            status.hidden = !warnings.length;
            $('render').disabled = blocked || Boolean(job);
        }
        show();
        videoSupport(opts).then(mode => {
            if (ticket !== supportTicket || job) return;
            if (mode === 'missing') { warnings.push(formatUnavailable(opts.format)); blocked = true; }
            if (mode === 'approximate') warnings.push(tr('Браузер запишет видео в реальном времени. Длительность будет приблизительной.',
                'This browser will record in real time. Duration will be approximate.'));
            show();
        });
    }
    let supportTicket = 0;
    const preciseSpan = t => formatTime(t, t < 1000);
    $('videoKeyDisplay').onchange = $('videoKeyboardPos').onchange = () => {
        videoKeyTouched = true;
        syncKeyboardPosition();
    };
    $('export').onclick = () => {
        const replay = current();
        if (!replay) return;
        pause();
        video = replay.fork();
        $('videoMode').value = replay.mode;
        if (!videoKeyTouched) {
            $('videoKeyDisplay').value = $('keyDisplay').value === 'keyboard' ? 'keyboard' : 'none';
            $('videoKeyboardPos').value = $('keyboardPos').value;
        }
        syncKeyboardPosition();
        $('error').textContent = '';
        $('progress').hidden = true;
        $('save').showModal();
        estimate();
    };
    $('options').oninput = estimate;
    $('cancel').onclick = document.querySelector('#save .close').onclick = () => job ? job.abort() : $('save').close();
    $('save').onclose = () => {
        if ($('save').open) return;
        video = null;
        supportTicket++;
    };
    $('save').oncancel = e => { if (job) { e.preventDefault(); job.abort(); } };
    $('render').onclick = async () => {
        const opts = videoOptions();
        if (!opts.plan.duration) {
            $('error').textContent = emptyClip();
            return;
        }
        if (video.mode === 'typing' && !opts.plan.parts.some(p => video.editCountAt(p.lastEvent) > video.editCountAt(p.firstEvent - 1))) {
            $('error').textContent = tr('За этот период нет правок. Выберите другой день или режим.', 'No edits in this period. Select a different day or mode.');
            return;
        }
        if ($('lengthMode').value === 'target' && !$('seconds').reportValidity()) return;
        if (opts.seconds <= 0 || !Number.isFinite(opts.seconds)) {
            $('error').textContent = tr('Укажите длительность в секундах.', 'Enter a duration in seconds.');
            return;
        }
        job = new AbortController();
        $('options').disabled = $('render').disabled = $('html').disabled = true;
        $('progress').hidden = false;
        $('progress').value = 0;
        $('error').textContent = '';
        let approximate = false;
        opts.onFallback = () => {
            approximate = true;
            $('estimate').textContent = tr('Запись в реальном времени. Оставьте вкладку открытой. Длительность будет приблизительной.',
                'Recording in real time. Keep this tab open. The duration will be approximate.');
        };
        try {
            const blob = await exportVideo(video, opts, value => $('progress').value = value, job.signal);
            job.signal.throwIfAborted();
            const ext = blob.type.includes('webm') ? 'webm' : 'mp4';
            download(blob, 'code-replay.' + ext);
            $('save').close();
            const sizeMb = (blob.size / 1048576).toFixed(1) + tr(' МБ', ' MiB');
            if (approximate) {
                toast(ext.toUpperCase() + ' · ' + sizeMb + tr(' · длительность приблизительная', ' · approximate duration'), 8000);
            } else {
                toast(tr('Видео готово (', 'Video ready (') + ext.toUpperCase() + ') · ' + sizeMb);
            }
        } catch (error) {
            $('error').textContent = job.signal.aborted ? tr('Экспорт остановлен.', 'Export stopped.') : error.message;
        } finally {
            job = null;
            $('options').disabled = $('render').disabled = $('html').disabled = false;
            $('progress').hidden = true;
            if ($('save').open) estimate();
        }
    };
}
