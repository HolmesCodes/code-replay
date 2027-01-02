import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RecorderMetadata, isPortableRelativePath } from './metadata';
import { RecordingPaths, ReplayError } from './store';
import { type ZipEntryInfo, ZipReader } from './zip';

const MANIFEST = 'SHA256SUMS';
const MAX_MANIFEST = 16 * 1024 * 1024;
const EXTRAS = new Set(['recordings/.gitignore', 'README.txt', 'player.html']);
const LOG_DIRECTORIES = new Set(['sessions', 'files', 'segments']);
const MANIFEST_ROW = /^([0-9a-f]{64})  (.+)$/;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function invalid(): never {
  throw new ReplayError('Incomplete or invalid Code Replay backup. No history was replaced.');
}

function statNoFollow(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function requireAbsent(paths: RecordingPaths): void {
  if (statNoFollow(paths.folder) !== null) {
    throw new ReplayError(
      'This project already has a .code-recordings folder. Restore to an empty project or open the player in the backup.',
    );
  }
}

function parseManifest(reader: ZipReader): Map<string, string> {
  const entry = reader.getEntry(MANIFEST);
  if (!entry) invalid();
  if (entry.uncompressedSize < 1 || entry.uncompressedSize > MAX_MANIFEST) invalid();
  let raw: Buffer;
  try {
    raw = reader.readEntry(entry, MAX_MANIFEST);
  } catch {
    invalid();
  }
  if (raw.length !== entry.uncompressedSize) invalid();

  const text = raw.toString('utf8');
  const result = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const match = MANIFEST_ROW.exec(line);
    if (!match) invalid();
    const hash = match[1];
    const name = match[2];
    if (name === MANIFEST || result.has(name)) invalid();
    result.set(name, hash);
  }
  for (const extra of EXTRAS) {
    if (!result.has(extra)) invalid();
  }
  return result;
}

function mapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a.entries()) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function logRelativePath(name: string): string {
  const parts = name.split('/');
  if (
    parts.length < 3 ||
    parts[0] !== 'recordings' ||
    !LOG_DIRECTORIES.has(parts[1]) ||
    !name.endsWith(RecorderMetadata.SUFFIX) ||
    !isPortableRelativePath(name)
  ) {
    invalid();
  }
  const rel = parts.slice(1).join('/');
  const normalized = path.posix.normalize(rel);
  if (path.posix.isAbsolute(rel) || normalized !== rel || normalized.startsWith('..')) {
    invalid();
  }
  return rel;
}

function availableSpace(dirPath: string): number | null {
  try {
    if (typeof fs.statfsSync === 'function') {
      const info = fs.statfsSync(dirPath);
      return Number(info.bavail) * Number(info.bsize);
    }
  } catch {
    // Ignore on filesystems that do not support statfs
  }
  return null;
}

function mkdirPrivateRecursive(root: string, relDir: string): void {
  if (!relDir || relDir === '.') return;
  let current = root;
  for (const part of relDir.split('/')) {
    current = path.join(current, part);
    const stat = statNoFollow(current);
    if (stat === null) {
      fs.mkdirSync(current, { mode: 0o700 });
    } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
      invalid();
    }
  }
}

function writeVerifiedFile(stage: string, relPosix: string, data: Buffer, mtime: Date): void {
  const dirPosix = path.posix.dirname(relPosix);
  mkdirPrivateRecursive(stage, dirPosix);
  const dest = path.join(stage, ...relPosix.split('/'));
  const fd = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
  try {
    let written = 0;
    while (written < data.length) {
      written += fs.writeSync(fd, data, written, data.length - written);
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.utimesSync(dest, mtime, mtime);
  } catch {
    // Preserve mtime best-effort
  }
}

function verifyEntry(reader: ZipReader, entry: ZipEntryInfo, expectedHash: string, stage: string | null, relPosix: string | null): void {
  let data: Buffer;
  try {
    data = reader.readEntry(entry);
  } catch {
    invalid();
  }
  const actualHash = crypto.createHash('sha256').update(data).digest('hex');
  if (actualHash !== expectedHash) invalid();
  if (stage !== null && relPosix !== null) {
    writeVerifiedFile(stage, relPosix, data, entry.mtime);
  }
}

function readArchive(sourceZip: string, stage: string | null, originals?: Map<string, string>): number {
  let reader: ZipReader;
  try {
    reader = ZipReader.open(sourceZip);
  } catch {
    invalid();
  }
  try {
    const expected = parseManifest(reader);
    if (originals !== undefined && !mapsEqual(originals, expected)) invalid();
    if (reader.entries.length !== expected.size + 1) invalid();

    const seen = new Set<string>();
    const remaining = stage !== null ? availableSpace(stage) : null;
    let total = 0;
    let count = 0;

    for (const entry of reader.entries) {
      if (seen.has(entry.name)) invalid();
      seen.add(entry.name);
      if (entry.name === MANIFEST) continue;

      const hash = expected.get(entry.name);
      if (hash === undefined) invalid();
      if (entry.isDirectory || entry.isSymlink || entry.uncompressedSize < 0 || entry.compressedSize < 0) {
        invalid();
      }
      // Log entries are already gzip-compressed. Even repeated headers need little ZIP deflation.
      if (entry.uncompressedSize > 1024 * 1024 && entry.compressedSize < Math.floor(entry.uncompressedSize / 100)) {
        invalid();
      }
      total += entry.uncompressedSize;
      if (!Number.isSafeInteger(total)) invalid();
      if (remaining !== null && total > remaining) {
        throw new ReplayError('Insufficient space to restore this backup.');
      }

      const relPosix = EXTRAS.has(entry.name) ? null : logRelativePath(entry.name);
      verifyEntry(reader, entry, hash, stage, relPosix);
      if (relPosix !== null) count += 1;
    }

    if (count === 0) invalid();
    return count;
  } finally {
    reader.close();
  }
}

/** Read a newly created ZIP through the same checks that a future restore will use. */
export function verifyBackup(sourceZip: string, originals?: Map<string, string>): number {
  return readArchive(sourceZip, null, originals);
}

/** Restore into a private staging folder. No archive-supplied scripts or previews are installed. */
export function restoreBackup(paths: RecordingPaths, sourceZip: string): number {
  requireAbsent(paths);
  const stage = path.join(paths.project, `.replay-restore-${crypto.randomBytes(8).toString('hex')}`);
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    const ignoreFd = fs.openSync(
      path.join(stage, '.gitignore'),
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW,
      0o600,
    );
    try {
      fs.writeSync(ignoreFd, '*\n', null, 'utf8');
      fs.fsyncSync(ignoreFd);
    } finally {
      fs.closeSync(ignoreFd);
    }

    const restored = readArchive(sourceZip, stage);
    requireAbsent(paths);
    fs.renameSync(stage, paths.folder);
    return restored;
  } finally {
    if (statNoFollow(stage) !== null) {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}
