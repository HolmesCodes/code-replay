import { language, tr } from './i18n.mjs';
import { readLogs } from './logs.mjs';
import { statistics } from './statistics.mjs';
import { datasetBlob, exportOrder } from './dataset.mjs';

function run(data, transfer, fallback, signal, progress) {
    signal?.throwIfAborted();
    if (typeof Worker === 'undefined') return fallback();
    const url = URL.createObjectURL(new Blob([LOG_WORKER], {type:'text/javascript'}));
    let worker;
    try {
        worker = new Worker(url);
    } catch {
        URL.revokeObjectURL(url);
        return fallback();
    }
    const events = [];
    let abort;
    return new Promise((resolve, reject) => {
        worker.onmessage = ({data}) => {
            if (data.progress) progress?.(data.progress);
            else if (data.failure) reject(Error(data.failure));
            else if (data.events) events.push(...data.events);
            else resolve(data.blob || {...data, events});
        };
        worker.onerror = worker.onmessageerror = () => reject(Error(tr('Не удалось обработать запись.',
            'The recording could not be processed.')));
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort', abort, {once:true});
        worker.postMessage({...data, language}, transfer);
    }).finally(() => {
        signal?.removeEventListener('abort', abort);
        worker.terminate();
        URL.revokeObjectURL(url);
    });
}

export function parseRecording(inputs, signal, progress) {
    signal?.throwIfAborted();
    const direct = () => {
        const lengths = [];
        const events = readLogs(inputs, lengths);
        return {inputs, lengths, events, stats:statistics(events)};
    };
    if (inputs.reduce((n, bytes) => n + bytes.length, 0) < 256 * 1024) return direct();
    return run({inputs}, inputs.map(bytes => bytes.buffer), direct, signal, progress);
}

export function exportLogs(inputs, events, training, signal) {
    const order = exportOrder(events);
    // Keep ownership of the loaded recording during a download, even if it is cancelled.
    return run({inputs, order, training}, [order.buffer], () => datasetBlob(inputs, order, training), signal);
}
