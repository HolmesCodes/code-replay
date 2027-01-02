import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type CaptureMode, isPortableRelativePath } from './metadata';

export interface SyncState {
  version: 1;
  projectPath: string;
  syncGroupId: string;
  active: boolean;
  mode: CaptureMode;
  fileCopies: boolean;
  excludedPaths: string[];
  updatedBy: string;
  updatedByEditor: 'jetbrains' | 'vscode';
  updatedByIde: string;
  startedAt: string;
  updatedAt: string;
  revision: number;
}

export interface SyncPeer {
  version: 1;
  instanceId: string;
  editor: 'jetbrains' | 'vscode';
  ideName: string;
  pid: number;
  recording: boolean;
  syncGroupId: string | null;
  sessionId: string | null;
  sessionFile: string | null;
  updatedAtMs: number;
}

export interface SessionSyncOptions {
  syncRoot?: string;
  pollIntervalMs?: number;
  nowMs?: () => number;
  isPidAlive?: (pid: number) => boolean;
  instanceId?: string;
}

const PEER_TTL_MS = 15_000;
const MAX_JSON_BYTES = 1024 * 1024;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/**
 * Canonical project path matching Kotlin's SessionSync byte-for-byte per docs/SYNC_PROTOCOL.md.
 */
export function canonicalProjectPath(root: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(root);
  } catch {
    resolved = path.resolve(root);
  }
  let normalized = resolved.replace(/\\/g, '/');
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

export function projectSyncKey(root: string): string {
  return crypto.createHash('sha256').update(canonicalProjectPath(root), 'utf8').digest('hex');
}

