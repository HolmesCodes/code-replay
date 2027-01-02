import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { compactSession } from './compression';
import { canAppendHistoryTail } from './historyTail';
import { serializeBatch } from './json';
import {
  type Fields,
  RecorderMetadata,
  SessionClock,
  type SourceInfo,
  isPortableRelativePath,
} from './metadata';

export class ReplayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayError';
  }
}

export class RecordingBusy extends Error {
  constructor(message = 'Another recorder or backup is using this project.') {
    super(message);
    this.name = 'RecordingBusy';
  }
}

export class QueueFull extends Error {
  constructor(message = 'Recording stopped because the disk writer fell behind. Earlier sessions are safe.') {
    super(message);
    this.name = 'QueueFull';
  }
}

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function statNoFollow(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function isContainedIn(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel.length > 0 && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

/** No project-controlled symlinks are followed when writing logs or embedding them in HTML. */
export class RecordingPaths {
  readonly project: string;
  readonly folder: string;
  readonly sessions: string;

  constructor(base: string) {
    this.project = path.resolve(base);
    this.folder = path.join(this.project, RecorderMetadata.FOLDER);
    this.sessions = path.join(this.folder, 'sessions');
  }

  file(relative: string): string {
    const root = path.join(this.folder, 'files');
    if (!isPortableRelativePath(relative)) {
      throw new Error(`Unsafe relative path: ${relative}`);
    }
    const target = path.join(root, ...relative.split('/')) + RecorderMetadata.SUFFIX;
    if (!isStrictlyInside(root, target) || path.normalize(target) !== target) {
      throw new Error(`Path escapes files directory: ${relative}`);
    }
    return target;
  }

  segments(relative: string): string {
    const root = path.join(this.folder, 'segments');
    if (!isPortableRelativePath(relative)) {
      throw new Error(`Unsafe relative path: ${relative}`);
    }
    const target = path.join(root, ...relative.split('/'));
    if (!isStrictlyInside(root, target) || path.normalize(target) !== target) {
      throw new Error(`Path escapes segments directory: ${relative}`);
    }
    return target;
  }

  fileHistory(relative: string): string[] {
    const primary = this.file(relative);
    const extra = this.segments(relative);
    const result: string[] = [];
    const primaryStat = statNoFollow(primary);
    if (primaryStat !== null && primaryStat.isFile() && !primaryStat.isSymbolicLink()) {
      result.push(primary);
    }
    const extraStat = statNoFollow(extra);
    if (extraStat !== null) {
      result.push(...this.listLogs(extra));
    }
    return result;
  }

  /** Looking for a replay must never create a history that blocks a later restore. */
  requireHistory(): void {
    const stat = statNoFollow(this.folder);
    if (stat === null || !stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ReplayError('No recordings yet. Start recording or restore a backup.');
    }
  }

  prepare(): void {
    this.ensureDirectory(this.folder);
    const ignore = path.join(this.folder, '.gitignore');
    const existing = statNoFollow(ignore);
    if (existing !== null) {
      if (!existing.isFile() || existing.isSymbolicLink() || existing.size >= 65536) {
        throw new Error('Unsafe .gitignore in recording directory');
      }
      const fd = fs.openSync(ignore, fs.constants.O_RDONLY | NOFOLLOW);
      let content: string;
      try {
        const buf = Buffer.allocUnsafe(existing.size);
        let read = 0;
        while (read < existing.size) {
          const n = fs.readSync(fd, buf, read, existing.size - read, read);
          if (n <= 0) break;
          read += n;
        }
        content = buf.subarray(0, read).toString('latin1');
      } finally {
        fs.closeSync(fd);
      }
      const lines = content.split(/\r?\n/);
      let lastNonBlank: string | null = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].trim().length > 0) {
          lastNonBlank = lines[i].trim();
          break;
        }
      }
      if (lastNonBlank === '*') return;
      const appendFd = fs.openSync(ignore, fs.constants.O_WRONLY | fs.constants.O_APPEND | NOFOLLOW, 0o600);
      try {
        fs.writeSync(appendFd, '\n*\n', null, 'utf8');
      } finally {
        fs.closeSync(appendFd);
      }
    } else {
      const createFd = fs.openSync(
        ignore,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW,
        0o600,
      );
      try {
        fs.writeSync(createFd, '*\n', null, 'utf8');
      } finally {
        fs.closeSync(createFd);
      }
    }
  }

  ensureDirectory(dirPath: string): void {
    const normalized = path.resolve(dirPath);
    if (!isContainedIn(this.folder, normalized) || path.normalize(dirPath) !== dirPath) {
      throw new Error(`Directory outside recording folder: ${dirPath}`);
    }
    const rel = path.relative(this.project, normalized);
    const parts = rel.split(path.sep).filter((p) => p.length > 0);
    let current = this.project;
    for (const part of parts) {
      current = path.join(current, part);
      const stat = statNoFollow(current);
      if (stat === null) {
        try {
          fs.mkdirSync(current, { mode: 0o700 });
        } catch (err: unknown) {
          if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
        }
      }
      const verify = statNoFollow(current);
      if (verify === null || !verify.isDirectory() || verify.isSymbolicLink()) {
        throw new Error('Unsafe recording directory');
      }
    }
  }

  latest(preferred?: string | null): string | null {
    if (preferred) {
      const resolved = path.resolve(preferred);
      if (path.dirname(resolved) === this.sessions) {
        const stat = statNoFollow(resolved);
        if (stat !== null && stat.isFile() && !stat.isSymbolicLink()) {
          return resolved;
        }
      }
    }
    const all = this.history();
    return all.length > 0 ? all[all.length - 1] : null;
  }

  history(): string[] {
    return this.listLogs(this.sessions);
  }

  private listLogs(directory: string): string[] {
    const dirStat = statNoFollow(directory);
    if (dirStat === null) return [];
    this.ensureDirectory(directory);
    const entries = fs.readdirSync(directory);
    const found: Array<{ full: string; name: string; prefix: string; mtimeMs: number }> = [];
    for (const name of entries) {
      if (!name.startsWith('session-') || !name.endsWith(RecorderMetadata.SUFFIX)) continue;
      const full = path.join(directory, name);
      const stat = statNoFollow(full);
      if (stat === null || !stat.isFile() || stat.isSymbolicLink()) continue;
      found.push({
        full,
        name,
        prefix: name.slice(0, 23),
        mtimeMs: stat.mtimeMs,
      });
    }
    found.sort((a, b) => {
      if (a.prefix !== b.prefix) return a.prefix < b.prefix ? -1 : 1;
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    return found.map((entry) => entry.full);
  }
}

export interface RecordingStoreOptions {
  notice?: (msg: string) => void;
  reportFailure?: (err: Error) => void;
  preferSegments?: () => boolean;
  checkBusy?: () => void;
}

const activeSoloFolders = new Set<string>();

export function isLocalSoloStoreActive(folder: string): boolean {
  return activeSoloFolders.has(path.resolve(folder));
}

function compressPart(lines: Fields[], digest?: crypto.Hash): Buffer {
  const payload = Buffer.from(serializeBatch(lines), 'utf8');
  if (digest) digest.update(payload);
  return zlib.gzipSync(payload);
}

function compressBatch(lines: Fields[], digest?: crypto.Hash): Buffer {
  // Keep the tail independently verifiable even after a multi-megabyte final paste.
  if (lines.length > 1 && lines[lines.length - 1].type === 'sessionEnd') {
    const head = compressPart(lines.slice(0, -1), digest);
    const tail = compressPart([lines[lines.length - 1]], digest);
    return Buffer.concat([head, tail]);
  }
  return compressPart(lines, digest);
}

function sameEventList(a: Fields[], b: Fields[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Serializes serialization, gzip, disk writes, compaction, and close in strict FIFO order.
 */
export class RecordingStore {
  readonly sessionPath: string;
  readonly fileCopies: boolean;
  readonly syncGroupId: string | null;

  private readonly paths: RecordingPaths;
  private readonly clock: SessionClock;
  private readonly notice: (msg: string) => void;
  private readonly reportFailure: (err: Error) => void;
  private readonly preferSegments: () => boolean;
  private readonly checkBusy: () => void;

  private pending: Fields[] = [];
  private queuedChars = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private urgent = false;
  private failure: Error | null = null;
  private closed = false;
  private completion: Promise<void> | null = null;
  private chain: Promise<void> = Promise.resolve();

  // Only touched inside serialized writer chain.
  private readonly active = new Map<string, string>();
  private readonly lengths = new Map<string, number>();
  private prepared = false;
  private holdsSoloLease = false;
  private writeFailed = false;
  private readonly skippedMirrors = new Set<string>();
  private segmented = false;
  private meta: Fields | null = null;
  private batches = 0;
  private readonly sessionDigest = crypto.createHash('sha256');

  constructor(paths: RecordingPaths, clock: SessionClock, options: RecordingStoreOptions = {}) {
    this.paths = paths;
    this.clock = clock;
    this.sessionPath = path.join(paths.sessions, clock.fileName);
    this.fileCopies = clock.fileCopies;
    this.syncGroupId = clock.syncGroupId;
    this.notice = options.notice ?? (() => {});
    this.reportFailure = options.reportFailure ?? (() => {});
    this.preferSegments = options.preferSegments ?? (() => false);
    this.checkBusy = options.checkBusy ?? (() => {});
  }

  emit(type: string, source: SourceInfo | null = null, fields: Fields = {}): void {
    if (this.closed || this.failure !== null) return;
    const event = this.clock.event(type, source, fields);
    const oldFrag = typeof fields.oldFragment === 'string' ? fields.oldFragment : null;
    const newFrag = typeof fields.newFragment === 'string' ? fields.newFragment : null;
    this.queuedChars += newFrag ? newFrag.length : 0;
    if (oldFrag !== newFrag) {
      this.queuedChars += oldFrag ? oldFrag.length : 0;
    }
    if (typeof fields.selectedText === 'string') {
      this.queuedChars += fields.selectedText.length;
    }
    // Include nested maps in the bound. A caret record has eight fields.
    if (Array.isArray(fields.carets)) {
      this.queuedChars += fields.carets.length * 256;
    }
    if (this.pending.length >= 8192 || this.queuedChars > 32 * 1024 * 1024) {
      this.fail(new QueueFull());
      return;
    }
    this.pending.push(event);
    if (!this.urgent && (this.pending.length >= 256 || this.queuedChars >= 524288)) {
      this.urgent = true;
      this.clearTimer();
      this.timer = setTimeout(() => {
        this.timer = null;
        this.enqueue(() => this.writePending());
      }, 0);
    } else if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.enqueue(() => this.writePending());
      }, 1000);
    }
  }

  flushNow(): Promise<void> {
    this.clearTimer();
    return this.enqueue(() => {
      this.writePending();
      if (this.failure !== null) throw this.failure;
    });
  }

  close(): Promise<void> {
    if (this.completion !== null) return this.completion;
    this.emit('sessionEnd');
    this.closed = true;
    this.clearTimer();
    this.completion = this.enqueue(() => {
      try {
        this.writePending();
        if (this.failure !== null) throw this.failure;
        if (this.batches >= 16) {
          const expectedSize = this.lengths.get(this.sessionPath);
          if (expectedSize !== undefined) {
            compactSession(this.sessionPath, expectedSize, this.sessionDigest.digest());
          }
        }
      } finally {
        this.releaseLease();
      }
    });
    return this.completion;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private enqueue(task: () => void): Promise<void> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => {});
    return next;
  }

  private fail(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    if (this.failure === null) {
      this.failure = err;
      this.reportFailure(err);
    }
  }

  private acquireLease(): void {
    if (this.prepared) return;
    this.checkBusy();
    const folderKey = path.resolve(this.paths.folder);
    const segmentMode = this.preferSegments();
    if (!segmentMode) {
      if (activeSoloFolders.has(folderKey)) {
        throw new RecordingBusy();
      }
      activeSoloFolders.add(folderKey);
      this.holdsSoloLease = true;
    }
    try {
      this.paths.prepare();
      this.prepared = true;
    } catch (err) {
      this.releaseLease();
      throw err;
    }
  }

  private releaseLease(): void {
    if (this.holdsSoloLease) {
      activeSoloFolders.delete(path.resolve(this.paths.folder));
      this.holdsSoloLease = false;
    }
  }

  private writePending(): void {
    if (this.writeFailed) return;
    this.clearTimer();
    this.urgent = false;
    this.queuedChars = 0;
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];

    try {
      this.acquireLease();

      const files = new Map<string, Fields[]>();
      if (this.clock.fileCopies) {
        for (const event of batch) {
          if (event.type === 'sessionMeta') this.meta = event;
          const relative = typeof event.relativePath === 'string' ? event.relativePath : null;
          if (relative !== null) {
            let lines = files.get(relative);
            if (!lines) {
              lines = [];
              if (!this.active.has(relative) && this.meta !== null) {
                lines.push(this.meta);
              }
              files.set(relative, lines);
            }
            lines.push(event);
          } else if (event.type === 'sessionEnd') {
            const allTargets = new Set<string>([...this.active.keys(), ...files.keys()]);
            for (const rel of allTargets) {
              let lines = files.get(rel);
              if (!lines) {
                lines = [];
                files.set(rel, lines);
              }
              lines.push(event);
            }
          }
        }
      }

      const member = compressBatch(batch, this.sessionDigest);
      this.append(this.sessionPath, member, true);
      this.batches += 1;

      // Usual case: all edits in this batch belong to one file. Compress once for both logs.
      for (const [relative, lines] of files.entries()) {
        if (this.skippedMirrors.has(relative)) continue;
        try {
          let target = this.active.get(relative);
          if (!target) {
            target = this.mirrorFor(relative);
            this.active.set(relative, target);
          }
          const content = sameEventList(lines, batch) ? member : compressBatch(lines);
          // The project stream is already durable. Sync the redundant mirror on clean close.
          const isFinal = lines[lines.length - 1]?.type === 'sessionEnd';
          this.append(target, content, isFinal);
        } catch {
          // A read-only or broken mirror must not take down the durable session log.
          this.skippedMirrors.add(relative);
          if (this.skippedMirrors.size === 1) {
            this.notice(
              'A file history could not be saved. Project recording continues. Use Open Replay Player (Session).',
            );
          }
        }
      }
    } catch (error) {
      // A partial write may have left an unfinished member. Never append beyond it.
      this.writeFailed = true;
      this.fail(error);
    }
  }

  private mirrorFor(relative: string): string {
    if (this.preferSegments()) {
      return path.join(this.paths.segments(relative), this.clock.fileName);
    }
    const target = this.paths.file(relative);
    this.paths.ensureDirectory(path.dirname(target));
    const stat = statNoFollow(target);
    if (stat === null) return target;
    if (stat.isFile() && !stat.isSymbolicLink() && canAppendHistoryTail(target)) {
      this.lengths.set(target, stat.size);
      return target;
    }
    if (!this.segmented) {
      this.segmented = true;
      this.notice(
        'A previous file history could not be safely extended. It was preserved. New edits are in a separate segment.',
      );
    }
    return path.join(this.paths.segments(relative), this.clock.fileName);
  }

  private append(filePath: string, member: Buffer, sync: boolean): void {
    this.paths.ensureDirectory(path.dirname(filePath));
    const expected = this.lengths.get(filePath);
    const flags =
      expected === undefined
        ? fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW
        : fs.constants.O_WRONLY | fs.constants.O_APPEND | NOFOLLOW;
    if (expected !== undefined) {
      const pre = statNoFollow(filePath);
      if (pre === null || !pre.isFile() || pre.isSymbolicLink()) {
        throw new Error('Unsafe recording file');
      }
    }
    const fd = fs.openSync(filePath, flags, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (stat.size !== (expected ?? 0)) {
        throw new Error('Recording changed outside the writer');
      }
      let written = 0;
      while (written < member.length) {
        written += fs.writeSync(fd, member, written, member.length - written);
      }
      if (sync) {
        fs.fsyncSync(fd);
      }
      this.lengths.set(filePath, (expected ?? 0) + member.length);
    } finally {
      fs.closeSync(fd);
    }
  }
}
