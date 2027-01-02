import fs from 'node:fs';
import path from 'node:path';
import { EditorRecordingManager, ManagerVscodeApi } from './manager';
import { ReplayPage } from './replayPage';
import { VsMemento } from './consent';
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

export interface ExtensionVscodeApi extends ManagerVscodeApi {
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

export class ExtensionController {
  private readonly managers = new Map<string, EditorRecordingManager>();
  private readonly disposables: VsDisposable[] = [];
  private readonly playerHtmlPath: string;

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

    const createForFolder = (folder: VsWorkspaceFolder) => {
      if (folder.uri.scheme !== 'file') return;
      const root = path.resolve(folder.uri.fsPath);
      if (this.managers.has(root)) return;
      const mgr = new EditorRecordingManager(vscode, context.globalState, root, {
        playerHtmlPath: this.playerHtmlPath,
        syncRoot: options?.syncRoot,
        syncPollIntervalMs: options?.syncPollIntervalMs,
        heartbeatIntervalMs: options?.heartbeatIntervalMs,
      });
      this.managers.set(root, mgr);
    };

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      createForFolder(folder);
    }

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
          }
        })
      );
    }

    this.registerCommands();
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
      try {
        const page = new ReplayPage(this.playerHtmlPath).standalone();
        await this.vscode.env.openExternal(this.vscode.Uri.file(page));
      } catch {
        const msg = getMessages(this.vscode.env.language);
        void this.vscode.window.showWarningMessage(`${msg.appName}: ${msg.openFailed}`);
      }
    });
    bind('codeReplay.openFolder', () => this.requireManager()?.open('folder'));
    bind('codeReplay.backUp', () => this.requireManager()?.backUpRecordings());
    bind('codeReplay.restore', () => this.requireManager()?.restoreRecordings());
    bind('codeReplay.recordingOptions', () => this.requireManager()?.recordingOptions());
    bind('codeReplay.excludeCurrentFile', () => this.requireManager()?.excludeCurrentFile());
    bind('codeReplay.showMenu', () => this.requireManager()?.showMenu());
    bind('codeReplay.syncStatus', () => this.requireManager()?.showSyncStatus());
  }

  async dispose(): Promise<void> {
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
