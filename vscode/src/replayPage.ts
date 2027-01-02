import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { FileProjection } from './fileProjection';
import { RecorderMetadata } from './metadata';
import { RecordingPaths, ReplayError } from './store';

const MARKER = '<!--RECORDINGS-->';
const MAX_COMPRESSED = 96 * 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function parseGzipHeaderEnd(buf: Buffer): number {
  if (buf.length < 10 || buf[0] !== 0x1f || buf[1] !== 0x8b || buf[2] !== 0x08) {
    return -1;
  }
  const flg = buf[3];
  let pos = 10;
  if ((flg & 0x04) !== 0) {
    // FEXTRA
    if (pos + 2 > buf.length) return -1;
    const xlen = buf.readUInt16LE(pos);
    pos += 2 + xlen;
    if (pos > buf.length) return -1;
  }
  if ((flg & 0x08) !== 0) {
    // FNAME
    const zero = buf.indexOf(0, pos);
    if (zero === -1) return -1;
    pos = zero + 1;
  }
  if ((flg & 0x10) !== 0) {
    // FCOMMENT
    const zero = buf.indexOf(0, pos);
    if (zero === -1) return -1;
    pos = zero + 1;
  }
  if ((flg & 0x02) !== 0) {
    // FHCRC
    pos += 2;
    if (pos > buf.length) return -1;
  }
  return pos;
}

/** Safely reads line 1 (sessionMeta) of a .recording.jsonl.gz file and returns its syncGroupId, or null. */
export function readSessionSyncGroupId(sessionFile: string): string | null {
  let fd: number | null = null;
  try {
    const lstat = fs.lstatSync(sessionFile);
    if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.size < 18) return null;
    fd = fs.openSync(sessionFile, fs.constants.O_RDONLY | NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;

    const sampleLen = Math.min(stat.size, 65536);
    const raw = Buffer.allocUnsafe(sampleLen);
    let read = 0;
    while (read < sampleLen) {
      const n = fs.readSync(fd, raw, read, sampleLen - read, read);
      if (n <= 0) break;
      read += n;
    }
    const buf = read === sampleLen ? raw : raw.subarray(0, read);
    const payloadStart = parseGzipHeaderEnd(buf);
    if (payloadStart < 0 || payloadStart >= buf.length) return null;

    const payload = buf.subarray(payloadStart);
    let decoded: Buffer;
    try {
      decoded = zlib.inflateRawSync(payload, {
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
        maxOutputLength: 256 * 1024,
      });
    } catch {
      // Retry with a tiny slice in case the first 64 KiB compressed expands past 256 KiB.
      const small = payload.subarray(0, Math.min(payload.length, 2048));
      decoded = zlib.inflateRawSync(small, {
        finishFlush: zlib.constants.Z_SYNC_FLUSH,
        maxOutputLength: 256 * 1024,
      });
    }
    const nl = decoded.indexOf(0x0a);
    const lineBuf = nl === -1 ? decoded : decoded.subarray(0, nl);
    const line = lineBuf.toString('utf8').replace(/^\ufeff/, '').trim();
    if (!line.startsWith('{')) return null;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.type === 'sessionMeta' && typeof parsed.syncGroupId === 'string' && parsed.syncGroupId.length > 0) {
      return parsed.syncGroupId;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
  }
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    offset += fs.writeSync(fd, data, offset, data.length - offset);
  }
}

function streamFileAsBase64(filePath: string, outFd: number): void {
  // Chunk size divisible by 3 so intermediate base64 chunks never emit '=' padding.
  const CHUNK_SIZE = 196608;
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const inFd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    let buffered = 0;
    while (true) {
      const n = fs.readSync(inFd, buf, buffered, CHUNK_SIZE - buffered, null);
      if (n === 0) break;
      buffered += n;
      const aligned = buffered - (buffered % 3);
      if (aligned > 0) {
        writeAll(outFd, Buffer.from(buf.subarray(0, aligned).toString('base64'), 'ascii'));
        const rem = buffered - aligned;
        if (rem > 0) {
          buf.copy(buf, 0, aligned, buffered);
        }
        buffered = rem;
      }
    }
    if (buffered > 0) {
      writeAll(outFd, Buffer.from(buf.subarray(0, buffered).toString('base64'), 'ascii'));
    }
    writeAll(outFd, Buffer.from('\n', 'ascii'));
  } finally {
    fs.closeSync(inFd);
  }
}

