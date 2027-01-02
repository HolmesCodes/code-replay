import fs from 'node:fs';
import path from 'node:path';
import { EditorRecordingManager, ManagerVscodeApi, VsStatusBarItem } from './manager';
import { ReplayPage } from './replayPage';
import { VsMemento, VsQuickPickItem } from './consent';
import { VsDisposable, VsUri } from './session';
import { getMessages } from './i18n';

declare function require(id: string): unknown;

export interface VsWorkspaceFolder {
  readonly uri: VsUri;
  readonly name: string;
  readonly index: number;
}

export interface VsExtensionContext {
  readonly extensionPath: string;
  readonly globalState: VsMemento;
  readonly subscriptions: VsDisposable[];
}

export interface VsTreeItem {
  label: string;
  description?: string;
  tooltip?: string;
  iconPath?: unknown;
  collapsibleState?: number;
  command?: {
    command: string;
    title: string;
    arguments?: unknown[];
  };
}

export interface VsTreeDataProvider<T> {
  readonly onDidChangeTreeData?: (listener: (e?: T | null | void) => unknown) => VsDisposable;
  getTreeItem(element: T): VsTreeItem;
  getChildren(element?: T): T[];
}

export interface VsEventEmitter<T> extends VsDisposable {
  readonly event: (listener: (e: T) => unknown) => VsDisposable;
  fire(data: T): void;
}

export interface ExtensionVscodeApi extends ManagerVscodeApi {
  readonly ThemeIcon?: new (id: string) => unknown;
  readonly EventEmitter?: new <T>() => VsEventEmitter<T>;
  readonly window: ManagerVscodeApi['window'] & {
    registerTreeDataProvider?<T>(viewId: string, provider: VsTreeDataProvider<T>): VsDisposable;
  };
  readonly workspace: ManagerVscodeApi['workspace'] & {
    readonly workspaceFolders?: readonly VsWorkspaceFolder[];
    getWorkspaceFolder?(uri: VsUri): VsWorkspaceFolder | undefined;
    onDidChangeWorkspaceFolders?(
      listener: (e: {
        readonly added: readonly VsWorkspaceFolder[];
        readonly removed: readonly VsWorkspaceFolder[];
      }) => unknown
    ): VsDisposable;
    onDidChangeConfiguration?(
      listener: (e: { affectsConfiguration(section: string): boolean }) => unknown
    ): VsDisposable;
  };
}

let activeController: ExtensionController | null = null;

function resolvePlayerHtmlPath(extensionPath: string): string {
  const bundled = path.join(extensionPath, 'dist', 'player.html');
  if (fs.existsSync(bundled)) return bundled;
  const repoFallback = path.resolve(extensionPath, '..', 'player.html');
  if (fs.existsSync(repoFallback)) return repoFallback;
  return bundled;
}

class CodeReplayTreeProvider implements VsTreeDataProvider<VsTreeItem>, VsDisposable {
  private readonly emitter: VsEventEmitter<VsTreeItem | undefined> | null;
  private readonly listeners = new Set<(e?: VsTreeItem | null | void) => unknown>();

  readonly onDidChangeTreeData: (listener: (e?: VsTreeItem | null | void) => unknown) => VsDisposable;

