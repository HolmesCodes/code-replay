import { readLogs } from '../logs.mjs';
import { datasetBlob, exportOrder } from '../dataset.mjs';

// Only test fixtures are small enough to read as a single string.
export async function readExport(inputs, training = true) {
    const blob = await datasetBlob(inputs, exportOrder(readLogs(inputs)), training);
    return blob.text();
}