export class ReplayPage {
  private readonly playerHtmlPath: string;

  constructor(playerHtmlPath: string) {
    this.playerHtmlPath = playerHtmlPath;
  }

  standalone(): string {
    const template = fs.readFileSync(this.playerHtmlPath);
    const token = crypto.randomBytes(8).toString('hex');
    const temp = path.join(os.tmpdir(), `code-replay-player-${token}.html`);
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      writeAll(fd, template);
    } finally {
      fs.closeSync(fd);
    }
    return temp;
  }

  current(paths: RecordingPaths, relative: string): string {
    const mirrored = paths.fileHistory(relative);
    const compact = paths
      .history()
      .filter((file) => path.basename(file).endsWith('-compact' + RecorderMetadata.SUFFIX));
    if (compact.length === 0) {
      return this.create(paths, mirrored, 'current');
    }
    const dir = path.join(paths.folder, 'player');
    paths.ensureDirectory(dir);
    const temp = path.join(dir, `current-${crypto.randomBytes(8).toString('hex')}.part`);
    try {
      const found = new FileProjection(relative).write(compact, temp);
      return this.create(paths, found ? [...mirrored, temp] : mirrored, 'current');
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  sessionGroup(paths: RecordingPaths, preferred?: string | null): string[] {
    const latest = paths.latest(preferred);
    if (!latest) return [];
    const syncGroupId = readSessionSyncGroupId(latest);
    if (!syncGroupId) return [latest];
    const all = paths.history();
    const matched = all.filter((file) => readSessionSyncGroupId(file) === syncGroupId);
    if (!matched.includes(latest)) {
      matched.push(latest);
    }
    return matched;
  }

  session(paths: RecordingPaths, preferred?: string | null): string {
    const inputs = this.sessionGroup(paths, preferred);
    return this.create(paths, inputs, 'session');
  }

  history(paths: RecordingPaths): string {
    return this.create(paths, paths.history(), 'history');
  }

  /** Only base64 enters the HTML, never file names or user-supplied source markup. */
  create(paths: RecordingPaths, inputs: string[], name: string): string {
    if (inputs.length === 0) {
      throw new ReplayError('No recordings yet. Start recording and edit a project file.');
    }
    let remaining = MAX_COMPRESSED;
    for (const file of inputs) {
      paths.ensureDirectory(path.dirname(file));
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(file);
      } catch {
        throw new ReplayError('There is no recording for this file yet.');
      }
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new ReplayError('There is no recording for this file yet.');
      }
      remaining -= stat.size;
      if (remaining < 0) {
        throw new ReplayError(
          'History exceeds 96 MiB. Choose Open Offline Player and drop fewer logs from the sessions folder.',
        );
      }
    }

    const template = fs.readFileSync(this.playerHtmlPath, 'utf8');
    const markerIndex = template.indexOf(MARKER);
    if (markerIndex < 0) {
      throw new Error('Invalid player HTML template: missing recordings marker');
    }
    const before = Buffer.from(template.slice(0, markerIndex), 'utf8');
    const after = Buffer.from(template.slice(markerIndex + MARKER.length), 'utf8');

    const folder = path.join(paths.folder, 'player');
    paths.ensureDirectory(folder);
    const output = path.join(folder, `${name}.replay.html`);
    const temp = path.join(folder, `preview-${crypto.randomBytes(8).toString('hex')}.tmp`);
    try {
      const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
      try {
        writeAll(fd, before);
        for (const file of inputs) {
          streamFileAsBase64(file, fd);
        }
        writeAll(fd, after);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, output);
      return output;
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Already renamed or cleaned up
      }
    }
  }
}
