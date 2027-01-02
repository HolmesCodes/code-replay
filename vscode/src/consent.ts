import { CaptureMode } from './metadata';
import { projectSyncKey } from './sync';
import { getMessages } from './i18n';

export interface VsMemento {
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void> | void;
}

export interface VsQuickPickItem {
  label: string;
  description?: string;
  detail?: string;
  picked?: boolean;
  kind?: number;
  id?: string;
}

export interface VsQuickPickOptions {
  title?: string;
  placeHolder?: string;
  canPickMany?: boolean;
  ignoreFocusOut?: boolean;
}

export interface VsConfigInspect<T> {
  key: string;
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

export interface VsWorkspaceConfiguration {
  get<T>(section: string): T | undefined;
  get<T>(section: string, defaultValue: T): T;
  inspect?<T>(section: string): VsConfigInspect<T> | undefined;
}

export interface ConsentVscodeApi {
  readonly env?: { readonly language?: string };
  readonly window: {
    showQuickPick<T extends VsQuickPickItem>(
      items: readonly T[],
      options?: VsQuickPickOptions & { canPickMany?: false }
    ): PromiseLike<T | undefined>;
    showQuickPick<T extends VsQuickPickItem>(
      items: readonly T[],
      options: VsQuickPickOptions & { canPickMany: true }
    ): PromiseLike<T[] | undefined>;
  };
  readonly workspace?: {
    getConfiguration?(section?: string): VsWorkspaceConfiguration;
  };
}

export interface RecordingOptions {
  mode: CaptureMode;
  remember: boolean;
  fileCopies: boolean;
  excluded: Set<string>;
  syncSessions: boolean;
}

const VALID_MODES = new Set<string>(['edits', 'with_keys']);

function normalizeExcluded(paths: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const raw of paths) {
    const clean = raw.replace(/\\/g, '/').trim().toLowerCase();
    if (clean) out.add(clean);
  }
  return [...out].sort();
}

/**
 * Local-only per-project consent and privacy options stored strictly in
 * VS Code's ExtensionContext.globalState (keyed by projectSyncKey).
 * A workspace repository or .vscode/settings.json can never opt a user in.
 */
export class RecordingConsent {
  private readonly projectKey: string;
  private readonly modeKey: string;
  private readonly compactKey: string;
  private readonly exclusionsKey: string;
  private readonly syncKey: string;

  /** Injectable prompt hook for automated tests (mirrors CLion's RecordingConsent.prompt). */
  prompt?: (options: RecordingOptions, start: boolean) => Promise<RecordingOptions | null>;

  constructor(
    private readonly globalState: VsMemento,
    projectRoot: string,
    private readonly vscode: ConsentVscodeApi
  ) {
    this.projectKey = projectSyncKey(projectRoot);
    this.modeKey = `dev.codereplay.recorder.consent.v1.${this.projectKey}`;
    this.compactKey = `dev.codereplay.recorder.compact.v1.${this.projectKey}`;
    this.exclusionsKey = `dev.codereplay.recorder.exclusions.v1.${this.projectKey}`;
    this.syncKey = `dev.codereplay.recorder.syncSessions.v1.${this.projectKey}`;
  }

  /** Reads only user-level global configuration; ignores workspace/folder overrides. */
  private userSetting<T>(section: string): T | undefined {
    const cfg = this.vscode.workspace?.getConfiguration?.('codeReplay');
    if (!cfg || typeof cfg.inspect !== 'function') return undefined;
    const inspected = cfg.inspect<T>(section);
    return inspected?.globalValue;
  }

  current(): CaptureMode | null {
    const saved = this.globalState.get<string>(this.modeKey);
    return saved && VALID_MODES.has(saved) ? (saved as CaptureMode) : null;
  }

  async setMode(mode: CaptureMode | null): Promise<void> {
    await this.globalState.update(this.modeKey, mode ?? undefined);
  }

  async forget(): Promise<void> {
    await this.globalState.update(this.modeKey, undefined);
  }

  fileCopies(): boolean {
    const compact = this.globalState.get<boolean>(this.compactKey);
    if (typeof compact === 'boolean') return !compact;
    const globalDefault = this.userSetting<boolean>('fileCopies');
    return typeof globalDefault === 'boolean' ? globalDefault : true;
  }

  async setFileCopies(value: boolean): Promise<void> {
    await this.globalState.update(this.compactKey, !value);
  }

  syncSessions(): boolean {
    const saved = this.globalState.get<boolean>(this.syncKey);
    if (typeof saved === 'boolean') return saved;
    const globalDefault = this.userSetting<boolean>('syncSessions');
    return typeof globalDefault === 'boolean' ? globalDefault : true;
  }

  async setSyncSessions(value: boolean): Promise<void> {
    await this.globalState.update(this.syncKey, Boolean(value));
  }

  excludedPaths(): Set<string> {
    const saved = this.globalState.get<unknown>(this.exclusionsKey);
    if (!Array.isArray(saved)) return new Set();
    return new Set(normalizeExcluded(saved.filter((item): item is string => typeof item === 'string')));
  }

  async setExcludedPaths(paths: Iterable<string>): Promise<Set<string>> {
    const normalized = normalizeExcluded(paths);
    await this.globalState.update(this.exclusionsKey, normalized);
    return new Set(normalized);
  }

