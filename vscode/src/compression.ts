import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const BLOCK = 128 * 1024;
const MAX_INPUT = 128 * 1024 * 1024;

function readRegularNoFollow(filePath: string, maxBytes: number): Buffer {
  const lstat = fs.lstatSync(filePath);
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    throw new Error('Not a regular file');
  }
  if (lstat.size > maxBytes) {
    throw new Error('Input exceeds limit');
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, flags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('Input exceeds limit');
    }
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === stat.size ? buf : buf.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Optional size reduction after the session is durable. Never repack older sessions or shared mirrors.
 * An interrupted copy, busy filesystem or missing atomic rename just keeps the original gzip stream.
 */
export function compactSession(filePath: string, expectedSize: number, expectedDigest: Buffer): void {
  let candidate: string | null = null;
  try {
    const original = fs.lstatSync(filePath);
    if (!original.isFile() || original.isSymbolicLink() || original.size !== expectedSize || expectedSize > MAX_INPUT) {
      return;
    }

    const raw = readRegularNoFollow(filePath, MAX_INPUT);
    if (raw.length !== expectedSize) return;
    const decoded = zlib.gunzipSync(raw, { maxOutputLength: MAX_INPUT });
    if (decoded.length > MAX_INPUT) return;

    const sourceHash = crypto.createHash('sha256').update(decoded).digest();
    if (!sourceHash.equals(expectedDigest)) return;

    const dir = path.dirname(filePath);
    const token = crypto.randomBytes(8).toString('hex');
    candidate = path.join(dir, `.replay-pack-${token}.part`);
    const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fs.openSync(candidate, openFlags, 0o600);
    let candidateSize = 0;
    try {
      // End each independent gzip member on a JSON line boundary for partial recovery.
      let pos = 0;
      while (pos < decoded.length) {
        let end = Math.min(pos + BLOCK, decoded.length);
        if (end < decoded.length) {
          const nl = decoded.indexOf(0x0a, end - 1);
          end = nl === -1 ? decoded.length : nl + 1;
        }
        const member = zlib.gzipSync(decoded.subarray(pos, end));
        fs.writeSync(fd, member, 0, member.length);
        candidateSize += member.length;
        pos = end;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (candidateSize * 10 >= expectedSize * 9) return;

    // Re-read and verify candidate before replacing the original file.
    const verifyRaw = readRegularNoFollow(candidate, MAX_INPUT);
    const verifyDecoded = zlib.gunzipSync(verifyRaw, { maxOutputLength: MAX_INPUT });
    const verifyHash = crypto.createHash('sha256').update(verifyDecoded).digest();
    if (!verifyHash.equals(expectedDigest)) return;

    const current = fs.lstatSync(filePath);
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.dev !== original.dev ||
      current.ino !== original.ino ||
      current.size !== expectedSize ||
      current.mtimeMs !== original.mtimeMs
    ) {
      return;
    }

    fs.renameSync(candidate, filePath);
    candidate = null;
  } catch {
    // The session was flushed before this optional optimization.
  } finally {
    if (candidate !== null) {
      try {
        fs.unlinkSync(candidate);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

export const SessionCompression = {
  compact: compactSession,
} as const;
