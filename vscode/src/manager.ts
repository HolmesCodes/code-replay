import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CaptureMode, SourceInfo, SessionClock, projectSource } from './metadata';
import { ReplayError, RecordingBusy, QueueFull, RecordingPaths, RecordingStore } from './store';
import { ReplayPage } from './replayPage';
import { createBackup } from './backup';
import { restoreBackup } from './restore';
import { SessionSync, SyncState, SyncPeer } from './sync';
import { RecordingConsent, ConsentVscodeApi, VsMemento, VsQuickPickItem } from './consent';
import { RecordingSession, SessionVscodeApi, VsDisposable, VsUri } from './session';
import { getMessages } from './i18n';

export type View = 'current' | 'session' | 'history' | 'folder' | 'player';

export interface VsStatusBarItem extends VsDisposable {
  text: string;
  tooltip?: string;
  command?: string;
  backgroundColor?: unknown;
  show(): void;
  hide(): void;
}

export interface VsSaveDialogOptions {
  defaultUri?: VsUri;
  filters?: Record<string, string[]>;
  saveLabel?: string;
  title?: string;
}

export interface VsOpenDialogOptions {
  defaultUri?: VsUri;
  canSelectFiles?: boolean;
  canSelectFolders?: boolean;
  canSelectMany?: boolean;
  filters?: Record<string, string[]>;
  openLabel?: string;
  title?: string;
}

export interface ManagerVscodeApi extends SessionVscodeApi, ConsentVscodeApi {
  readonly version?: string;
  readonly env: {
    readonly appName?: string;
    readonly language?: string;
    openExternal(target: VsUri): PromiseLike<boolean>;
  };
  readonly Uri: {
    file(filePath: string): VsUri;
  };
  readonly StatusBarAlignment?: {
    readonly Left: number;
    readonly Right: number;
  };
  readonly ThemeColor?: new (id: string) => unknown;
  readonly window: SessionVscodeApi['window'] &
    ConsentVscodeApi['window'] & {
      createStatusBarItem(alignment?: number, priority?: number): VsStatusBarItem;
      showInformationMessage<T extends string>(
        message: string,
        ...items: T[]
      ): PromiseLike<T | undefined>;
      showWarningMessage<T extends string>(
        message: string,
        ...items: T[]
      ): PromiseLike<T | undefined>;
      showSaveDialog(options?: VsSaveDialogOptions): PromiseLike<VsUri | undefined>;
      showOpenDialog(
        options?: VsOpenDialogOptions
      ): PromiseLike<VsUri[] | undefined>;
    };
}

export interface ManagerOptions {
  playerHtmlPath: string;
  syncRoot?: string;
  syncPollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  platform?: NodeJS.Platform | string;
  nanoTime?: () => bigint;
  now?: () => Date;
  onStateChange?: () => void;
}

export interface StartRecordingParams {
  joinSyncGroupId?: string;
  mode?: CaptureMode;
  fileCopies?: boolean;
  excludedPaths?: Iterable<string>;
}

const DEFAULT_HEARTBEAT_MS = 3000;
const STALE_STATE_MS = 15_000;

function formatBackupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export class EditorRecordingManager {
  readonly consent: RecordingConsent;
  readonly sync: SessionSync;
  readonly statusBarItem: VsStatusBarItem;

  private readonly playerHtmlPath: string;
  private readonly heartbeatIntervalMs: number;
  private readonly platform?: NodeJS.Platform | string;
  private readonly nanoTime?: () => bigint;
  private readonly now: () => Date;
  private readonly onStateChange?: () => void;

  private session: RecordingSession | null = null;
  private starting = false;
  private stopped: Promise<void> = Promise.resolve();
  private transferring = false;
  private latestPath: string | null = null;
  private activeSyncGroupId: string | null = null;
  private activeSessionId: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  private remotePeerIde: string | null = null;
  private remoteSyncGroupId: string | null = null;
  private remoteState: SyncState | null = null;
  private livePeers: SyncPeer[] = [];
  private readonly promptedSyncGroups = new Set<string>();
  private lastExclusionRevision = 0;

  private disposed = false;

  constructor(
    private readonly vscode: ManagerVscodeApi,
    globalState: VsMemento,
    readonly projectRoot: string,
    options: ManagerOptions
  ) {
    this.playerHtmlPath = options.playerHtmlPath;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.platform = options.platform;
    this.nanoTime = options.nanoTime;
    this.now = options.now ?? (() => new Date());
    this.onStateChange = options.onStateChange;

    this.consent = new RecordingConsent(globalState, projectRoot, vscode);

    const ideName = vscode.env.appName || 'Visual Studio Code';
    this.sync = new SessionSync(projectRoot, 'vscode', ideName, {
      syncRoot: options.syncRoot,
      pollIntervalMs: options.syncPollIntervalMs,
    });

    const align = vscode.StatusBarAlignment?.Right ?? 2;
    this.statusBarItem = vscode.window.createStatusBarItem(align, 100);
    this.statusBarItem.command = 'codeReplay.showMenu';
    this.applyStatusBarVisibility();
    this.updateStatusBar();

    this.livePeers = this.sync.listLivePeers(false);
    this.updateStatusBar();

    // Let startWatching handle the initial state.json check cleanly without double-invoking handleRemoteState.
    this.sync.startWatching({
      onRemoteState: (state) => {
        void this.handleRemoteState(state);
      },
      onPeersChanged: (peers) => {
        this.handlePeersChanged(peers);
      },
    });
  }

  private get msg() {
    return getMessages(this.vscode.env.language);
  }

  isRecording(): boolean {
    return this.session !== null;
  }

  isTransferring(): boolean {
    return this.transferring;
  }

  includesKeys(): boolean {
    return this.session?.includeKeys === true;
  }

  skippingCurrentFile(): boolean {
    return this.session?.skippingCurrentFile === true;
  }

  remotePeerRecording(): string | null {
    return this.remotePeerIde;
  }

  currentSyncGroupId(): string | null {
    return this.activeSyncGroupId;
  }

  isSyncedWithPeer(): boolean {
    if (!this.isRecording() || !this.activeSyncGroupId) return false;
    const groupId = this.activeSyncGroupId;
    return (
      this.livePeers.some(
        (p) => p.recording && p.syncGroupId === groupId && p.editor !== 'vscode'
      ) || this.sync.hasLiveSyncedPeer(groupId)
    );
  }

  private syncedPeerName(): string {
    const groupId = this.activeSyncGroupId;
    if (groupId) {
      const peer = this.livePeers.find(
        (p) => p.recording && p.syncGroupId === groupId && p.editor !== 'vscode'
      );
      if (peer?.ideName) return peer.ideName;
    }
    return this.remotePeerIde || 'CLion';
  }

  private applyStatusBarVisibility(): void {
    const cfg = this.vscode.workspace.getConfiguration('codeReplay');
    const show = cfg.get<boolean>('showStatusBar', true);
    if (show === false) {
      this.statusBarItem.hide();
    } else {
      this.statusBarItem.show();
    }
  }

  refreshConfig(): void {
    if (this.disposed) return;
    this.applyStatusBarVisibility();
    this.updateStatusBar();
  }

  updateStatusBar(): void {
    if (this.disposed) return;

    const m = this.msg;
    const recording = this.isRecording();
    const synced = this.isSyncedWithPeer();
    const skipped = this.skippingCurrentFile();
    const keys = this.includesKeys();

    if (!recording) {
      if (this.remotePeerIde) {
        this.statusBarItem.text = `$(broadcast) ${this.remotePeerIde} REC`;
        this.statusBarItem.tooltip = m.statusRemoteTooltip(this.remotePeerIde);
      } else {
        this.statusBarItem.text = '$(circle-outline) Code Replay';
        this.statusBarItem.tooltip = m.statusIdleTooltip;
      }
      this.statusBarItem.backgroundColor = undefined;
    } else if (skipped) {
      this.statusBarItem.text = synced ? '$(sync) REC · Skipped' : '$(record) REC · Skipped';
      this.statusBarItem.tooltip = m.tooltipRecSkipped;
      this.statusBarItem.backgroundColor = this.recordingBackgroundColor();
    } else if (synced) {
      this.statusBarItem.text = keys ? '$(sync) REC + Keys · Synced' : '$(sync) REC · Synced';
      this.statusBarItem.tooltip = m.tooltipRecSynced(this.syncedPeerName(), keys);
      this.statusBarItem.backgroundColor = this.recordingBackgroundColor();
    } else {
      this.statusBarItem.text = keys ? '$(record) REC + Keys' : '$(record) REC';
      this.statusBarItem.tooltip = keys ? m.tooltipRecKeys : m.tooltipRecEdits;
      this.statusBarItem.backgroundColor = this.recordingBackgroundColor();
    }

    this.setContext('codeReplay.isRecording', recording);
    this.setContext('codeReplay.isTransferring', this.transferring);
    this.setContext('codeReplay.remotePeerActive', !recording && this.remotePeerIde !== null);
    this.onStateChange?.();
  }

  private recordingBackgroundColor(): unknown {
    return typeof this.vscode.ThemeColor === 'function'
      ? new this.vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
  }

  private setContext(key: string, value: boolean): void {
    try {
      const res = this.vscode.commands.executeCommand('setContext', key, value);
      if (res && typeof (res as Promise<unknown>).catch === 'function') {
        void (res as Promise<unknown>).catch(() => {});
      }
    } catch {
      // Ignore in mock hosts that don't handle setContext.
    }
  }

  private selectedSource(): SourceInfo | null {
    const editor = this.vscode.window.activeTextEditor;
    if (!editor) return null;
    const doc = editor.document;
    if (!doc || doc.isUntitled || doc.uri.scheme !== 'file') return null;
    const filePath = doc.uri.fsPath || doc.fileName;
    if (!filePath) return null;

    let size = 0;
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile()) return null;
      size = stat.size;
    } catch {
      return null;
    }
    return projectSource(this.projectRoot, filePath, false, size, doc.languageId || 'Plain text');
  }

  currentFileExcluded(): boolean | null {
    const source = this.selectedSource();
    if (!source) return null;
    return this.consent.excludedPaths().has(source.relativePath.toLowerCase());
  }

  async excludeCurrentFile(value?: boolean): Promise<void> {
    if (this.disposed) return;
    if (this.isRecording() || this.transferring) {
      void this.report(this.msg.stopBeforeAction);
      return;
    }
    const source = this.selectedSource();
    if (!source) {
      void this.report(this.msg.selectEligibleFile);
      return;
    }
    const currentlyExcluded = this.consent.excludedPaths().has(source.relativePath.toLowerCase());
    const nextValue = value === undefined ? !currentlyExcluded : value;
    const updated = await this.consent.exclude(source.relativePath, nextValue);
    if (this.consent.syncSessions()) {
      const published = this.sync.publishExclusions([...updated]);
      if (published) {
        this.lastExclusionRevision = Math.max(this.lastExclusionRevision, published.revision);
      }
    }
    void this.vscode.window.showInformationMessage(
      nextValue ? this.msg.fileExcluded(source.relativePath) : this.msg.fileIncluded(source.relativePath)
    );
  }

  async recordingOptions(): Promise<void> {
    if (this.disposed) return;
    if (this.isRecording() || this.transferring) {
      void this.report(this.msg.stopBeforeAction);
      return;
    }
    const before = [...this.consent.excludedPaths()].sort().join('\0');
    const chosen = await this.consent.choose(false);
    if (chosen !== null && this.consent.syncSessions()) {
      const afterSet = this.consent.excludedPaths();
      if ([...afterSet].sort().join('\0') !== before) {
        const published = this.sync.publishExclusions([...afterSet]);
        if (published) {
          this.lastExclusionRevision = Math.max(this.lastExclusionRevision, published.revision);
        }
      }
    }
    this.updateStatusBar();
  }

  async startRecording(params?: StartRecordingParams): Promise<void> {
    if (this.isRecording() || this.starting || this.transferring || this.disposed) return;
    this.starting = true;

    try {
      let mode: CaptureMode;
      let fileCopies: boolean;
      let excludedPaths: Set<string>;
      let syncGroupId: string | null = null;
      let joiningRemote = false;

      if (params?.joinSyncGroupId) {
        syncGroupId = params.joinSyncGroupId;
        mode = params.mode ?? this.consent.current() ?? 'edits';
        fileCopies = params.fileCopies ?? this.consent.fileCopies();
        excludedPaths = new Set(this.consent.excludedPaths());
        if (params.excludedPaths) {
          for (const p of params.excludedPaths) {
            const clean = p.replace(/\\/g, '/').trim().toLowerCase();
            if (clean) excludedPaths.add(clean);
          }
        }
        joiningRemote = true;
      } else {
        // Check if a live remote IDE peer is already recording this project.
        const peers = this.sync.listLivePeers(false);
        this.livePeers = peers;
        const remotePeer = peers.find((p) => p.recording && p.editor !== 'vscode' && p.syncGroupId);
        const state = this.sync.readState();
        const activeRemoteGroup =
          remotePeer?.syncGroupId ??
          (state && state.active && state.updatedByEditor !== 'vscode' && this.isStateFresh(state)
            ? state.syncGroupId
            : null);

        const resolvedMode = this.consent.current() ?? (await this.consent.choose(true));
        if (!resolvedMode) return;
        if (this.isRecording() || this.transferring || this.disposed) return;

        mode = resolvedMode;
        fileCopies = this.consent.fileCopies();
        excludedPaths = this.consent.excludedPaths();

        if (activeRemoteGroup) {
          const peerName = remotePeer?.ideName ?? state?.updatedByIde ?? 'CLion';
          if (!this.consent.syncSessions()) {
            const choice = await this.vscode.window.showInformationMessage(
              this.msg.joinPeerPrompt(peerName),
              this.msg.joinSessionBtn
            );
            if (choice !== this.msg.joinSessionBtn) return;
            if (this.isRecording() || this.transferring || this.disposed) return;
          }
          syncGroupId = activeRemoteGroup;
          joiningRemote = true;
          if (state && state.syncGroupId === activeRemoteGroup) {
            fileCopies = state.fileCopies;
            for (const p of state.excludedPaths) {
              const clean = p.replace(/\\/g, '/').trim().toLowerCase();
              if (clean) excludedPaths.add(clean);
            }
          }
        } else if (this.consent.syncSessions()) {
          const published = this.sync.publishStart({
            mode,
            fileCopies,
            excludedPaths: [...excludedPaths],
          });
          syncGroupId = published.syncGroupId;
          this.lastExclusionRevision = Math.max(this.lastExclusionRevision, published.revision);
        }
      }

      const ideName = this.vscode.env.appName || 'Visual Studio Code';
      const ideVersion = this.vscode.version || '0.0.0';
      const clock = new SessionClock(ideName, ideVersion, {
        fileCopies,
        syncGroupId,
        nanoTime: this.nanoTime,
        now: this.now,
      });
      const paths = new RecordingPaths(this.projectRoot);
      const sessionPath = path.join(paths.sessions, clock.fileName);
      let reportedFailure = false;

      const store = new RecordingStore(paths, clock, {
        notice: (message) => {
          if (!this.disposed) void this.report(message);
        },
        reportFailure: (error) => {
          if (this.disposed) return;
          reportedFailure = true;
          if (this.session?.store.sessionPath === sessionPath) {
            void this.stopRecording({ propagateSync: false });
          }
          if (this.latestPath === sessionPath) {
            this.latestPath = null;
          }
          if (error instanceof RecordingBusy || error instanceof QueueFull) {
            void this.report(error.message);
          } else {
            void this.report(this.msg.savingStopped);
          }
        },
        preferSegments: () =>
          syncGroupId !== null && (joiningRemote || this.sync.hasLiveSyncedPeer(syncGroupId)),
        checkBusy: () => {
          if (this.sync.hasLiveRecordingPeer(syncGroupId)) {
            throw new RecordingBusy(this.msg.syncBusyConflict);
          }
        },
      });

      const created = new RecordingSession(this.vscode, this.projectRoot, store, {
        includeKeys: mode === 'with_keys',
        excludedPaths,
        syncGroupId,
        platform: this.platform,
        nanoTime: this.nanoTime,
        onVisibilityChanged: () => {
          if (this.isRecording()) this.updateStatusBar();
        },
      });

      this.session = created;
      this.latestPath = store.sessionPath;
      this.activeSyncGroupId = syncGroupId;
      this.activeSessionId = clock.id;

      try {
        created.start();
        // Reserve writer and persist initial snapshot without waiting for the 1s timer.
        await store.flushNow();
        if (this.session !== created) {
          // Store reported a failure during initial flush (e.g. RecordingBusy) and stopped us.
          return;
        }
        this.publishPeerHeartbeat();
        this.startHeartbeatTimer();
        this.remotePeerIde = null;
        this.remoteSyncGroupId = null;
        this.remoteState = null;
        this.livePeers = this.sync.listLivePeers(false);
        this.updateStatusBar();
      } catch (error) {
        await this.stopRecording({ propagateSync: !joiningRemote });
        this.latestPath = null;
        if (!reportedFailure) {
          if (error instanceof RecordingBusy || error instanceof QueueFull) {
            void this.report(error.message);
          } else {
            void this.report(this.msg.startFailed);
          }
        }
      }
    } finally {
      this.starting = false;
    }
  }

  async stopRecording(options?: { propagateSync?: boolean }): Promise<void> {
    const propagateSync = options?.propagateSync ?? true;
    const active = this.session;
    if (!active) return this.stopped;

    const groupId = this.activeSyncGroupId;
    this.session = null;
    this.activeSyncGroupId = null;
    this.activeSessionId = null;
    this.stopHeartbeatTimer();

    try {
      active.flushPosition();
    } finally {
      try {
        active.dispose();
      } finally {
        this.stopped = active.store.close();
        try {
          this.sync.removePeer();
        } catch {
          // Ignore peer removal errors on shutdown.
        }
        if (propagateSync && groupId && this.consent.syncSessions()) {
          try {
            this.sync.publishStop(groupId, [...this.consent.excludedPaths()]);
          } catch {
            // Ignore sync publish errors on shutdown.
          }
        }
        this.updateStatusBar();
      }
    }

    return this.stopped;
  }

  flushNow(): Promise<void> {
    const active = this.session;
    if (!active) return this.stopped;
    active.flushPosition();
    return active.store.flushNow();
  }

  private startHeartbeatTimer(): void {
    this.stopHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      this.publishPeerHeartbeat();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private publishPeerHeartbeat(): void {
    if (!this.session || this.disposed) return;
    try {
      this.sync.updatePeer({
        recording: true,
        syncGroupId: this.activeSyncGroupId,
        sessionId: this.activeSessionId,
        sessionFile: path.basename(this.session.store.sessionPath),
      });
    } catch {
      // Heartbeat failures are non-fatal to local recording.
    }
  }

  private isStateFresh(state: SyncState): boolean {
    if (this.sync.hasLiveSyncedPeer(state.syncGroupId)) return true;
    const updatedMs = Date.parse(state.updatedAt);
    if (!Number.isFinite(updatedMs)) return false;
    return this.now().getTime() - updatedMs <= STALE_STATE_MS;
  }

  async handleRemoteState(state: SyncState): Promise<void> {
    if (this.disposed) return;
    if (state.updatedBy === this.sync.instanceId) return;
    if (state.updatedByEditor === 'vscode') return;

    this.livePeers = this.sync.listLivePeers(false);
    const ide = state.updatedByIde || 'CLion';

    // Sync remote exclusion updates from CLion while idle (including when state.active === false).
    if (
      !this.isRecording() &&
      !this.starting &&
      !this.transferring &&
      this.consent.syncSessions() &&
      state.revision > this.lastExclusionRevision
    ) {
      this.lastExclusionRevision = state.revision;
      if (state.active) {
        if (state.excludedPaths.length > 0) {
          await this.consent.mergeExcludedPaths(state.excludedPaths);
        }
      } else {
        await this.consent.setExcludedPaths(state.excludedPaths);
      }
    }

    if (state.active) {
      if (!this.isStateFresh(state)) return;

      if (this.isRecording()) {
        if (this.activeSyncGroupId === state.syncGroupId) {
          this.updateStatusBar();
        }
        return;
      }
      if (this.starting || this.transferring) return;

      if (this.consent.syncSessions() && this.consent.current() !== null) {
        await this.startRecording({
          joinSyncGroupId: state.syncGroupId,
          mode: state.mode,
          fileCopies: state.fileCopies,
          excludedPaths: state.excludedPaths,
        });
        if (this.isRecording()) {
          void this.vscode.window.showInformationMessage(this.msg.syncedAutoStarted(ide));
        }
        return;
      }

      // Not eligible for silent auto-join: show status bar badge & non-blocking prompt once per group.
      this.remotePeerIde = ide;
      this.remoteSyncGroupId = state.syncGroupId;
      this.remoteState = state;
      this.updateStatusBar();

      if (!this.promptedSyncGroups.has(state.syncGroupId)) {
        this.promptedSyncGroups.add(state.syncGroupId);
        void this.promptRemoteJoin(state, ide);
      }
      return;
    }

    // Remote session stopped (`state.active === false`).
    this.lastExclusionRevision = Math.max(this.lastExclusionRevision, state.revision);
    if (this.remoteSyncGroupId === state.syncGroupId) {
      this.remotePeerIde = null;
      this.remoteSyncGroupId = null;
      this.remoteState = null;
      this.updateStatusBar();
    }

    if (this.isRecording() && this.activeSyncGroupId === state.syncGroupId) {
      await this.stopRecording({ propagateSync: false });
      void this.vscode.window.showInformationMessage(this.msg.syncedAutoStopped(ide));
    }
  }

  private async promptRemoteJoin(state: SyncState, ide: string): Promise<void> {
    const choice = await this.vscode.window.showInformationMessage(
      this.msg.remoteStarted(ide),
      this.msg.joinSessionBtn,
      this.msg.alwaysSyncBtn
    );
    if (this.disposed || this.isRecording() || this.transferring) return;
    if (!choice) return;

    // Verify remote session is still active before joining.
    const latest = this.sync.readState();
    if (latest && latest.syncGroupId === state.syncGroupId && !latest.active) return;

    if (choice === this.msg.alwaysSyncBtn) {
      await this.consent.setSyncSessions(true);
      await this.consent.setMode(state.mode);
      await this.consent.setFileCopies(state.fileCopies);
      if (state.excludedPaths.length > 0) {
        await this.consent.mergeExcludedPaths(state.excludedPaths);
      }
    }

    if (choice === this.msg.joinSessionBtn || choice === this.msg.alwaysSyncBtn) {
      await this.startRecording({
        joinSyncGroupId: state.syncGroupId,
        mode: state.mode,
        fileCopies: state.fileCopies,
        excludedPaths: state.excludedPaths,
      });
    }
  }

  async joinRemoteSession(): Promise<void> {
    if (this.disposed || this.isRecording() || this.starting || this.transferring) return;
    const state = this.remoteState ?? this.sync.readState();
    if (state && state.active && state.updatedByEditor !== 'vscode' && this.isStateFresh(state)) {
      await this.startRecording({
        joinSyncGroupId: state.syncGroupId,
        mode: state.mode,
        fileCopies: state.fileCopies,
        excludedPaths: state.excludedPaths,
      });
      return;
    }
    await this.startRecording();
  }

  private handlePeersChanged(peers: SyncPeer[]): void {
    if (this.disposed) return;
    this.livePeers = peers;

    if (!this.isRecording() && this.remoteSyncGroupId) {
      const stillLive = peers.some(
        (p) => p.recording && p.syncGroupId === this.remoteSyncGroupId && p.editor !== 'vscode'
      );
      if (!stillLive) {
        const latest = this.sync.readState();
        if (!latest || !latest.active || !this.isStateFresh(latest)) {
          this.remotePeerIde = null;
          this.remoteSyncGroupId = null;
          this.remoteState = null;
        }
      }
    }
    this.updateStatusBar();
  }

  async open(view: View): Promise<string | null> {
    if (this.disposed) return null;
    const paths = new RecordingPaths(this.projectRoot);
    let currentRelative: string | null = null;

    if (view === 'current') {
      const source = this.selectedSource();
      if (!source) {
        void this.report(this.msg.selectEligibleFile);
        return null;
      }
      currentRelative = source.relativePath;
    }

    // Flush pending events first. A previous write failure must not block opening older recordings.
    try {
      if (!this.isRecording() || view === 'folder') {
        await this.flushNow().catch(() => {});
      } else {
        await this.flushNow();
      }
    } catch (error) {
      if (error instanceof ReplayError) {
        void this.report(error.message);
      } else {
        void this.report(this.msg.openFailed);
      }
      return null;
    }

    try {
      if (view !== 'player') {
        paths.requireHistory();
      }
      if (view === 'folder') {
        try {
          await this.vscode.env.openExternal(this.vscode.Uri.file(paths.folder));
        } catch {
          void this.report(this.msg.openFolderFallback);
        }
        return paths.folder;
      }

      const replay = new ReplayPage(this.playerHtmlPath);
      let pagePath: string;
      switch (view) {
        case 'player':
          pagePath = replay.standalone();
          break;
        case 'current':
          pagePath = replay.current(paths, currentRelative!);
          break;
        case 'session':
          pagePath = replay.session(paths, this.latestPath);
          break;
        case 'history':
          pagePath = replay.history(paths);
          break;
      }

      await this.vscode.env.openExternal(this.vscode.Uri.file(pagePath));
      return pagePath;
    } catch (error) {
      if (error instanceof ReplayError) {
        void this.report(error.message);
      } else {
        void this.report(this.msg.openFailed);
      }
      return null;
    }
  }

  async backUpRecordings(): Promise<number | null> {
    if (this.disposed) return null;
    if (this.isRecording()) {
      void this.report(this.msg.stopBeforeAction);
      return null;
    }
    if (this.transferring) {
      void this.report(this.msg.transferInProgress);
      return null;
    }
    if (this.sync.hasLiveRecordingPeer(null)) {
      void this.report(this.msg.syncBusyConflict);
      return null;
    }
    const defaultName = `code-replay-backup-${formatBackupTimestamp(this.now())}.zip`;
    const target = await this.vscode.window.showSaveDialog({
      title: this.msg.backupSaveTitle,
      saveLabel: this.msg.backupSaveLabel,
      defaultUri: this.vscode.Uri.file(path.join(os.homedir(), defaultName)),
      filters: { 'ZIP Archive': ['zip'] },
    });
    if (!target || this.disposed || this.isRecording() || this.transferring) return null;

    try {
      const count = await this.backUpTo(target.fsPath);
      void this.vscode.window.showInformationMessage(this.msg.backupSuccess(count));
      return count;
    } catch (error) {
      if (error instanceof ReplayError || error instanceof RecordingBusy) {
        void this.report(error.message);
      } else {
        void this.report(this.msg.backupFailed);
      }
      return null;
    }
  }

  async restoreRecordings(): Promise<number | null> {
    if (this.disposed) return null;
    if (this.isRecording()) {
      void this.report(this.msg.stopBeforeAction);
      return null;
    }
    if (this.transferring) {
      void this.report(this.msg.transferInProgress);
      return null;
    }
    if (this.sync.hasLiveRecordingPeer(null)) {
      void this.report(this.msg.syncBusyConflict);
      return null;
    }
    const picked = await this.vscode.window.showOpenDialog({
      title: this.msg.restoreOpenTitle,
      openLabel: this.msg.restoreOpenLabel,
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: { 'ZIP Archive': ['zip'] },
    });
    const source = picked?.[0];
    if (!source || this.disposed || this.isRecording() || this.transferring) return null;

    try {
      const count = await this.restoreFrom(source.fsPath);
      void this.vscode.window.showInformationMessage(this.msg.restoreSuccess(count));
      return count;
    } catch (error) {
      if (error instanceof ReplayError || error instanceof RecordingBusy) {
        void this.report(error.message);
      } else {
        void this.report(this.msg.restoreFailed);
      }
      return null;
    }
  }

  async backUpTo(destination: string): Promise<number> {
    return this.runTransfer((paths) =>
      createBackup(paths, destination, this.playerHtmlPath, {
        checkBusy: () => {
          if (this.sync.hasLiveRecordingPeer(null)) {
            throw new RecordingBusy(this.msg.syncBusyConflict);
          }
        },
      })
    );
  }

  async restoreFrom(sourceZip: string): Promise<number> {
    return this.runTransfer((paths) => {
      const count = restoreBackup(paths, sourceZip);
      this.latestPath = null;
      return count;
    });
  }

  private async runTransfer(operation: (paths: RecordingPaths) => number): Promise<number> {
    if (this.isRecording() || this.starting || this.transferring || this.disposed) {
      throw new RecordingBusy(this.msg.stopBeforeAction);
    }
    this.transferring = true;
    this.updateStatusBar();
    try {
      // Queue behind any final stop flush, even if a prior write failed.
      await this.stopped.catch(() => {});
      const paths = new RecordingPaths(this.projectRoot);
      return operation(paths);
    } finally {
      this.transferring = false;
      this.updateStatusBar();
    }
  }

  async showSyncStatus(): Promise<string> {
    const m = this.msg;
    const peers = this.sync.listLivePeers(false);
    this.livePeers = peers;

    const parts: string[] = [];
    parts.push(this.consent.syncSessions() ? m.syncStatusEnabled : m.syncStatusDisabled);

    if (this.isRecording()) {
      parts.push(
        this.isSyncedWithPeer()
          ? m.syncStatusRecordingSynced(this.syncedPeerName())
          : m.syncStatusRecordingSolo
      );
    } else if (this.remotePeerIde) {
      parts.push(m.syncStatusRemoteRecording(this.remotePeerIde));
    } else {
      parts.push(m.syncStatusIdle);
    }

    const groupId = this.activeSyncGroupId ?? this.remoteSyncGroupId;
    if (groupId) {
      parts.push(m.syncStatusGroup(groupId));
    }

    if (peers.length === 0) {
      parts.push(m.syncStatusNoPeers);
    } else {
      const names = peers
        .map((p) => `${p.ideName}${p.recording ? ' (REC)' : ''}`)
        .join(', ');
      parts.push(m.syncStatusPeers(names));
    }

    const summary = parts.join(' · ');
    void this.vscode.window.showInformationMessage(summary);
    return summary;
  }

  async showMenu(): Promise<void> {
    if (this.disposed) return;
    const m = this.msg;
    const items: VsQuickPickItem[] = [];

    if (!this.isRecording() && this.remotePeerIde) {
      items.push({
        id: 'join',
        label: `$(sync) ${m.menuJoinPeer(this.remotePeerIde)}`,
        description: this.remoteSyncGroupId ? this.remoteSyncGroupId.slice(0, 8) : undefined,
      });
    }

    if (this.isRecording()) {
      items.push({ id: 'stop', label: `$(debug-stop) ${m.menuStop}` });
    } else {
      items.push({ id: 'start', label: `$(record) ${m.menuStart}` });
    }

    items.push(
      { id: 'openFile', label: `$(file-code) ${m.menuOpenFile}` },
      { id: 'openSession', label: `$(play-circle) ${m.menuOpenSession}` },
      { id: 'openHistory', label: `$(history) ${m.menuOpenHistory}` },
      { id: 'openPlayer', label: `$(browser) ${m.menuOpenPlayer}` },
      { id: 'openFolder', label: `$(folder-opened) ${m.menuOpenFolder}` }
    );

    if (!this.isRecording() && !this.transferring) {
      const excluded = this.currentFileExcluded();
      items.push(
        { id: 'backup', label: `$(archive) ${m.menuBackUp}` },
        { id: 'restore', label: `$(cloud-download) ${m.menuRestore}` },
        { id: 'options', label: `$(settings-gear) ${m.menuOptions}` }
      );
      if (excluded !== null) {
        items.push({
          id: 'exclude',
          label: excluded ? `$(eye) ${m.menuIncludeFile}` : `$(eye-closed) ${m.menuExcludeFile}`,
        });
      }
    }

    items.push({ id: 'syncStatus', label: `$(broadcast) ${m.menuSyncStatus}` });

    const picked = await this.vscode.window.showQuickPick(items, {
      title: m.appName,
      placeHolder: m.menuPlaceholder,
    });
    if (!picked) return;

    switch (picked.id) {
      case 'join':
        await this.joinRemoteSession();
        break;
      case 'start':
        await this.startRecording();
        break;
      case 'stop':
        await this.stopRecording();
        break;
      case 'openFile':
        await this.open('current');
        break;
      case 'openSession':
        await this.open('session');
        break;
      case 'openHistory':
        await this.open('history');
        break;
      case 'openPlayer':
        await this.open('player');
        break;
      case 'openFolder':
        await this.open('folder');
        break;
      case 'backup':
        await this.backUpRecordings();
        break;
      case 'restore':
        await this.restoreRecordings();
        break;
      case 'options':
        await this.recordingOptions();
        break;
      case 'exclude':
        await this.excludeCurrentFile();
        break;
      case 'syncStatus':
        await this.showSyncStatus();
        break;
    }
  }

  private report(message: string): PromiseLike<string | undefined> {
    return this.vscode.window.showWarningMessage(`${this.msg.appName}: ${message}`);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.stopHeartbeatTimer();
    try {
      await this.stopRecording({ propagateSync: true });
    } catch {
      // Best-effort flush on deactivate.
    }
    try {
      this.sync.removePeer();
    } catch {
      // Ignore.
    }
    this.sync.dispose();
    this.statusBarItem.dispose();
  }
}