  constructor(
    private readonly vscode: ExtensionVscodeApi,
    private readonly getManager: () => EditorRecordingManager | null
  ) {
    if (typeof vscode.EventEmitter === 'function') {
      this.emitter = new vscode.EventEmitter<VsTreeItem | undefined>();
      this.onDidChangeTreeData = this.emitter.event;
    } else {
      this.emitter = null;
      this.onDidChangeTreeData = (listener) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
      };
    }
  }

  refresh(): void {
    if (this.emitter) {
      this.emitter.fire(undefined);
    } else {
      for (const listener of this.listeners) {
        try {
          listener(undefined);
        } catch {
          // Ignore listener error.
        }
      }
    }
  }

  getTreeItem(element: VsTreeItem): VsTreeItem {
    return element;
  }

  private icon(id: string): unknown {
    return typeof this.vscode.ThemeIcon === 'function' ? new this.vscode.ThemeIcon(id) : undefined;
  }

  private actionItem(label: string, command: string, iconId: string, description?: string): VsTreeItem {
    return {
      label,
      description,
      tooltip: description ? `${label} — ${description}` : label,
      iconPath: this.icon(iconId),
      collapsibleState: 0,
      command: { command, title: label },
    };
  }

  getChildren(element?: VsTreeItem): VsTreeItem[] {
    if (element) return [];

    const ru = (this.vscode.env.language || '').toLowerCase().startsWith('ru');
    const msg = getMessages(this.vscode.env.language);
    const mgr = this.getManager();

    if (!mgr) {
      return [
        {
          label: ru ? 'Папка проекта не открыта' : 'No project folder open',
          description: ru ? 'Откройте папку для записи' : 'Open a folder to record',
          tooltip: msg.noWorkspace,
          iconPath: this.icon('info'),
          collapsibleState: 0,
        },
        this.actionItem(
          ru ? 'Открыть папку проекта…' : 'Open Project Folder…',
          'workbench.action.files.openFolder',
          'folder-opened'
        ),
        this.actionItem(msg.menuOpenPlayer, 'codeReplay.openPlayer', 'browser'),
      ];
    }

    const items: VsTreeItem[] = [];
    const recording = mgr.isRecording();
    const synced = mgr.isSyncedWithPeer();
    const remoteIde = mgr.remotePeerRecording();
    const projectName = path.basename(mgr.projectRoot);

    if (recording) {
      const mode = mgr.includesKeys() ? msg.modeKeysShort : msg.modeEditsShort;
      const stateDesc = synced
        ? `${mode} · ${ru ? 'Синхр.' : 'Synced'}`
        : mgr.skippingCurrentFile()
          ? ru
            ? 'Текущий файл пропущен'
            : 'Current file skipped'
          : mode;
      items.push({
        label: ru ? `Запись: ${projectName}` : `Recording: ${projectName}`,
        description: stateDesc,
        iconPath: this.icon(synced ? 'sync' : 'record'),
        collapsibleState: 0,
        command: { command: 'codeReplay.syncStatus', title: msg.menuSyncStatus },
      });
      items.push(this.actionItem(msg.menuStop, 'codeReplay.stopRecording', 'debug-stop'));
    } else {
      if (remoteIde) {
        items.push(
          this.actionItem(
            msg.menuJoinPeer(remoteIde),
            'codeReplay.startRecording',
            'broadcast',
            ru ? 'Нажмите, чтобы присоединиться' : 'Click to join'
          )
        );
      } else {
        items.push({
          label: projectName,
          description: ru ? 'Готово к записи' : 'Idle',
          iconPath: this.icon('circle-outline'),
          collapsibleState: 0,
          command: { command: 'codeReplay.syncStatus', title: msg.menuSyncStatus },
        });
      }
      items.push(this.actionItem(msg.menuStart, 'codeReplay.startRecording', 'record'));
    }

    items.push(
      this.actionItem(msg.menuOpenSession, 'codeReplay.openSessionReplay', 'play'),
      this.actionItem(msg.menuOpenFile, 'codeReplay.openFileReplay', 'file-code'),
      this.actionItem(msg.menuOpenHistory, 'codeReplay.openHistory', 'history'),
      this.actionItem(msg.menuOpenPlayer, 'codeReplay.openPlayer', 'browser'),
      this.actionItem(msg.menuOpenFolder, 'codeReplay.openFolder', 'folder-opened')
    );

    if (!recording) {
      const excluded = mgr.currentFileExcluded();
      items.push(
        this.actionItem(msg.menuBackUp, 'codeReplay.backUp', 'archive'),
        this.actionItem(msg.menuRestore, 'codeReplay.restore', 'cloud-download'),
        this.actionItem(msg.menuOptions, 'codeReplay.recordingOptions', 'gear')
      );
      if (excluded !== null) {
        items.push(
          this.actionItem(
            excluded ? msg.menuIncludeFile : msg.menuExcludeFile,
            'codeReplay.excludeCurrentFile',
            excluded ? 'eye' : 'eye-closed'
          )
        );
      }
    }

    items.push(this.actionItem(msg.menuSyncStatus, 'codeReplay.syncStatus', 'sync'));
    return items;
  }

  dispose(): void {
    this.emitter?.dispose();
    this.listeners.clear();
  }
}

export class ExtensionController {
  private readonly managers = new Map<string, EditorRecordingManager>();
  private readonly disposables: VsDisposable[] = [];
  private readonly playerHtmlPath: string;
  private readonly idleStatusBarItem: VsStatusBarItem;
  private readonly treeProvider: CodeReplayTreeProvider;