  async exclude(relativePath: string, value: boolean): Promise<Set<string>> {
    const paths = this.excludedPaths();
    const key = relativePath.replace(/\\/g, '/').trim().toLowerCase();
    if (key) {
      if (value) paths.add(key);
      else paths.delete(key);
    }
    return this.setExcludedPaths(paths);
  }

  async mergeExcludedPaths(remotePaths: Iterable<string>): Promise<Set<string>> {
    const merged = this.excludedPaths();
    for (const p of remotePaths) {
      const key = p.replace(/\\/g, '/').trim().toLowerCase();
      if (key) merged.add(key);
    }
    return this.setExcludedPaths(merged);
  }

  async choose(start: boolean): Promise<CaptureMode | null> {
    const saved = this.current();
    const userDefaultMode = this.userSetting<string>('defaultMode');
    const initialMode: CaptureMode =
      saved ?? (userDefaultMode === 'with_keys' ? 'with_keys' : 'edits');

    const options: RecordingOptions = {
      mode: initialMode,
      remember: saved !== null,
      fileCopies: this.fileCopies(),
      excluded: this.excludedPaths(),
      syncSessions: this.syncSessions(),
    };

    const result = this.prompt
      ? await this.prompt(options, start)
      : await this.showQuickPickFlow(options, start);

    if (!result) return null;

    if (result.remember) {
      await this.setMode(result.mode);
    } else {
      await this.forget();
    }
    await this.setFileCopies(result.fileCopies);
    await this.setSyncSessions(result.syncSessions);
    await this.setExcludedPaths(result.excluded);
    return result.mode;
  }

  private async showQuickPickFlow(
    initial: RecordingOptions,
    start: boolean
  ): Promise<RecordingOptions | null> {
    const msg = getMessages(this.vscode.env?.language);
    const draft: RecordingOptions = {
      mode: initial.mode,
      remember: initial.remember,
      fileCopies: initial.fileCopies,
      excluded: new Set(initial.excluded),
      syncSessions: initial.syncSessions,
    };

    while (true) {
      const modeSummary = draft.mode === 'with_keys' ? msg.modeKeysShort : msg.modeEditsShort;
      const items: VsQuickPickItem[] = [
        {
          id: 'confirm',
          label: start
            ? `$(play) ${msg.startRecordingAction}`
            : `$(check) ${msg.saveOptionsAction}`,
          description: modeSummary,
          detail: msg.privacyNotice,
        },
        {
          id: 'mode:edits',
          label: `$(edit) ${msg.modeEditsLabel}`,
          description: draft.mode === 'edits' ? `$(check) ${msg.selected}` : undefined,
          detail: msg.modeEditsDetail,
        },
        {
          id: 'mode:with_keys',
          label: `$(keyboard) ${msg.modeKeysLabel}`,
          description: draft.mode === 'with_keys' ? `$(check) ${msg.selected}` : undefined,
          detail: msg.modeKeysDetail,
        },
        {
          id: 'toggle:remember',
          label: `$(pin) ${msg.rememberChoiceLabel}`,
          description: draft.remember ? msg.enabled : msg.disabled,
          detail: draft.remember ? msg.rememberChoiceOn : msg.rememberChoiceOff,
        },
        {
          id: 'toggle:compact',
          label: `$(database) ${msg.fileCopiesLabel}`,
          description: draft.fileCopies ? msg.disabled : msg.enabled,
          detail: draft.fileCopies ? msg.fileCopiesFull : msg.fileCopiesCompact,
        },
        {
          id: 'toggle:sync',
          label: `$(sync) ${msg.syncSessionsLabel}`,
          description: draft.syncSessions ? msg.enabled : msg.disabled,
          detail: draft.syncSessions ? msg.syncSessionsOn : msg.syncSessionsOff,
        },
      ];

      if (draft.excluded.size > 0) {
        items.push({
          id: 'manage:excluded',
          label: `$(exclude) ${msg.manageExcludedLabel(draft.excluded.size)}`,
          detail: msg.manageExcludedDetail,
        });
      }

      const picked = await this.vscode.window.showQuickPick(items, {
        title: start ? msg.recordProjectTitle : msg.recordingOptionsTitle,
        placeHolder: msg.privacyNotice,
        ignoreFocusOut: true,
      });

      if (!picked) return null;

      switch (picked.id) {
        case 'confirm':
          return draft;
        case 'mode:edits':
          draft.mode = 'edits';
          break;
        case 'mode:with_keys':
          draft.mode = 'with_keys';
          break;
        case 'toggle:remember':
          draft.remember = !draft.remember;
          break;
        case 'toggle:compact':
          draft.fileCopies = !draft.fileCopies;
          break;
        case 'toggle:sync':
          draft.syncSessions = !draft.syncSessions;
          break;
        case 'manage:excluded': {
          const sorted = [...draft.excluded].sort();
          const fileItems: VsQuickPickItem[] = sorted.map((filePath) => ({
            id: filePath,
            label: filePath,
            picked: true,
          }));
          const kept = await this.vscode.window.showQuickPick(fileItems, {
            title: msg.excludedFilesTitle,
            placeHolder: msg.excludedFilesPlaceholder,
            canPickMany: true,
            ignoreFocusOut: true,
          });
          if (kept) {
            draft.excluded = new Set(kept.map((item) => item.label));
          }
          break;
        }
        default:
          return null;
      }
    }
  }
}
