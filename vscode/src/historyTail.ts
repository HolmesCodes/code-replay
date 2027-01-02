import fs from 'node:fs';
import zlib from 'node:zlib';

const WINDOW = 256 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const TRAILER = 8;
const HEADER = 10;

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function computeCrc32(data: Uint8Array, initial = 0): number {
  if (typeof (zlib as { crc32?: (buf: Uint8Array, value?: number) => number }).crc32 === 'function') {
    return (zlib as { crc32: (buf: Uint8Array, value?: number) => number }).crc32(data, initial) >>> 0;
  }
  let crc = (initial ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function completeMember(slice: Buffer, expectedBytes: number, expectedChecksum: number): boolean {
  try {
    const result = zlib.inflateRawSync(slice, {
      info: true,
      maxOutputLength: expectedBytes,
    }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    const decoded = result.buffer;
    const consumed = result.engine.bytesWritten;
    if (slice.length - consumed !== TRAILER) return false;
    if (decoded.length !== expectedBytes) return false;
    if (computeCrc32(decoded) !== expectedChecksum) return false;

    const tailLen = Math.min(expectedBytes, 4096);
    const end = decoded.subarray(decoded.length - tailLen).toString('utf8');
    if (!end.endsWith('\n')) return false;
    const withoutNewline = end.slice(0, -1);
    const lastNewline = withoutNewline.lastIndexOf('\n');
    const row = lastNewline === -1 ? withoutNewline : withoutNewline.slice(lastNewline + 1);
    return (
      row.startsWith('{"schemaVersion":2,') &&
      row.includes('"type":"sessionEnd",') &&
      row.endsWith('}')
    );
  } catch {
    return false;
  }
}

/**
 * Only extend a per-file mirror if it ends in a complete member from a known writer.
 * The authoritative project session always uses exclusive creation. This bounded tail check
 * avoids reading years of history when a tab is opened. Full validation happens on replay.
 */
export function canAppendHistoryTail(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const lstat = fs.lstatSync(filePath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return false;
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
    fd = fs.openSync(filePath, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return false;
    const size = stat.size;
    if (size <= HEADER + TRAILER) return false;

    const readLen = Math.min(size, WINDOW);
    const bytes = Buffer.allocUnsafe(readLen);
    let offset = 0;
    const startPos = size - readLen;
    while (offset < readLen) {
      const n = fs.readSync(fd, bytes, offset, readLen - offset, startPos + offset);
      if (n <= 0) return false;
      offset += n;
    }

    const expectedBytes = bytes.readUInt32LE(bytes.length - 4);
    if (expectedBytes < 1 || expectedBytes > MAX_OUTPUT) return false;
    const expectedChecksum = bytes.readUInt32LE(bytes.length - TRAILER);

    // JVM GZIPOutputStream and Node zlib.gzipSync both write a 10-byte header with MTIME=0 and FLG=0.
    // Foreign or very large tails stay untouched. A new segment is safer than guessing.
    for (let i = bytes.length - HEADER - TRAILER; i >= 0; i--) {
      if (bytes.readUInt32LE(i) === 0x00088b1f && bytes.readUInt32LE(i + 4) === 0) {
        if (completeMember(bytes.subarray(i + HEADER), expectedBytes, expectedChecksum)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

export const HistoryTail = {
  canAppend: canAppendHistoryTail,
} as const;
