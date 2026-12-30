import { tr } from './i18n.mjs';
import * as mp4 from 'mp4-muxer';
import * as webm from 'webm-muxer';
import { videoFrame } from './render.mjs';
import { framePlan } from './clips.mjs';
import { MAX_VIDEO_BYTES, VideoBuffer, VideoSizeError } from './container.mjs';

export function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.style.display = 'none';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

const bitrate = ({width,height,fps}) => Math.round(width * height * 3.8 * (fps / 30) ** 0.6);
export const estimatedBytes = options => Math.ceil(bitrate(options) * options.seconds / 8);

function candidates(options) {
    const { width, height, fps, format } = options;
    const codecs = format === 'mp4'
        ? ['avc1.42002a', 'avc1.42e02a', ...(width * height <= 1280 * 720 && fps <= 30 ? ['avc1.42001f'] : []),
            'avc1.4d002a', 'avc1.64002a']
        : ['vp09.00.41.08', 'vp8'];
    const list = [];
    // Baseline can encode in quality mode without B-frames. Main and High must keep presentation order.
    for (const latencyMode of ['quality', 'realtime']) {
        for (const codec of codecs) {
            if (latencyMode === 'quality' && /^avc1\.(4d|64)/i.test(codec)) continue;
            const config = {codec, width, height, framerate:fps, bitrate:bitrate(options), latencyMode};
            if (format === 'mp4') config.avc = {format:'avc'};
            list.push(config);
        }
    }
    return list;
}

function recordingMime(format) {
    if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) return null;
    const formats = format === 'mp4' ? ['video/mp4;codecs=avc1', 'video/mp4']
        : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    return formats.find(m => MediaRecorder.isTypeSupported(m)) || null;
}

const supported = new Map();
async function canEncode(config) {
    if (!window.VideoEncoder || !window.VideoFrame) return false;
    const key = JSON.stringify(config);
    if (!supported.has(key)) {
        const test = Promise.resolve().then(() => VideoEncoder.isConfigSupported(config)).then(s => s.supported, () => false);
        supported.set(key, test);
    }
    return supported.get(key);
}

export async function videoSupport(options) {
    for (const config of candidates(options)) if (await canEncode(config)) return 'exact';
    return recordingMime(options.format) ? 'approximate' : 'missing';
}

export function formatUnavailable(format) {
    return format === 'mp4' ? tr('MP4 недоступен. Выберите WebM или откройте плеер в другом браузере.',
        'MP4 unavailable. Choose WebM or use another browser.') :
        tr('WebM недоступен. Выберите MP4 или откройте плеер в другом браузере.',
            'WebM unavailable. Choose MP4 or use another browser.');
}

export function replayTimeForFrame(i, frames, clipStart, clipEnd, holdEnd, seconds, rate = 0, fps = 30) {
    const plan = {parts:[{clipStart, clipEnd, offset:0}], duration:clipEnd - clipStart};
    return framePlan(plan, frames, seconds, holdEnd, rate, fps)(i).time;
}

function renderer(replay, options, frames, canvas) {
    const { width, height, fps, seconds, rate, holdEnd, plan } = options;
    const sample = framePlan(plan, frames, seconds, holdEnd, rate, fps);
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', {alpha:false});
    if (!ctx) throw Error(tr('Не удалось создать холст.', 'Canvas is unavailable.'));
    return i => {
        const point = sample(i);
        videoFrame(ctx, width, height, replay, point.time, { ...options, ...point, videoTimeMs:i * 1000 / fps });
    };
}

function stopError() {
    return new Error(tr('Браузер прервал запись видео.', 'The browser interrupted video recording.'));
}

const STALL_MS = 15000;

class EncoderStalled extends Error {
    constructor() {
        super(tr('Браузер перестал кодировать видео. Попробуйте другое разрешение или формат.',
            'The encoder stopped responding. Try another resolution or format.'));
    }
}

// Browser encoders can stop making progress without reporting an error (for example
// after a device reset). Cancellation must release the codec even while flushing.
function finishEncoding(promise, signal) {
    signal.throwIfAborted();
    let timeout, cancel;
    return new Promise((resolve, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, {once:true});
        timeout = setTimeout(() => reject(new EncoderStalled()), STALL_MS);
        promise.then(resolve, reject);
    }).finally(() => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
    });
}