  constructor(
    private readonly context: VsExtensionContext,
    private readonly vscode: ExtensionVscodeApi,
    options?: {
      playerHtmlPath?: string;
      syncRoot?: string;
      syncPollIntervalMs?: number;
      heartbeatIntervalMs?: number;
    }
  ) {
    this.playerHtmlPath = options?.playerHtmlPath ?? resolvePlayerHtmlPath(context.extensionPath);

    const align = vscode.StatusBarAlignment?.Right ?? 2;
    this.idleStatusBarItem = vscode.window.createStatusBarItem(align, 100);
    this.idleStatusBarItem.text = '$(circle-outline) Code Replay';
    this.idleStatusBarItem.tooltip = getMessages(vscode.env.language).statusIdleTooltip;
    this.idleStatusBarItem.command = 'codeReplay.showMenu';

    this.treeProvider = new CodeReplayTreeProvider(vscode, () => this.pickManager());
    if (typeof vscode.window.registerTreeDataProvider === 'function') {
      const reg = vscode.window.registerTreeDataProvider('codeReplay.panel', this.treeProvider);
      this.disposables.push(reg);
      context.subscriptions.push(reg);
    }

    const createForFolder = (folder: VsWorkspaceFolder) => {
      if (folder.uri.scheme !== 'file') return;
      const root = path.resolve(folder.uri.fsPath);
      if (this.managers.has(root)) return;
      const mgr = new EditorRecordingManager(vscode, context.globalState, root, {
        playerHtmlPath: this.playerHtmlPath,
        syncRoot: options?.syncRoot,
        syncPollIntervalMs: options?.syncPollIntervalMs,
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
        onStateChange: () => this.treeProvider.refresh(),
      });
      this.managers.set(root, mgr);
    };

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      createForFolder(folder);
    }
    this.syncIdleStatusBar();

