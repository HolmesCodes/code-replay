import { readLogs } from './logs.mjs';
import { statistics } from './statistics.mjs';
import { datasetBlob } from './dataset.mjs';
import { setLanguage } from './i18n.mjs';

// A fresh local worker per operation. It owns new input buffers until parsing succeeds.
// Send the compact index in batches to avoid cloning a whole day in one UI task.
self.onmessage = async ({data}) => {
    const {inputs, order, training, language} = data;
    setLanguage(language);
    try {
        if (order) {
            self.postMessage({blob:await datasetBlob(inputs, order, training)});
            return;
        }
        const lengths = [];
        const events = readLogs(inputs, lengths, rows => self.postMessage({progress:rows}));
        const stats = statistics(events);
        const batch = 2048;
        for (let i = 0; i < events.length; i += batch) {
            self.postMessage({events:events.slice(i, i + batch)});
            events.fill(null, i, i + batch);
        }
        self.postMessage({inputs, lengths, stats}, inputs.map(bytes => bytes.buffer));
    } catch (error) {
        self.postMessage({failure:error.message});
    }
};