async function exportWithMediaRecorder(replay, options, frames, report, signal) {
    const { fps, format } = options;
    const mimeType = recordingMime(format);
    if (!mimeType) throw new Error(formatUnavailable(format));
    signal.throwIfAborted();
    options.onFallback?.(mimeType);
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'position:fixed;left:-99999px;top:0;pointer-events:none';
    const render = renderer(replay, options, frames, canvas);
    const chunks = [];
    let recorder, stream, failure, size = 0;
    try {
        document.body.append(canvas);
        render(0);
        stream = canvas.captureStream(fps);
        recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond:bitrate(options) });
        if (recorder.mimeType && !recorder.mimeType.toLowerCase().startsWith('video/' + format)) {
            throw new Error(formatUnavailable(format));
        }
        const stopped = new Promise(resolve => {
            recorder.ondataavailable = e => {
                if (!e.data?.size) return;
                size += e.data.size;
                if (size > MAX_VIDEO_BYTES) { failure = new VideoSizeError(); resolve(); }
                else chunks.push(e.data);
            };
            recorder.onerror = e => { failure = e.error || stopError(); resolve(); };
            recorder.onstop = resolve;
        });
        recorder.start(250);
        const startWall = performance.now();
        for (let i = 0; i < frames; i++) {
            signal.throwIfAborted();
            if (failure) throw failure;
            if (recorder.state === 'inactive') throw stopError();
            render(i);
            report(i / frames);
            const wait = startWall + (i + 1) * 1000 / fps - performance.now();
            if (wait > 2) await new Promise(resolve => setTimeout(resolve, wait));
        }
        if (failure) throw failure;
        if (recorder.state !== 'inactive') recorder.stop();
        await finishEncoding(stopped, signal);
        signal.throwIfAborted();
        if (failure) throw failure;
        const blob = new Blob(chunks, { type:recorder.mimeType || mimeType });
        if (!blob.size) throw stopError();
        report(1);
        return blob;
    } finally {
        if (recorder) {
            recorder.onstop = recorder.onerror = recorder.ondataavailable = null;
            try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* release tracks below */ }
        }
        try { stream?.getTracks().forEach(t => t.stop()); } finally { canvas.remove(); }
    }
}

async function encodeWithWebCodecs(config, replay, options, frames, report, signal) {
    const { width, height, fps, format } = options;
    const isMp4 = format === 'mp4';
    const lib = isMp4 ? mp4 : webm;
    const output = new VideoBuffer();
    const muxer = new lib.Muxer({
        target: new lib.StreamTarget({
            chunked:true, chunkSize:1024 * 1024,
            onData:(data, position) => output.write(data, position)
        }),
        video: { codec:isMp4 ? 'avc' : config.codec === 'vp8' ? 'V_VP8' : 'V_VP9', width, height, frameRate:fps },
        firstTimestampBehavior:'offset',
        ...(isMp4 ? {fastStart:false} : {})
    });
    let failure, written = 0;
    const canvas = document.createElement('canvas');
    const render = renderer(replay, options, frames, canvas);
    const encoder = new VideoEncoder({
        output(chunk, meta) {
            if (failure) return;
            try {
                muxer.addVideoChunk(chunk, meta);
                written++;
            } catch (error) { failure = error; }
        },
        error(error) { failure = error; }
    });
    const tick = i => Math.round(i * 1e6 / fps);
    const breathe = () => new Promise(resolve => setTimeout(resolve, 1));
    try {
        encoder.configure(config);
        for (let i = 0; i < frames; i++) {
            signal.throwIfAborted();
            if (failure) throw failure;
            render(i);
            const frame = new VideoFrame(canvas, {timestamp:tick(i), duration:tick(i + 1) - tick(i)});
            try { encoder.encode(frame, {keyFrame:i % (fps * 2) === 0}); }
            finally { frame.close(); }
            if (i % 8 === 0) { report(i / frames); await breathe(); }
            if (encoder.encodeQueueSize > 8) {
                const end = performance.now() + STALL_MS;
                while (encoder.encodeQueueSize > 8 && !failure) {
                    signal.throwIfAborted();
                    if (performance.now() > end) throw new EncoderStalled();
                    await breathe();
                }
            }
        }
        if (failure) throw failure;
        signal.throwIfAborted();
        await finishEncoding(encoder.flush(), signal);
        if (failure) throw failure;
        if (written !== frames) throw new Error(tr('Пропущены кадры. Снизьте разрешение или частоту.',
            'The encoder skipped frames. Reduce resolution or frame rate.'));
        signal.throwIfAborted();
        muxer.finalize();
        const result = await output.finish(format, frames * 1000 / fps);
        signal.throwIfAborted();
        report(1);
        return result;
    } finally {
        if (encoder.state !== 'closed') encoder.close();
    }
}

export async function exportVideo(replay, options, report, signal) {
    const { fps, format, seconds } = options;
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(tr('Укажите длительность видео.', 'Enter a video duration.'));
    if (estimatedBytes(options) >= MAX_VIDEO_BYTES) throw new VideoSizeError();
    const frames = Math.max(2, Math.round(seconds * fps));
    let lastError;
    for (const config of candidates(options)) {
        signal.throwIfAborted();
        if (!await canEncode(config)) continue;
        let progress = 0;
        try {
            report(0);
            return await encodeWithWebCodecs(config, replay, options, frames, value => {
                progress = value;
                report(value);
            }, signal);
        } catch (error) {
            // Retry rejected configurations, but never render a long video from scratch in a loop.
            if (signal.aborted || error instanceof VideoSizeError || error instanceof RangeError ||
                error instanceof EncoderStalled || progress * frames >= fps * 5) throw error;
            lastError = error;
        }
    }
    if (!recordingMime(format)) throw lastError || new Error(formatUnavailable(format));
    return exportWithMediaRecorder(replay, options, frames, report, signal);
}