export function resolveSyncRoot(): string {
  const override = process.env.CODE_REPLAY_SYNC_DIR;
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(os.homedir(), '.code-replay', 'sync');
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function statNoFollow(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function ensurePrivateDir(dirPath: string): void {
  const resolved = path.resolve(dirPath);
  // Find deepest existing ancestor, then create missing children with mode 0700 without following symlinks.
  const missing: string[] = [];
  let cursor = resolved;
  while (true) {
    const stat = statNoFollow(cursor);
    if (stat !== null) {
      if (missing.length === 0) {
        if (!stat.isDirectory() || stat.isSymbolicLink()) {
          throw new Error(`Unsafe sync directory: ${cursor}`);
        }
      } else if (!stat.isDirectory()) {
        // Note: existing ancestor above missing leaf (e.g. /var -> /private/var on macOS) may be a system symlink.
        const real = fs.statSync(cursor);
        if (!real.isDirectory()) {
          throw new Error(`Sync parent is not a directory: ${cursor}`);
        }
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      throw new Error(`Filesystem root does not exist for: ${resolved}`);
    }
    missing.push(cursor);
    cursor = parent;
  }

  for (let i = missing.length - 1; i >= 0; i--) {
    const dir = missing[i];
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    }
    const check = statNoFollow(dir);
    if (check === null || !check.isDirectory() || check.isSymbolicLink()) {
      throw new Error(`Unsafe sync directory: ${dir}`);
    }
  }
}

function readJsonNoFollow(filePath: string): unknown | null {
  let fd: number | null = null;
  try {
    const lstat = statNoFollow(filePath);
    if (lstat === null || !lstat.isFile() || lstat.isSymbolicLink() || lstat.size <= 0 || lstat.size > MAX_JSON_BYTES) {
      return null;
    }
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_JSON_BYTES) return null;
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return JSON.parse(buf.subarray(0, offset).toString('utf8'));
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

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  const existing = statNoFollow(filePath);
  if (existing !== null && existing.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink: ${filePath}`);
  }
  const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const content = Buffer.from(JSON.stringify(payload, null, 2) + '\n', 'utf8');
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    let written = 0;
    while (written < content.length) {
      written += fs.writeSync(fd, content, written, content.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore
    }
    throw err;
  }
}

function normalizeExcludedPaths(paths: string[]): string[] {
  const clean = new Set<string>();
  for (const raw of paths) {
    const normalized = raw.replace(/\\/g, '/').trim().toLowerCase();
    if (normalized.length > 0 && isPortableRelativePath(normalized)) {
      clean.add(normalized);
    }
  }
  return Array.from(clean).sort();
}

function parseSyncState(raw: unknown): SyncState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.projectPath !== 'string') return null;
  if (typeof obj.syncGroupId !== 'string' || obj.syncGroupId.length === 0) return null;
  if (typeof obj.active !== 'boolean') return null;
  if (obj.mode !== 'edits' && obj.mode !== 'with_keys') return null;
  if (typeof obj.fileCopies !== 'boolean') return null;
  if (!Array.isArray(obj.excludedPaths) || !obj.excludedPaths.every((p) => typeof p === 'string')) return null;
  if (typeof obj.updatedBy !== 'string' || obj.updatedBy.length === 0) return null;
  if (obj.updatedByEditor !== 'jetbrains' && obj.updatedByEditor !== 'vscode') return null;
  if (typeof obj.updatedByIde !== 'string') return null;
  if (typeof obj.startedAt !== 'string' || typeof obj.updatedAt !== 'string') return null;
  if (typeof obj.revision !== 'number' || !Number.isInteger(obj.revision) || obj.revision < 1) return null;

  return {
    version: 1,
    projectPath: obj.projectPath,
    syncGroupId: obj.syncGroupId,
    active: obj.active,
    mode: obj.mode,
    fileCopies: obj.fileCopies,
    excludedPaths: normalizeExcludedPaths(obj.excludedPaths as string[]),
    updatedBy: obj.updatedBy,
    updatedByEditor: obj.updatedByEditor,
    updatedByIde: obj.updatedByIde,
    startedAt: obj.startedAt,
    updatedAt: obj.updatedAt,
    revision: obj.revision,
  };
}

function parseSyncPeer(raw: unknown): SyncPeer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.instanceId !== 'string' || obj.instanceId.length === 0) return null;
  if (obj.editor !== 'jetbrains' && obj.editor !== 'vscode') return null;
  if (typeof obj.ideName !== 'string') return null;
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 0) return null;
  if (typeof obj.recording !== 'boolean') return null;
  if (obj.syncGroupId !== null && typeof obj.syncGroupId !== 'string') return null;
  if (obj.sessionId !== null && typeof obj.sessionId !== 'string') return null;
  if (obj.sessionFile !== null && typeof obj.sessionFile !== 'string') return null;
  if (typeof obj.updatedAtMs !== 'number' || !Number.isFinite(obj.updatedAtMs)) return null;

  return {
    version: 1,
    instanceId: obj.instanceId,
    editor: obj.editor,
    ideName: obj.ideName,
    pid: obj.pid,
    recording: obj.recording,
    syncGroupId: obj.syncGroupId,
    sessionId: obj.sessionId,
    sessionFile: obj.sessionFile,
    updatedAtMs: obj.updatedAtMs,
  };
}

export class SessionSync {
  readonly instanceId: string;
  readonly syncDir: string;
  readonly projectPath: string;

  private readonly editor: 'vscode' | 'jetbrains';
  private readonly ideName: string;
  private readonly syncRoot: string;
  private readonly peersDir: string;
  private readonly statePath: string;
  private readonly peerPath: string;
  private readonly pollIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly checkPidAlive: (pid: number) => boolean;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private dirWatcher: fs.FSWatcher | null = null;
  private peersWatcher: fs.FSWatcher | null = null;
  private lastStateKey: string | null = null;
  private lastPeersKey: string | null = null;
  private disposed = false;

  constructor(
    projectRoot: string,
    editor: 'vscode' | 'jetbrains',
    ideName: string,
    options: SessionSyncOptions = {},
  ) {
    this.projectPath = canonicalProjectPath(projectRoot);
    this.editor = editor;
    this.ideName = ideName;
    this.syncRoot = options.syncRoot ? path.resolve(options.syncRoot) : resolveSyncRoot();
    this.syncDir = path.join(this.syncRoot, projectSyncKey(projectRoot));
    this.peersDir = path.join(this.syncDir, 'peers');
    this.statePath = path.join(this.syncDir, 'state.json');
    this.instanceId = options.instanceId ?? `${editor}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    if (!/^[a-zA-Z0-9._-]+$/.test(this.instanceId)) {
      throw new Error(`Invalid sync instanceId: ${this.instanceId}`);
    }
    this.peerPath = path.join(this.peersDir, `${this.instanceId}.json`);
    this.pollIntervalMs = Math.max(25, options.pollIntervalMs ?? 1000);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.checkPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  }

  private ensureSyncDir(): void {
    ensurePrivateDir(this.syncRoot);
    ensurePrivateDir(this.syncDir);
  }

  private ensurePeersDir(): void {
    this.ensureSyncDir();
    ensurePrivateDir(this.peersDir);
  }

  readState(): SyncState | null {
    return parseSyncState(readJsonNoFollow(this.statePath));
  }

  listLivePeers(includeSelf = false): SyncPeer[] {
    const dirStat = statNoFollow(this.peersDir);
    if (dirStat === null || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return [];
    }
    let names: string[];
    try {
      names = fs.readdirSync(this.peersDir);
    } catch {
      return [];
    }
    const now = this.nowMs();
    const live: SyncPeer[] = [];

    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const full = path.join(this.peersDir, name);
      const stat = statNoFollow(full);
      if (stat === null || !stat.isFile() || stat.isSymbolicLink()) continue;
      const peer = parseSyncPeer(readJsonNoFollow(full));
      const isLive =
        peer !== null &&
        now - peer.updatedAtMs <= PEER_TTL_MS &&
        this.checkPidAlive(peer.pid);
      if (!isLive) {
        if (peer === null || peer.instanceId !== this.instanceId) {
          try {
            fs.unlinkSync(full);
          } catch {
            // Opportunistic cleanup; ignore races
          }
        }
        continue;
      }
      if (includeSelf || peer.instanceId !== this.instanceId) {
        live.push(peer);
      }
    }

    live.sort((a, b) => (a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0));
    return live;
  }

  hasLiveRecordingPeer(excludeSyncGroupId?: string | null): boolean {
    return this.listLivePeers(false).some(
      (peer) => peer.recording && (!excludeSyncGroupId || peer.syncGroupId !== excludeSyncGroupId),
    );
  }

  hasLiveSyncedPeer(syncGroupId: string): boolean {
    if (!syncGroupId) return false;
    return this.listLivePeers(false).some((peer) => peer.recording && peer.syncGroupId === syncGroupId);
  }

  publishStart(params: {
    syncGroupId?: string;
    mode: CaptureMode;
    fileCopies: boolean;
    excludedPaths: string[];
  }): SyncState {
    this.ensureSyncDir();
    const prev = this.readState();
    const nowIso = new Date(this.nowMs()).toISOString();
    const syncGroupId = params.syncGroupId ?? crypto.randomUUID();
    const startedAt = prev && prev.syncGroupId === syncGroupId ? prev.startedAt : nowIso;
    const state: SyncState = {
      version: 1,
      projectPath: this.projectPath,
      syncGroupId,
      active: true,
      mode: params.mode,
      fileCopies: params.fileCopies,
      excludedPaths: normalizeExcludedPaths(params.excludedPaths),
      updatedBy: this.instanceId,
      updatedByEditor: this.editor,
      updatedByIde: this.ideName,
      startedAt,
      updatedAt: nowIso,
      revision: (prev?.revision ?? 0) + 1,
    };
    writeJsonAtomic(this.statePath, state);
    this.lastStateKey = this.stateKey(state);
    return state;
  }

  publishStop(syncGroupId: string, excludedPaths: string[]): SyncState | null {
    const prev = this.readState();
    if (!prev || prev.syncGroupId !== syncGroupId) return null;
    this.ensureSyncDir();
    const nowIso = new Date(this.nowMs()).toISOString();
    const state: SyncState = {
      ...prev,
      active: false,
      excludedPaths: normalizeExcludedPaths(excludedPaths),
      updatedBy: this.instanceId,
      updatedByEditor: this.editor,
      updatedByIde: this.ideName,
      updatedAt: nowIso,
      revision: prev.revision + 1,
    };
    writeJsonAtomic(this.statePath, state);
    this.lastStateKey = this.stateKey(state);
    return state;
  }

  publishExclusions(excludedPaths: string[]): SyncState | null {
    const normalized = normalizeExcludedPaths(excludedPaths);
    const prev = this.readState();
    if (!prev) {
      if (normalized.length === 0) return null;
      this.ensureSyncDir();
      const nowIso = new Date(this.nowMs()).toISOString();
      const state: SyncState = {
        version: 1,
        projectPath: this.projectPath,
        syncGroupId: crypto.randomUUID(),
        active: false,
        mode: 'edits',
        fileCopies: true,
        excludedPaths: normalized,
        updatedBy: this.instanceId,
        updatedByEditor: this.editor,
        updatedByIde: this.ideName,
        startedAt: nowIso,
        updatedAt: nowIso,
        revision: 1,
      };
      writeJsonAtomic(this.statePath, state);
      this.lastStateKey = this.stateKey(state);
      return state;
    }
    if (
      prev.excludedPaths.length === normalized.length &&
      prev.excludedPaths.every((item, idx) => item === normalized[idx])
    ) {
      return prev;
    }
    this.ensureSyncDir();
    const nowIso = new Date(this.nowMs()).toISOString();
    const state: SyncState = {
      ...prev,
      excludedPaths: normalized,
      updatedBy: this.instanceId,
      updatedByEditor: this.editor,
      updatedByIde: this.ideName,
      updatedAt: nowIso,
      revision: prev.revision + 1,
    };
    writeJsonAtomic(this.statePath, state);
    this.lastStateKey = this.stateKey(state);
    return state;
  }

  updatePeer(params: {
    recording: boolean;
    syncGroupId: string | null;
    sessionId: string | null;
    sessionFile: string | null;
  }): void {
    this.ensurePeersDir();
    const peer: SyncPeer = {
      version: 1,
      instanceId: this.instanceId,
      editor: this.editor,
      ideName: this.ideName,
      pid: process.pid,
      recording: params.recording,
      syncGroupId: params.syncGroupId,
      sessionId: params.sessionId,
      sessionFile: params.sessionFile,
      updatedAtMs: this.nowMs(),
    };
    writeJsonAtomic(this.peerPath, peer);
  }

  removePeer(): void {
    try {
      const stat = statNoFollow(this.peerPath);
      if (stat !== null && stat.isFile() && !stat.isSymbolicLink()) {
        fs.unlinkSync(this.peerPath);
      }
    } catch {
      // Ignore missing file or cleanup races
    }
  }

  startWatching(callbacks: {
    onRemoteState?: (state: SyncState) => void;
    onPeersChanged?: (peers: SyncPeer[]) => void;
  }): void {
    this.stopWatchers();
    if (this.disposed) return;

    const check = (): void => {
      if (this.disposed) return;
      this.attachFsWatchers(check);

      if (callbacks.onRemoteState) {
        const state = this.readState();
        if (state !== null) {
          const key = this.stateKey(state);
          if (key !== this.lastStateKey) {
            this.lastStateKey = key;
            if (state.updatedBy !== this.instanceId) {
              try {
                callbacks.onRemoteState(state);
              } catch {
                // Keep watcher alive on callback error
              }
            }
          }
        }
      }

      if (callbacks.onPeersChanged) {
        const peers = this.listLivePeers(false);
        const peersKey = this.peersKey(peers);
        if (peersKey !== this.lastPeersKey) {
          this.lastPeersKey = peersKey;
          try {
            callbacks.onPeersChanged(peers);
          } catch {
            // Keep watcher alive on callback error
          }
        }
      }
    };

    this.attachFsWatchers(check);
    this.initialTimer = setTimeout(check, 10);
    this.initialTimer.unref?.();
    this.pollTimer = setInterval(check, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  dispose(): void {
    this.disposed = true;
    this.stopWatchers();
    this.removePeer();
  }

  private stateKey(state: SyncState): string {
    return `${state.revision}:${state.updatedBy}:${state.updatedAt}`;
  }

  private peersKey(peers: SyncPeer[]): string {
    return JSON.stringify(
      peers.map((p) => [p.instanceId, p.editor, p.ideName, p.pid, p.recording, p.syncGroupId, p.sessionId, p.sessionFile]),
    );
  }

  private attachFsWatchers(onChange: () => void): void {
    if (this.dirWatcher === null) {
      const stat = statNoFollow(this.syncDir);
      if (stat !== null && stat.isDirectory() && !stat.isSymbolicLink()) {
        try {
          this.dirWatcher = fs.watch(this.syncDir, () => onChange());
          this.dirWatcher.on('error', () => {
            this.dirWatcher?.close();
            this.dirWatcher = null;
          });
          this.dirWatcher.unref?.();
        } catch {
          this.dirWatcher = null;
        }
      }
    }
    if (this.peersWatcher === null) {
      const stat = statNoFollow(this.peersDir);
      if (stat !== null && stat.isDirectory() && !stat.isSymbolicLink()) {
        try {
          this.peersWatcher = fs.watch(this.peersDir, () => onChange());
          this.peersWatcher.on('error', () => {
            this.peersWatcher?.close();
            this.peersWatcher = null;
          });
          this.peersWatcher.unref?.();
        } catch {
          this.peersWatcher = null;
        }
      }
    }
  }

  private stopWatchers(): void {
    if (this.initialTimer !== null) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.dirWatcher !== null) {
      this.dirWatcher.close();
      this.dirWatcher = null;
    }
    if (this.peersWatcher !== null) {
      this.peersWatcher.close();
      this.peersWatcher = null;
    }
  }
}
