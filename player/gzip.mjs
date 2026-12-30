import zlib from 'pako/lib/zlib/inflate.js';
import ZStream from 'pako/lib/zlib/zstream.js';
import constants from 'pako/lib/zlib/constants.js';
import { tr } from './i18n.mjs';

export const MAX_DECODED = 768 * 1024 * 1024;
export const isGzip = bytes => bytes[0] === 31 && bytes[1] === 139;
export const oversized = () => Error(tr('Более 768 МиБ после распаковки. Откройте меньше сессий.',
    'More than 768 MiB of decoded data. Load fewer sessions.'));

const PAGE = 65536;
const MAX_BUFFERED = 8 * 1024 * 1024;

// No JSON or UTF-8 processing until both CRC and uncompressed size are verified. Most
// members fit one page. For large external members, validate first and replay just that
// member from the same immutable input instead of accumulating an unbounded page list.
export function scanMembers(bytes, consume, limit = MAX_DECODED) {
    return inflate(bytes, consume, limit, false);
}

function inflate(bytes, consume, limit, verified) {
    const s = new ZStream();
    if (zlib.inflateInit2(s, 31) !== constants.Z_OK) throw Error('gzip init');
    s.input = bytes;
    s.avail_in = bytes.length;
    s.output = new Uint8Array(PAGE);
    const pages = [];
    let valid = 0, decoded = 0, memberSize = 0;
    try {
        for (;;) {
            s.next_out = 0;
            s.avail_out = PAGE;
            const start = s.next_in;
            const result = zlib.inflate(s, constants.Z_NO_FLUSH);
            memberSize += s.next_out;
            decoded += s.next_out;
            if (decoded > limit) throw oversized();
            const end = result === constants.Z_STREAM_END;
            if (s.next_out && (verified || memberSize <= MAX_BUFFERED)) {
                if (verified) consume(s.output.subarray(0, s.next_out));
                else if (!end) pages.push(s.output.slice(0, s.next_out));
            }
            if (end) {
                if (!verified) {
                    if (memberSize > MAX_BUFFERED) {
                        pages.length = 0;
                        inflate(bytes.subarray(valid, s.next_in), consume, memberSize, true);
                    } else {
                        for (const page of pages) consume(page);
                        if (s.next_out) consume(s.output.subarray(0, s.next_out));
                    }
                }
                valid = s.next_in;
                if (!s.avail_in || (bytes[valid] === 0 && !bytes.subarray(valid).some(Boolean))) return bytes.length;
                pages.length = 0;
                memberSize = 0;
                if (zlib.inflateReset(s) !== constants.Z_OK) throw Error('gzip reset');
            } else if (result !== constants.Z_OK || (s.next_in === start && s.next_out === 0)) {
                return valid;
            }
        }
    } finally {
        zlib.inflateEnd(s);
    }
}

// Report the last verified boundary in each input. A partial candidate must be explicitly
// accepted by the user. Input files are never modified.
export function recoveryInfo(inputs, lengths) {
    let damaged = 0, skipped = 0, discarded = 0;
    const kept = [];
    inputs.forEach((bytes, i) => {
        const valid = lengths[i];
        if (valid < bytes.length) {
            damaged++;
            discarded += bytes.length - valid;
        }
        if (valid) kept.push(valid === bytes.length ? bytes : bytes.subarray(0, valid));
        else skipped++;
    });
    return damaged && kept.length ? { kept, damaged, skipped, discarded } : null;
}

export function recoverPrefixes(inputs) {
    let total = 0;
    const lengths = inputs.map(bytes => {
        if (isGzip(bytes)) return scanMembers(bytes, chunk => { total += chunk.byteLength; }, MAX_DECODED - total);
        total += bytes.length;
        if (total > MAX_DECODED) throw oversized();
        return bytes.length;
    });
    return recoveryInfo(inputs, lengths);
}
