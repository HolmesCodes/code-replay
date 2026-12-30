import { tr } from './i18n.mjs';

export const MAX_VIDEO_BYTES = 512 * 1024 * 1024;
export const WARN_VIDEO_BYTES = 250 * 1024 * 1024;
const PAGE = 1024 * 1024;

export class VideoSizeError extends Error {
    constructor() {
        super(tr('Видео может занять больше 512 МБ. Укоротите ролик или уменьшите разрешение.',
            'Video may exceed 512 MiB. Shorten it or reduce the resolution.'));
    }
}

// Both muxers seek back to update headers. Pages let the browser store completed data
// as Blobs, with no second contiguous video-sized ArrayBuffer at finalization.
export class VideoBuffer {
    pages = [];
    size = 0;

    write(bytes, position) {
        const end = position + bytes.byteLength;
        if (end > MAX_VIDEO_BYTES) throw new VideoSizeError();
        this.size = Math.max(this.size, end);
        for (let i = 0; i < bytes.byteLength;) {
            const index = Math.floor(position / PAGE);
            const offset = position % PAGE;
            const count = Math.min(PAGE - offset, bytes.byteLength - i);
            const current = this.pages[index] || new Blob();
            const parts = [current.slice(0, offset)];
            if (offset > current.size) parts.push(new Uint8Array(offset - current.size));
            parts.push(bytes.subarray(i, i + count), current.slice(offset + count));
            this.pages[index] = new Blob(parts);
            position += count;
            i += count;
        }
    }

    async finish(format, milliseconds) {
        if (format === 'webm') {
            const head = await this.pages[0].slice(0, 65536).arrayBuffer();
            finishWebm(head, milliseconds);
            this.write(new Uint8Array(head), 0);
        }
        const blob = new Blob(this.pages, { type:'video/' + format });
        if (blob.size !== this.size || !blob.size) throw new Error(tr('Видеофайл неполный.', 'Incomplete video file.'));
        return blob;
    }
}

function invalidHeader() {
    throw new Error(tr('Не удалось прочитать заголовок WebM. Попробуйте MP4.', 'Invalid WebM header. Try MP4.'));
}

// EBML identifiers retain the marker bit. Element sizes strip it. Only descend into
// Segment and Info, skipping opaque SeekHead, Tracks and media data by declared length.
function* elements(data, start, end) {
    let pos = start;
    function read(id) {
        if (pos >= end) invalidHeader();
        const first = data.getUint8(pos++);
        const length = Math.clz32(first) - 23;
        if (length > (id ? 4 : 8) || pos + length - 1 > end) invalidHeader();
        const mask = (1 << (8 - length)) - 1;
        let value = id ? first : first & mask;
        let unknown = !id && value === mask;
        for (let i = 1; i < length; i++) {
            const byte = data.getUint8(pos++);
            value = value * 256 + byte;
            if (byte !== 255) unknown = false;
        }
        if (unknown) return Infinity;
        if (!Number.isSafeInteger(value)) invalidHeader();
        return value;
    }
    while (pos < end) {
        const id = read(true);
        const size = read(false);
        const limit = Math.min(end, pos + size);
        yield {id, start:pos, end:limit, size};
        pos = limit;
    }
}

export function finishWebm(buffer, milliseconds) {
    const data = new DataView(buffer);
    const child = (parent, id) => {
        for (const element of elements(data, parent.start, parent.end)) if (element.id === id) return element;
        invalidHeader();
    };
    const segment = child({start:0, end:data.byteLength}, 0x18538067);
    const info = child(segment, 0x1549a966);
    const duration = child(info, 0x4489);
    if (duration.end - duration.start !== duration.size) invalidHeader();
    let scale = 1000000;
    for (const element of elements(data, info.start, info.end)) {
        if (element.id !== 0x2ad7b1) continue;
        if (element.size > 8 || element.end - element.start !== element.size) invalidHeader();
        scale = 0;
        for (let i = element.start; i < element.end; i++) scale = scale * 256 + data.getUint8(i);
        if (!Number.isSafeInteger(scale) || scale < 1) invalidHeader();
    }
    const units = milliseconds * 1000000 / scale;
    if (duration.size === 8) data.setFloat64(duration.start, units, false);
    else if (duration.size === 4) data.setFloat32(duration.start, units, false);
    else invalidHeader();
}
