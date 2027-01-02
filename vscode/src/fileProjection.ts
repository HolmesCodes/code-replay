import fs from 'node:fs';
import zlib from 'node:zlib';
import { serializeEvent } from './json';
import { ReplayError } from './store';

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function readGzipRegular(filePath: string): Buffer {
  const lstat = fs.lstatSync(filePath);
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    throw new Error('Not a regular file');
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('Not a regular file');
    const raw = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, raw, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return zlib.gunzipSync(offset === stat.size ? raw : raw.subarray(0, offset));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Derive the current-file preview without embedding other files from project-only sessions.
 * The v2 writer places document and relativePath before any editor text. Match their exact
 * escaped representation, then stream the rest of the line with bounded memory.
 */
export class FileProjection {
  private readonly marker: string;

  constructor(relativePath: string) {
    const serialized = serializeEvent({ document: relativePath, relativePath });
    this.marker = ',' + serialized.slice(1, -1) + ',';
  }

  write(sessions: string[], target: string): boolean {
    let found = false;
    const chunks: Buffer[] = [];

    for (const file of sessions) {
      let decoded: Buffer;
      try {
        decoded = readGzipRegular(file);
      } catch {
        throw new ReplayError(
          'Cannot read a compact session. Open its original log in the offline player to recover complete blocks.',
        );
      }
      if (this.copy(decoded, chunks)) {
        found = true;
      }
    }

    const compressed = zlib.gzipSync(chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0));
    try {
      const pre = fs.lstatSync(target);
      if (pre.isSymbolicLink()) {
        throw new ReplayError('Unsafe preview target.');
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | NOFOLLOW, 0o600);
    try {
      let written = 0;
      while (written < compressed.length) {
        written += fs.writeSync(fd, compressed, written, compressed.length - written);
      }
    } finally {
      fs.closeSync(fd);
    }
    return found;
  }

  private copy(decoded: Buffer, out: Buffer[]): boolean {
    let meta: Buffer | null = null;
    let matched = false;
    let pos = 0;

    while (pos < decoded.length) {
      const nl = decoded.indexOf(0x0a, pos);
      if (nl === -1) {
        this.incompatible();
      }
      const lineEnd = nl + 1;
      const lineLen = lineEnd - pos;
      const headLen = Math.min(lineLen, 65536);
      const head = decoded.subarray(pos, pos + headLen).toString('utf8');
      if (!head.startsWith('{"schemaVersion":2,')) {
        this.incompatible();
      }

      if (head.includes(',"type":"sessionMeta",')) {
        if (lineLen > 65536) this.incompatible();
        meta = decoded.subarray(pos, lineEnd);
      } else if (head.includes(',"type":"sessionEnd",')) {
        if (matched) {
          out.push(decoded.subarray(pos, lineEnd));
        }
      } else if (head.includes(this.marker)) {
        if (!matched) {
          if (meta === null) this.incompatible();
          out.push(meta);
          matched = true;
        }
        out.push(decoded.subarray(pos, lineEnd));
      } else if (head.includes(',"relativePath":')) {
        // Event belongs to another project file — skip.
      } else {
        this.incompatible();
      }
      pos = lineEnd;
    }

    return matched;
  }

  private incompatible(): never {
    throw new ReplayError('Cannot extract this file from a project recording. Open the full session in the player.');
  }
}