    if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
      this.disposables.push(
        vscode.workspace.onDidChangeWorkspaceFolders((e) => {
          for (const removed of e.removed) {
            const root = path.resolve(removed.uri.fsPath);
            const mgr = this.managers.get(root);
            if (mgr) {
              this.managers.delete(root);
              void mgr.dispose();
            }
          }
          for (const added of e.added) {
            createForFolder(added);
          }
          this.syncIdleStatusBar();
          this.treeProvider.refresh();
        })
      );
    }

    if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
      this.disposables.push(
        vscode.window.onDidChangeActiveTextEditor(() => {
          this.treeProvider.refresh();
        })
      );
    }

    if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
      this.disposables.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
          if (e.affectsConfiguration('codeReplay')) {
            for (const mgr of this.managers.values()) {
              mgr.refreshConfig();
            }
            this.syncIdleStatusBar();
            this.treeProvider.refresh();
          }
        })
      );
    }

    this.registerCommands();
  }

  private syncIdleStatusBar(): void {
    const cfg = this.vscode.workspace.getConfiguration('codeReplay');
    const show = cfg.get<boolean>('showStatusBar', true);
    if (this.managers.size === 0 && show !== false) {
      this.idleStatusBarItem.show();
    } else {
      this.idleStatusBarItem.hide();
    }
  }

  getIdleStatusBarItem(): VsStatusBarItem {
    return this.idleStatusBarItem;
  }

  getTreeProvider(): CodeReplayTreeProvider {
    return this.treeProvider;
  }

  getManagers(): readonly EditorRecordingManager[] {
    return [...this.managers.values()];
  }

  private pickManager(): EditorRecordingManager | null {
    const activeDoc = this.vscode.window.activeTextEditor?.document;
    if (activeDoc && activeDoc.uri.scheme === 'file') {
      const folder = this.vscode.workspace.getWorkspaceFolder?.(activeDoc.uri);
      if (folder && folder.uri.scheme === 'file') {
        const mgr = this.managers.get(path.resolve(folder.uri.fsPath));
        if (mgr) return mgr;
      }
      const docPath = path.resolve(activeDoc.uri.fsPath || activeDoc.fileName);
      for (const [root, mgr] of this.managers) {
        if (docPath === root || docPath.startsWith(root + path.sep)) {
          return mgr;
        }
      }
    }
    const first = this.managers.values().next();
    return first.done ? null : first.value;
  }

  private requireManager(): EditorRecordingManager | null {
    const mgr = this.pickManager();
    if (!mgr) {
      const msg = getMessages(this.vscode.env.language);
      void this.vscode.window.showWarningMessage(`${msg.appName}: ${msg.noWorkspace}`);
      return null;
    }
    return mgr;
  }

  private async showNoWorkspaceMenu(): Promise<void> {
    const ru = (this.vscode.env.language || '').toLowerCase().startsWith('ru');
    const msg = getMessages(this.vscode.env.language);
    interface NoWsItem extends VsQuickPickItem {
      id: 'openFolder' | 'openPlayer';
    }
    const items: NoWsItem[] = [
      {
        id: 'openFolder',
        label: ru ? '$(folder-opened) Открыть папку проекта…' : '$(folder-opened) Open Project Folder…',
        detail: msg.noWorkspace,
      },
      {
        id: 'openPlayer',
        label: `$(browser) ${msg.menuOpenPlayer}`,
      },
    ];
    const picked = await this.vscode.window.showQuickPick(items, {
      title: msg.appName,
      placeHolder: msg.noWorkspace,
    });
    if (!picked) return;
    if (picked.id === 'openFolder') {
      await this.vscode.commands.executeCommand('workbench.action.files.openFolder');
    } else if (picked.id === 'openPlayer') {
      await this.openStandalonePlayer();
    }
  }

  private async openStandalonePlayer(): Promise<void> {
    try {
      const page = new ReplayPage(this.playerHtmlPath).standalone();
      await this.vscode.env.openExternal(this.vscode.Uri.file(page));
    } catch {
      const msg = getMessages(this.vscode.env.language);
      void this.vscode.window.showWarningMessage(`${msg.appName}: ${msg.openFailed}`);
    }
  }

  private registerCommands(): void {
    const bind = (id: string, handler: () => unknown) => {
      const d = this.vscode.commands.registerCommand(id, handler);
      this.disposables.push(d);
      this.context.subscriptions.push(d);
    };

    bind('codeReplay.startRecording', () => this.requireManager()?.startRecording());
    bind('codeReplay.stopRecording', () => this.requireManager()?.stopRecording());
    bind('codeReplay.openFileReplay', () => this.requireManager()?.open('current'));
    bind('codeReplay.openSessionReplay', () => this.requireManager()?.open('session'));
    bind('codeReplay.openHistory', () => this.requireManager()?.open('history'));
    bind('codeReplay.openPlayer', async () => {
      const mgr = this.pickManager();
      if (mgr) {
        await mgr.open('player');
        return;
      }
      await this.openStandalonePlayer();
    });
    bind('codeReplay.openFolder', () => this.requireManager()?.open('folder'));
    bind('codeReplay.backUp', () => this.requireManager()?.backUpRecordings());
    bind('codeReplay.restore', () => this.requireManager()?.restoreRecordings());
    bind('codeReplay.recordingOptions', () => this.requireManager()?.recordingOptions());
    bind('codeReplay.excludeCurrentFile', () => this.requireManager()?.excludeCurrentFile());
    bind('codeReplay.showMenu', async () => {
      const mgr = this.pickManager();
      if (mgr) {
        await mgr.showMenu();
        return;
      }
      await this.showNoWorkspaceMenu();
    });
    bind('codeReplay.syncStatus', () => this.requireManager()?.showSyncStatus());
  }

  async dispose(): Promise<void> {
    this.idleStatusBarItem.dispose();
    this.treeProvider.dispose();
    while (this.disposables.length > 0) {
      const d = this.disposables.pop();
      try {
        d?.dispose();
      } catch {
        // Ignore teardown errors.
      }
    }
    const all = [...this.managers.values()];
    this.managers.clear();
    await Promise.allSettled(all.map((m) => m.dispose()));
  }
}

export function activateWith(
  context: VsExtensionContext,
  vscodeApi: ExtensionVscodeApi,
  options?: {
    playerHtmlPath?: string;
    syncRoot?: string;
    syncPollIntervalMs?: number;
    heartbeatIntervalMs?: number;
  }
): ExtensionController {
  const controller = new ExtensionController(context, vscodeApi, options);
  context.subscriptions.push({
    dispose: () => {
      void controller.dispose();
    },
  });
  return controller;
}

export function activate(context: VsExtensionContext): void {
  const vscodeApi = require('vscode') as ExtensionVscodeApi;
  activeController = activateWith(context, vscodeApi);
}

export async function deactivate(): Promise<void> {
  const current = activeController;
  activeController = null;
  if (current) {
    await current.dispose();
  }
}
