import fs from 'node:fs';
import path from 'node:path';
import {
  RecorderMetadata,
  Fields,
  SourceInfo,
  projectSource,
  utf8Size,
  editKind,
  KeyTiming,
} from './metadata';
import { RecordingStore } from './store';
import { VsWorkspaceConfiguration } from './consent';

export interface VsDisposable {
  dispose(): unknown;
}

export interface VsUri {
  readonly scheme: string;
  readonly fsPath: string;
  toString(): string;
}

export interface VsPosition {
  readonly line: number;
  readonly character: number;
}

export interface VsRange {
  readonly start: VsPosition;
  readonly end: VsPosition;
}

export interface VsSelection extends VsRange {
  readonly anchor: VsPosition;
  readonly active: VsPosition;
  readonly isEmpty?: boolean;
}

export interface VsTextDocument {
  readonly uri: VsUri;
  readonly fileName: string;
  readonly languageId: string;
  readonly eol: number; // 1 = LF, 2 = CRLF
  readonly lineCount: number;
  readonly version: number;
  readonly isUntitled?: boolean;
  getText(range?: VsRange): string;
  offsetAt(position: VsPosition): number;
  positionAt?(offset: number): VsPosition;
}

export interface VsTextDocumentContentChangeEvent {
  readonly range?: VsRange;
  readonly rangeOffset: number;
  readonly rangeLength: number;
  readonly text: string;
}

export interface VsTextDocumentChangeEvent {
  readonly document: VsTextDocument;
  readonly contentChanges: readonly VsTextDocumentContentChangeEvent[];
  readonly reason?: number; // 1 = Undo, 2 = Redo
}

export interface VsTextEditorOptions {
  readonly tabSize?: number | string;
  readonly insertSpaces?: boolean | string;
  readonly lineHeight?: number;
}

export interface VsTextEditor {
  readonly document: VsTextDocument;
  readonly selection: VsSelection;
  readonly selections: readonly VsSelection[];
  readonly visibleRanges: readonly VsRange[];
  readonly options?: VsTextEditorOptions;
  readonly viewColumn?: number;
}

export interface VsTextEditorSelectionChangeEvent {
  readonly textEditor: VsTextEditor;
  readonly selections: readonly VsSelection[];
  readonly kind?: number;
}

export interface VsTextEditorVisibleRangesChangeEvent {
  readonly textEditor: VsTextEditor;
  readonly visibleRanges: readonly VsRange[];
}

export interface VsWindowState {
  readonly focused: boolean;
}

export interface VsColorTheme {
  readonly kind: number; // 1 = Light, 2 = Dark, 3 = HighContrast, 4 = HighContrastLight
}

export interface SessionVscodeApi {
  readonly env?: {
    readonly appName?: string;
    readonly language?: string;
  };
  readonly workspace: {
    readonly textDocuments?: readonly VsTextDocument[];
    getConfiguration(section?: string): VsWorkspaceConfiguration;
    onDidChangeTextDocument(listener: (e: VsTextDocumentChangeEvent) => unknown): VsDisposable;
    onDidSaveTextDocument(listener: (doc: VsTextDocument) => unknown): VsDisposable;
    onDidOpenTextDocument?(listener: (doc: VsTextDocument) => unknown): VsDisposable;
    onDidCloseTextDocument?(listener: (doc: VsTextDocument) => unknown): VsDisposable;
  };
  readonly window: {
    readonly activeTextEditor: VsTextEditor | undefined;
    readonly visibleTextEditors?: readonly VsTextEditor[];
    readonly state: VsWindowState;
    readonly activeColorTheme?: VsColorTheme;
    onDidChangeActiveTextEditor(listener: (editor: VsTextEditor | undefined) => unknown): VsDisposable;
    onDidChangeTextEditorSelection(
      listener: (e: VsTextEditorSelectionChangeEvent) => unknown
    ): VsDisposable;
    onDidChangeTextEditorVisibleRanges(
      listener: (e: VsTextEditorVisibleRangesChangeEvent) => unknown
    ): VsDisposable;
    onDidChangeWindowState(listener: (state: VsWindowState) => unknown): VsDisposable;
  };
  readonly commands: {
    registerCommand(command: string, callback: (...args: any[]) => unknown): VsDisposable;
    executeCommand<T = unknown>(command: string, ...rest: unknown[]): PromiseLike<T>;
  };
}

export interface RecordingSessionOptions {
  includeKeys: boolean;
  excludedPaths: ReadonlySet<string>;
  syncGroupId?: string | null;
  projectName?: string;
  platform?: NodeJS.Platform | string;
  nanoTime?: () => bigint;
  onVisibilityChanged?: () => void;
}

interface DocState {
  source: SourceInfo;
  rawText: string;
  lfText: string;
  hasCrlf: boolean;
  bytes: number;
  zeros: number;
  accepted: boolean;
  snapshotted: boolean;
  version: number;
}

interface PlannedDelta {
  offset: number;
  oldFragment: string;
  newFragment: string;
  afterText: string;
}

const MAX_CARETS = 64;
const MAX_SELECTED_TEXT = 4096;
const CONTEXT_WINDOW = 128;
const SCROLL_SAMPLE_MS = 35;
const SELECTION_SAMPLE_MS = 16;
const MAX_PRECACHE_BYTES = 16 * 1024 * 1024;
const TYPE_ACTION_SUPPRESS_NS = 80_000_000n; // 80ms

const LANGUAGE_NAMES: Record<string, string> = {
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  css: 'CSS',
  go: 'Go',
  html: 'HTML',
  java: 'Java',
  javascript: 'JavaScript',
  javascriptreact: 'JavaScript',
  json: 'JSON',
  jsonc: 'JSON',
  kotlin: 'Kotlin',
  markdown: 'Markdown',
  plaintext: 'Plain text',
  python: 'Python',
  rust: 'Rust',
  shellscript: 'Shell Script',
  sql: 'SQL',
  typescript: 'TypeScript',
  typescriptreact: 'TypeScript',
  xml: 'XML',
  yaml: 'YAML',
  cmake: 'CMake',
};

const PUNCTUATION_KEY_MAP: Record<string, { keyCode: number; keyName: string }> = {
  ',': { keyCode: 44, keyName: 'Comma' },
  '-': { keyCode: 45, keyName: 'Minus' },
  '.': { keyCode: 46, keyName: 'Period' },
  '/': { keyCode: 47, keyName: 'Slash' },
  ';': { keyCode: 59, keyName: 'Semicolon' },
  '=': { keyCode: 61, keyName: 'Equal' },
  '[': { keyCode: 91, keyName: 'Open Bracket' },
  '\\': { keyCode: 92, keyName: 'Back Slash' },
  ']': { keyCode: 93, keyName: 'Close Bracket' },
  '`': { keyCode: 192, keyName: 'Back Quote' },
  "'": { keyCode: 222, keyName: 'Quote' },
};

export function humanOsName(platform: string = process.platform): string {
  if (platform === 'darwin') return 'Mac OS X';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return platform;
}

export function normalizeLf(text: string): string {
  return text.includes('\r\n') ? text.replace(/\r\n/g, '\n') : text;
}

/**
 * Maps a UTF-16 offset in a raw document string (which may contain CRLF)
 * into the exact UTF-16 offset in its LF-normalized equivalent.
 */
export function rawToLfOffset(raw: string, rawOffset: number): number {
  if (rawOffset <= 0) return 0;
  const limit = Math.min(rawOffset, raw.length);
  let crlfCount = 0;
  let idx = raw.indexOf('\r\n', 0);
  while (idx !== -1 && idx < limit) {
    crlfCount++;
    idx = raw.indexOf('\r\n', idx + 2);
  }
  return limit - crlfCount;
}

function countZeros(text: string): number {
  let count = 0;
  let idx = text.indexOf('\u0000', 0);
  while (idx !== -1) {
    count++;
    idx = text.indexOf('\u0000', idx + 1);
  }
  return count;
}

function countLines(lfText: string): number {
  let lines = 1;
  let idx = lfText.indexOf('\n', 0);
  while (idx !== -1) {
    lines++;
    idx = lfText.indexOf('\n', idx + 1);
  }
  return lines;
}

function lineAndColumn(lfText: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, lfText.length));
  let line = 0;
  let lineStart = 0;
  let idx = lfText.indexOf('\n', 0);
  while (idx !== -1 && idx < clamped) {
    line++;
    lineStart = idx + 1;
    idx = lfText.indexOf('\n', lineStart);
  }
  return { line, column: clamped - lineStart };
}

function minimalDiff(
  before: string,
  after: string
): { offset: number; oldFragment: string; newFragment: string } {
  let prefix = 0;
  const minLen = Math.min(before.length, after.length);
  while (prefix < minLen && before.charCodeAt(prefix) === after.charCodeAt(prefix)) {
    prefix++;
  }
  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  ) {
    suffix++;
  }
  return {
    offset: prefix,
    oldFragment: before.slice(prefix, before.length - suffix),
    newFragment: after.slice(prefix, after.length - suffix),
  };
}

function mapTypedKey(text: string): { keyCode: number; keyName: string; keyChar: string } | null {
  if (!text) return null;
  if (text === '\n' || text === '\r' || text === '\r\n') {
    return { keyCode: 10, keyName: 'Enter', keyChar: '\n' };
  }
  if (text === '\t') {
    return { keyCode: 9, keyName: 'Tab', keyChar: '\t' };
  }
  if (text === ' ') {
    return { keyCode: 32, keyName: 'Space', keyChar: ' ' };
  }
  // Only map single typed characters (skip multi-character pastes / IME blobs).
  if (text.length !== 1) return null;

  const ch = text;
  const code = ch.charCodeAt(0);
  if (code >= 97 && code <= 122) {
    const upper = ch.toUpperCase();
    return { keyCode: upper.charCodeAt(0), keyName: upper, keyChar: ch };
  }
  if (code >= 65 && code <= 90) {
    return { keyCode: code, keyName: ch, keyChar: ch };
  }
  if (code >= 48 && code <= 57) {
    return { keyCode: code, keyName: ch, keyChar: ch };
  }
  const punct = PUNCTUATION_KEY_MAP[ch];
  if (punct) {
    return { keyCode: punct.keyCode, keyName: punct.keyName, keyChar: ch };
  }
  // Shifted ASCII symbols, Cyrillic, or other layouts: VK_UNDEFINED (0) lets
  // player/keyboard.mjs resolve the exact physical key + shift from keyChar.
  return { keyCode: 0, keyName: ch, keyChar: ch };
}

function primaryFontFamily(raw: string | undefined): string {
  if (!raw || !raw.trim()) return 'JetBrains Mono';
  const first = raw.split(',')[0]?.trim().replace(/^['"]|['"]$/g, '');
  return first || 'JetBrains Mono';
}

function singleCodePoint(text: string): boolean {
  if (text.length === 1) return true;
  if (text.length === 2) {
    const hi = text.charCodeAt(0);
    const lo = text.charCodeAt(1);
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
  }
  return false;
}

export class RecordingSession {
  readonly includeKeys: boolean;
  readonly syncGroupId: string | null;

  private readonly excludedPaths: ReadonlySet<string>;
  private readonly projectName: string;
  private readonly platform: string;
  private readonly nanoTime: () => bigint;
  private readonly onVisibilityChanged: () => void;

  private readonly disposables: VsDisposable[] = [];
  private readonly docs = new Map<string, DocState>();
  private readonly keys = new KeyTiming();

  private selected: VsTextEditor | null = null;
  private _skippingCurrentFile = false;
  private disposed = false;

  // Caret / selection state for the active editor
  private previousCaretKey: string | null = null;
  private hadSelection = false;
  private lastSelectionNs = 0n;
  private selectionPending = false;
  private caretPending = false;
  private positionTimer: ReturnType<typeof setTimeout> | null = null;
  private lastCaretOffset: number | null = null;
  private lastSelectionRange: { start: number; end: number } | null = null;

  // Scroll state for the active editor
  private lastScrollNs = 0n;
  private pendingScrollEditor: VsTextEditor | null = null;
  private lastViewportKey: string | null = null;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;

  // Focus state
  private lastFocused: boolean | null = null;

  // Tracks recent `type` command interception so we don't emit duplicate Enter/Tab actions
  private lastTypeCaptureNs = 0n;
  private lastTypeChar: string | null = null;

  constructor(
    private readonly vscode: SessionVscodeApi,
    private readonly root: string,
    readonly store: RecordingStore,
    options: RecordingSessionOptions
  ) {
    this.includeKeys = options.includeKeys;
    this.excludedPaths = new Set([...options.excludedPaths].map((p) => p.toLowerCase()));
    this.syncGroupId = options.syncGroupId || null;
    this.projectName = options.projectName ?? path.basename(root);
    this.platform = options.platform ?? process.platform;
    this.nanoTime = options.nanoTime ?? (() => process.hrtime.bigint());
    this.onVisibilityChanged = options.onVisibilityChanged ?? (() => {});
  }

  get skippingCurrentFile(): boolean {
    return this._skippingCurrentFile;
  }

  private setSkipping(value: boolean): void {
    if (value === this._skippingCurrentFile) return;
    this._skippingCurrentFile = value;
    this.onVisibilityChanged();
  }

  start(): void {
    const editorCfg = this.vscode.workspace.getConfiguration('editor');
    const fontSizeRaw = editorCfg.get<number>('fontSize');
    const fontSize =
      typeof fontSizeRaw === 'number' && Number.isFinite(fontSizeRaw) && fontSizeRaw > 0
        ? fontSizeRaw
        : 14;
    const cfgLineHeight = editorCfg.get<number>('lineHeight');
    let lineSpacing = 1.45;
    if (typeof cfgLineHeight === 'number' && Number.isFinite(cfgLineHeight) && cfgLineHeight > 0) {
      lineSpacing = cfgLineHeight < 8 ? cfgLineHeight : Number((cfgLineHeight / fontSize).toFixed(2));
    }

    const themeKind = this.vscode.window.activeColorTheme?.kind;
    const theme = themeKind === 1 || themeKind === 4 ? 'light' : 'dark';

    const metaFields: Fields = {
      project: this.projectName,
      os: humanOsName(this.platform),
      font: primaryFontFamily(editorCfg.get<string>('fontFamily')),
      fontSize,
      lineSpacing,
      includeKeys: this.includeKeys,
      fileCopies: this.store.fileCopies,
      theme,
    };
    if (this.syncGroupId) {
      metaFields.syncGroupId = this.syncGroupId;
    }
    this.store.emit('sessionMeta', null, metaFields);

    // Pre-cache baseline shadow buffers for already-open eligible documents (without emitting
    // snapshots until actually visited or edited) so background refactors emit exact deltas.
    this.precacheOpenDocuments();

    this.disposables.push(
      this.vscode.workspace.onDidChangeTextDocument((e) => this.handleDocumentChange(e)),
      this.vscode.workspace.onDidSaveTextDocument((doc) => this.handleDocumentSave(doc)),
      this.vscode.window.onDidChangeActiveTextEditor((ed) => this.select(ed ?? null)),
      this.vscode.window.onDidChangeTextEditorSelection((e) => this.handleSelectionChange(e)),
      this.vscode.window.onDidChangeTextEditorVisibleRanges((e) => this.handleVisibleRangesChange(e)),
      this.vscode.window.onDidChangeWindowState((st) => this.handleWindowStateChange(st))
    );

    if (typeof this.vscode.workspace.onDidOpenTextDocument === 'function') {
      this.disposables.push(
        this.vscode.workspace.onDidOpenTextDocument((doc) => this.precacheDocument(doc))
      );
    }
    if (typeof this.vscode.workspace.onDidCloseTextDocument === 'function') {
      this.disposables.push(
        this.vscode.workspace.onDidCloseTextDocument((doc) => {
          this.docs.delete(this.docKey(doc));
        })
      );
    }

    if (this.includeKeys) {
      this.registerTypeInterceptor();
    }

    this.select(this.vscode.window.activeTextEditor ?? null);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimers();
    this.keys.clear();
    while (this.disposables.length > 0) {
      const d = this.disposables.pop();
      try {
        d?.dispose();
      } catch {
        // Ignore teardown errors from host disposables.
      }
    }
    this.docs.clear();
    this.selected = null;
    this._skippingCurrentFile = false;
  }

  flushPosition(): void {
    this.flushSelection();
    this.flushScroll();
  }

  private clearTimers(): void {
    if (this.positionTimer !== null) {
      clearTimeout(this.positionTimer);
      this.positionTimer = null;
    }
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    this.pendingScrollEditor = null;
    this.selectionPending = false;
    this.caretPending = false;
  }

  private docKey(doc: VsTextDocument): string {
    return doc.uri.toString();
  }

  private precacheOpenDocuments(): void {
    const openDocs = this.vscode.workspace.textDocuments ?? [];
    let budget = MAX_PRECACHE_BYTES;
    for (const doc of openDocs) {
      if (budget <= 0) break;
      const bytes = this.precacheDocument(doc);
      budget -= bytes;
    }
  }

  private precacheDocument(doc: VsTextDocument): number {
    if (this.disposed) return 0;
    const key = this.docKey(doc);
    if (this.docs.has(key)) return 0;
    const source = this.sourceOf(doc);
    if (!source) return 0;
    const rawText = doc.getText();
    const hasCrlf = doc.eol === 2 || rawText.includes('\r\n');
    const lfText = hasCrlf ? normalizeLf(rawText) : rawText;
    const bytes = utf8Size(lfText);
    const zeros = countZeros(lfText);
    const accepted = bytes <= RecorderMetadata.LIMIT && zeros === 0;
    this.docs.set(key, {
      source,
      rawText,
      lfText,
      hasCrlf,
      bytes,
      zeros,
      accepted,
      snapshotted: false,
      version: doc.version,
    });
    return bytes;
  }

  private registerTypeInterceptor(): void {
    try {
      const reg = this.vscode.commands.registerCommand('type', (args?: { text?: string }) => {
        try {
          this.handleTypedInput(args?.text);
        } catch {
          // Never block the user's typing if key recording fails.
        }
        return this.vscode.commands.executeCommand('default:type', args);
      });
      this.disposables.push(reg);
    } catch {
      // Another extension (e.g. VSCodeVim) already owns `type`.
      // Recording continues cleanly with document edits and actions.
    }
  }

  private handleTypedInput(text: unknown): void {
    if (this.disposed || !this.includeKeys) return;
    if (!this.vscode.window.state.focused) return;
    const editor = this.vscode.window.activeTextEditor;
    if (!editor) return;
    const source = this.ensure(editor);
    if (!source) return;
    if (typeof text !== 'string' || text.length === 0) return;

    const mapped = mapTypedKey(text);
    if (!mapped) return;

    const nowNs = this.nanoTime();
    // Record key-down for interDownMs, then release immediately so KeyTiming never
    // treats repeated characters (like "ll") as auto-repeat or leaks memory in `pressed`.
    const timing = this.keys.update(mapped.keyCode, 1, true, nowNs, mapped.keyChar);
    this.keys.update(mapped.keyCode, 1, false, nowNs, mapped.keyChar);

    this.lastTypeCaptureNs = nowNs;
    this.lastTypeChar = mapped.keyChar;

    const state = this.docs.get(this.docKey(editor.document));
    const caretLoc = this.caretLocationFields(editor, state);

    this.store.emit('keystroke', source, {
      phase: 'down',
      keyCode: mapped.keyCode,
      keyName: mapped.keyName,
      keyChar: mapped.keyChar,
      keyLocation: 1,
      modifiers: 0,
      modifierNames: [],
      isAutoRepeat: false,
      holdMs: null,
      flightMs: null,
      interDownMs: (timing.interDownMs as number | null | undefined) ?? null,
      ...caretLoc,
    });
  }

  private sourceOf(doc: VsTextDocument): SourceInfo | null {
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

    const fallbackLanguage = LANGUAGE_NAMES[doc.languageId] ?? (doc.languageId || 'Plain text');
    const source = projectSource(this.root, filePath, false, size, fallbackLanguage);
    if (!source) return null;
    if (this.excludedPaths.has(source.relativePath.toLowerCase())) return null;
    return source;
  }

  private editorFor(doc: VsTextDocument): VsTextEditor | null {
    const active = this.vscode.window.activeTextEditor;
    if (active && active.document === doc) return active;
    const visible = this.vscode.window.visibleTextEditors;
    if (visible) {
      for (const ed of visible) {
        if (ed.document === doc) return ed;
      }
    }
    return null;
  }

  private ensure(editor: VsTextEditor | null): SourceInfo | null {
    if (this.disposed || !editor) return null;
    const doc = editor.document;
    const source = this.sourceOf(doc);
    if (!source) {
      if (editor === this.selected) this.setSkipping(true);
      return null;
    }
    const state = this.snapshotIfNeeded(doc, editor, source);
    if (editor === this.selected) this.setSkipping(!state.accepted);
    return state.accepted ? source : null;
  }

  private snapshotIfNeeded(
    doc: VsTextDocument,
    editor: VsTextEditor | null,
    source: SourceInfo
  ): DocState {
    const key = this.docKey(doc);
    const existing = this.docs.get(key);
    if (
      existing &&
      existing.snapshotted &&
      existing.source.relativePath === source.relativePath &&
      existing.version === doc.version
    ) {
      return existing;
    }

    const rawText = doc.getText();
    const hasCrlf = doc.eol === 2 || rawText.includes('\r\n');
    const lfText = hasCrlf ? normalizeLf(rawText) : rawText;
    const bytes = utf8Size(lfText);
    const zeros = countZeros(lfText);
    const accepted = bytes <= RecorderMetadata.LIMIT && zeros === 0;
    const kind = existing && existing.snapshotted ? 'recovery' : 'snapshot';

    const updated: DocState = {
      source,
      rawText,
      lfText,
      hasCrlf,
      bytes,
      zeros,
      accepted,
      snapshotted: true,
      version: doc.version,
    };
    this.docs.set(key, updated);

    if (accepted) {
      this.store.emit(
        'edit',
        source,
        this.editFields(doc, editor, lfText, 0, lfText, lfText, kind, null, false, false, updated)
      );
    }
    return updated;
  }

  select(editor: VsTextEditor | null): void {
    if (this.disposed) return;
    if (editor === this.selected) return;

    this.flushPosition();
    this.keys.clear();
    this.previousCaretKey = null;
    this.lastViewportKey = null;
    this.hadSelection = false;
    this.lastCaretOffset = null;
    this.lastSelectionRange = null;

    this.selected = editor;
    if (!editor) {
      this.setSkipping(false);
      return;
    }

    const source = this.ensure(editor);
    this.setSkipping(source === null);
    if (!source) return;

    this.store.emit('fileSwitch', source);
    this.capturePosition(editor);
  }

  private capturePosition(editor: VsTextEditor): void {
    this.recordFocus(Boolean(this.vscode.window.state.focused), editor);
    this.recordCaret(editor);
    this.pendingScrollEditor = editor;
    this.flushScroll();
  }

  private handleWindowStateChange(state: VsWindowState): void {
    if (this.disposed) return;
    const focused = Boolean(state.focused);
    if (!focused) {
      this.keys.clear();
      this.flushPosition();
    }
    this.recordFocus(focused, this.selected);
  }

  private recordFocus(focused: boolean, editor: VsTextEditor | null): void {
    if (focused === this.lastFocused) return;
    const source = this.ensure(editor);
    if (!source) return;
    this.lastFocused = focused;
    this.store.emit('focusStatus', source, { focused });
  }

  private handleDocumentSave(doc: VsTextDocument): void {
    if (this.disposed) return;
    const source = this.sourceOf(doc);
    if (!source) return;
    const editor = this.editorFor(doc);
    const state = this.snapshotIfNeeded(doc, editor, source);
    if (!state.accepted) return;

    const offset = editor ? this.lfOffsetForPosition(state, doc, editor.selection.active) : 0;
    this.store.emit('action', source, { actionId: 'SaveAll', offset });
  }

  private handleDocumentChange(event: VsTextDocumentChangeEvent): void {
    if (this.disposed) return;
    if (!event.contentChanges || event.contentChanges.length === 0) return;

    const doc = event.document;
    const key = this.docKey(doc);
    const source = this.sourceOf(doc);
    if (!source) {
      this.docs.delete(key);
      if (this.selected?.document === doc) this.setSkipping(true);
      return;
    }

    const editor = this.editorFor(doc);
    if (editor && editor === this.selected) {
      this.flushSelection();
    }

    const prevCaret = editor && editor === this.selected ? this.lastCaretOffset : null;
    const prevSel = editor && editor === this.selected ? this.lastSelectionRange : null;

    const actualRaw = doc.getText();
    const actualHasCrlf = doc.eol === 2 || actualRaw.includes('\r\n');
    const actualLf = actualHasCrlf ? normalizeLf(actualRaw) : actualRaw;
    const actualBytes = utf8Size(actualLf);
    const actualZeros = countZeros(actualLf);
    const actualAccepted = actualBytes <= RecorderMetadata.LIMIT && actualZeros === 0;

    const state = this.docs.get(key);
    const isUndo = event.reason === 1;
    const isRedo = event.reason === 2;
    const commandName = isUndo ? 'Undo' : isRedo ? 'Redo' : null;

    // No baseline yet (e.g. file opened and edited before we saw it): emit initial snapshot.
    if (!state || state.source.relativePath !== source.relativePath) {
      const next: DocState = {
        source,
        rawText: actualRaw,
        lfText: actualLf,
        hasCrlf: actualHasCrlf,
        bytes: actualBytes,
        zeros: actualZeros,
        accepted: actualAccepted,
        snapshotted: true,
        version: doc.version,
      };
      this.docs.set(key, next);
      if (editor === this.selected) this.setSkipping(!actualAccepted);
      if (actualAccepted) {
        this.store.emit(
          'edit',
          source,
          this.editFields(doc, editor, actualLf, 0, actualLf, actualLf, 'snapshot', null, false, false, next)
        );
      }
      return;
    }

    // Track rejected buffers cleanly: never emit rejected text, recover on transition back to valid.
    if (!actualAccepted) {
      this.docs.set(key, {
        source,
        rawText: actualRaw,
        lfText: actualLf,
        hasCrlf: actualHasCrlf,
        bytes: actualBytes,
        zeros: actualZeros,
        accepted: false,
        snapshotted: state.snapshotted,
        version: doc.version,
      });
      if (editor === this.selected) this.setSkipping(true);
      return;
    }

    if (!state.accepted) {
      // Recovering from an invalid (NUL or >5MiB) buffer!
      const recovered: DocState = {
        source,
        rawText: actualRaw,
        lfText: actualLf,
        hasCrlf: actualHasCrlf,
        bytes: actualBytes,
        zeros: actualZeros,
        accepted: true,
        snapshotted: true,
        version: doc.version,
      };
      this.docs.set(key, recovered);
      if (editor === this.selected) this.setSkipping(false);
      const kind = state.snapshotted ? 'recovery' : 'snapshot';
      this.store.emit(
        'edit',
        source,
        this.editFields(
          doc,
          editor,
          actualLf,
          0,
          actualLf,
          actualLf,
          kind,
          commandName,
          isUndo,
          isRedo,
          recovered
        )
      );
      return;
    }

    // Apply contentChanges sequentially against shadow buffer to extract exact LF deltas.
    let curRaw = state.rawText;
    let curLf = state.lfText;
    let curHasCrlf = state.hasCrlf;
    let curBytes = state.bytes;
    let curZeros = state.zeros;
    let valid = true;
    const planned: PlannedDelta[] = [];

    for (const change of event.contentChanges) {
      const start = change.rangeOffset;
      const end = start + change.rangeLength;
      if (start < 0 || change.rangeLength < 0 || end > curRaw.length) {
        valid = false;
        break;
      }

      const changeHasCr = change.text.includes('\r');
      const useCrlf = curHasCrlf || changeHasCr || actualHasCrlf;

      if (!useCrlf) {
        const oldFrag = curLf.slice(start, end);
        const newFrag = change.text;
        const nextLf = curLf.slice(0, start) + newFrag + curLf.slice(end);
        curBytes += utf8Size(newFrag) - utf8Size(oldFrag);
        curZeros += countZeros(newFrag) - countZeros(oldFrag);
        if (curBytes > RecorderMetadata.LIMIT || curZeros > 0) {
          valid = false;
          break;
        }
        curRaw = nextLf;
        curLf = nextLf;
        planned.push({ offset: start, oldFragment: oldFrag, newFragment: newFrag, afterText: nextLf });
      } else {
        const nextRaw = curRaw.slice(0, start) + change.text + curRaw.slice(end);
        const nextLf = normalizeLf(nextRaw);
        const lfStart = rawToLfOffset(curRaw, start);
        const lfEnd = rawToLfOffset(curRaw, end);
        let offset = lfStart;
        let oldFrag = curLf.slice(lfStart, lfEnd);
        let newFrag = normalizeLf(change.text);

        // Guard against edits that split or fuse a `\r\n` boundary.
        if (curLf.slice(0, lfStart) + newFrag + curLf.slice(lfEnd) !== nextLf) {
          const diff = minimalDiff(curLf, nextLf);
          offset = diff.offset;
          oldFrag = diff.oldFragment;
          newFrag = diff.newFragment;
        }

        curBytes += utf8Size(newFrag) - utf8Size(oldFrag);
        curZeros += countZeros(newFrag) - countZeros(oldFrag);
        if (curBytes > RecorderMetadata.LIMIT || curZeros > 0) {
          valid = false;
          break;
        }
        curRaw = nextRaw;
        curLf = nextLf;
        curHasCrlf = nextRaw.includes('\r\n') || doc.eol === 2;
        planned.push({ offset, oldFragment: oldFrag, newFragment: newFrag, afterText: nextLf });
      }
    }

    const diverged = !valid || curLf.length !== actualLf.length || curLf !== actualLf;
    const nextState: DocState = {
      source,
      rawText: actualRaw,
      lfText: actualLf,
      hasCrlf: actualHasCrlf,
      bytes: actualBytes,
      zeros: actualZeros,
      accepted: true,
      snapshotted: true,
      version: doc.version,
    };
    this.docs.set(key, nextState);
    if (editor === this.selected) this.setSkipping(false);

    if (diverged) {
      const kind = state.snapshotted ? 'recovery' : 'snapshot';
      this.store.emit(
        'edit',
        source,
        this.editFields(
          doc,
          editor,
          actualLf,
          0,
          actualLf,
          actualLf,
          kind,
          commandName,
          isUndo,
          isRedo,
          nextState
        )
      );
      return;
    }

    // If this document was only pre-cached (never snapshotted yet), emit its pre-edit snapshot first!
    if (!state.snapshotted) {
      this.store.emit(
        'edit',
        source,
        this.editFields(
          doc,
          editor,
          state.lfText,
          0,
          state.lfText,
          state.lfText,
          'snapshot',
          null,
          false,
          false,
          state
        )
      );
    }

    // Emit undo/redo action or inferred edit action before the edit event(s).
    if (isUndo || isRedo) {
      const actionOffset = planned[0]?.offset ?? 0;
      this.store.emit('action', source, {
        actionId: isUndo ? '$Undo' : '$Redo',
        offset: actionOffset,
      });
    } else if (planned.length === 1) {
      const inferred = this.inferEditAction(planned[0], editor, prevCaret, prevSel);
      if (inferred) {
        this.store.emit('action', source, {
          actionId: inferred,
          offset: planned[0].offset,
        });
      }
    }

    for (const delta of planned) {
      const kind = editKind(commandName, isUndo, isRedo, delta.oldFragment, delta.newFragment);
      this.store.emit(
        'edit',
        source,
        this.editFields(
          doc,
          editor,
          delta.afterText,
          delta.offset,
          delta.oldFragment,
          delta.newFragment,
          kind,
          commandName,
          isUndo,
          isRedo,
          nextState
        )
      );
    }
  }

  private inferEditAction(
    delta: PlannedDelta,
    editor: VsTextEditor | null,
    prevCaret: number | null,
    prevSel: { start: number; end: number } | null
  ): string | null {
    const { offset, oldFragment, newFragment } = delta;
    const nowNs = this.nanoTime();
    const recentType =
      this.includeKeys && nowNs - this.lastTypeCaptureNs <= TYPE_ACTION_SUPPRESS_NS
        ? this.lastTypeChar
        : null;

    // Deletion (backspace / delete) — VS Code doesn't send deletions through `type`.
    if (newFragment.length === 0 && oldFragment.length > 0) {
      const matchesPrevSel =
        prevSel !== null &&
        prevSel.end > prevSel.start &&
        prevSel.start === offset &&
        prevSel.end === offset + oldFragment.length;
      if (singleCodePoint(oldFragment) || oldFragment === '\n' || matchesPrevSel) {
        if (prevCaret !== null && !matchesPrevSel) {
          if (offset + oldFragment.length === prevCaret) return 'EditorBackSpace';
          if (offset === prevCaret) return 'EditorDelete';
        }
        return 'EditorBackSpace';
      }
      return null;
    }

    // Enter
    if (
      oldFragment.length === 0 &&
      newFragment.startsWith('\n') &&
      /^\n[ \t]*$/.test(newFragment)
    ) {
      if (recentType === '\n') return null;
      return 'EditorEnter';
    }

    // Tab (hard tab or soft-tab spaces matching editor tabSize)
    if (oldFragment.length === 0) {
      const tabSize = this.resolveTabSize(editor);
      const isHardTab = newFragment === '\t';
      const isSoftTab =
        newFragment.length > 0 &&
        newFragment.length === tabSize &&
        /^ +$/.test(newFragment) &&
        editor?.options?.insertSpaces !== false;
      if (isHardTab || isSoftTab) {
        if (recentType === '\t') return null;
        return 'EditorTab';
      }
    }

    return null;
  }

  private resolveTabSize(editor: VsTextEditor | null): number {
    const opt = editor?.options?.tabSize;
    if (typeof opt === 'number' && Number.isFinite(opt) && opt > 0) return opt;
    const cfg = this.vscode.workspace.getConfiguration('editor').get<number>('tabSize');
    if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg > 0) return cfg;
    return 4;
  }

  private editFields(
    doc: VsTextDocument,
    editor: VsTextEditor | null,
    lfText: string,
    offset: number,
    oldFragment: string,
    newFragment: string,
    kind: string,
    commandName: string | null,
    isUndo: boolean,
    isRedo: boolean,
    state: DocState
  ): Fields {
    const snapshot = kind === 'snapshot' || kind === 'recovery';
    const end = Math.min(lfText.length, offset + newFragment.length);
    const pos = lineAndColumn(lfText, offset);

    const fields: Fields = {
      offset,
      oldFragment,
      newFragment,
      oldLength: oldFragment.length,
      newLength: newFragment.length,
      isSnapshot: snapshot,
      line: pos.line,
      column: pos.column,
      docLength: lfText.length,
      lineCount: countLines(lfText),
      commandName,
      isUndo,
      isRedo,
      editKind: kind,
      contextBefore: lfText.slice(Math.max(0, offset - CONTEXT_WINDOW), offset),
      contextAfter: lfText.slice(end, Math.min(lfText.length, end + CONTEXT_WINDOW)),
    };

    if (editor) {
      if (snapshot) {
        fields.tabSize = this.resolveTabSize(editor);
      }
      Object.assign(fields, this.caretLocationFields(editor, state, lfText));
      Object.assign(fields, this.viewportFields(editor, lfText));
    }

    return fields;
  }

  private lfOffsetForPosition(
    state: DocState | undefined,
    doc: VsTextDocument,
    position: VsPosition
  ): number {
    const rawOffset = doc.offsetAt(position);
    if (!state) return Math.max(0, rawOffset);
    if (!state.hasCrlf) {
      return Math.max(0, Math.min(rawOffset, state.lfText.length));
    }
    const mapped = rawToLfOffset(state.rawText, rawOffset);
    return Math.max(0, Math.min(mapped, state.lfText.length));
  }

  private caretLocationFields(
    editor: VsTextEditor,
    state?: DocState,
    overrideLfText?: string
  ): Fields {
    const doc = editor.document;
    const text = overrideLfText ?? state?.lfText;
    const active = editor.selection?.active ?? { line: 0, character: 0 };
    let offset = this.lfOffsetForPosition(state, doc, active);
    if (text !== undefined) {
      offset = Math.max(0, Math.min(offset, text.length));
      const lc = lineAndColumn(text, offset);
      return {
        caretOffset: offset,
        caretLine: lc.line,
        caretColumn: lc.column,
      };
    }
    return {
      caretOffset: offset,
      caretLine: active.line,
      caretColumn: active.character,
    };
  }

  private handleSelectionChange(event: VsTextEditorSelectionChangeEvent): void {
    if (this.disposed) return;
    const editor = event.textEditor;
    if (!editor || editor !== this.selected) return;

    this.selectionPending = true;
    this.caretPending = true;

    const selections = event.selections ?? editor.selections;
    if (selections.length > 1) {
      this.schedulePositionTimer();
      return;
    }

    const primary = selections[0] ?? editor.selection;
    const hasSelection =
      primary !== undefined &&
      (primary.start.line !== primary.end.line || primary.start.character !== primary.end.character);

    const elapsedNs = this.nanoTime() - this.lastSelectionNs;
    if (!hasSelection || !this.hadSelection || elapsedNs >= BigInt(SELECTION_SAMPLE_MS) * 1_000_000n) {
      this.flushSelection();
    } else {
      this.schedulePositionTimer();
    }
  }

  private schedulePositionTimer(): void {
    if (this.positionTimer !== null) return;
    this.positionTimer = setTimeout(() => {
      this.positionTimer = null;
      this.flushSelection();
    }, SELECTION_SAMPLE_MS);
    this.positionTimer.unref?.();
  }

  flushSelection(): void {
    if (this.positionTimer !== null) {
      clearTimeout(this.positionTimer);
      this.positionTimer = null;
    }
    const editor = this.selected;
    if (!editor) {
      this.selectionPending = false;
      this.caretPending = false;
      return;
    }
    if (this.selectionPending) {
      this.selectionPending = false;
      this.lastSelectionNs = this.nanoTime();
      this.recordSelection(editor);
    }
    if (this.caretPending) {
      this.caretPending = false;
      this.recordCaret(editor);
    }
  }

  private recordSelection(editor: VsTextEditor): void {
    const source = this.ensure(editor);
    if (!source) return;
    const doc = editor.document;
    const state = this.docs.get(this.docKey(doc));
    if (!state) return;

    const sel = editor.selection;
    const a = this.lfOffsetForPosition(state, doc, sel.start);
    const b = this.lfOffsetForPosition(state, doc, sel.end);
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    const hasSelection = end > start;

    this.lastSelectionRange = hasSelection ? { start, end } : null;

    if (!hasSelection && !this.hadSelection) {
      return;
    }
    this.hadSelection = hasSelection;

    const startPos = lineAndColumn(state.lfText, start);
    const endPos = lineAndColumn(state.lfText, end);

    this.store.emit('selection', source, {
      startOffset: start,
      endOffset: end,
      startLine: startPos.line,
      startColumn: startPos.column,
      endLine: endPos.line,
      endColumn: endPos.column,
      selectedLength: end - start,
      selectedText: state.lfText.slice(start, Math.min(start + MAX_SELECTED_TEXT, end)),
    });
  }

  private recordCaret(editor: VsTextEditor): void {
    this.caretPending = false;
    const source = this.ensure(editor);
    if (!source) return;
    const doc = editor.document;
    const state = this.docs.get(this.docKey(doc));
    if (!state) return;

    const rawSelections =
      editor.selections && editor.selections.length > 0 ? editor.selections : [editor.selection];
    const caretCount = rawSelections.length;

    const carets: Fields[] = [];
    const limit = Math.min(caretCount, MAX_CARETS);
    for (let i = 0; i < limit; i++) {
      const s = rawSelections[i];
      const activeOffset = this.lfOffsetForPosition(state, doc, s.active);
      const anchorOffset = this.lfOffsetForPosition(state, doc, s.anchor);
      const lc = lineAndColumn(state.lfText, activeOffset);
      carets.push({
        offset: activeOffset,
        line: lc.line,
        column: lc.column,
        visualLine: lc.line,
        visualColumn: lc.column,
        selectionStart: Math.min(activeOffset, anchorOffset),
        selectionEnd: Math.max(activeOffset, anchorOffset),
      });
    }

    const primary = carets[0];
    this.lastCaretOffset = primary.offset as number;

    const payload: Fields = {
      ...primary,
      caretCount,
      carets,
    };
    const key = JSON.stringify(payload);
    if (key === this.previousCaretKey) return;
    this.previousCaretKey = key;

    this.store.emit('caret', source, payload);
  }

  private handleVisibleRangesChange(event: VsTextEditorVisibleRangesChangeEvent): void {
    if (this.disposed) return;
    const editor = event.textEditor;
    if (!editor || editor !== this.selected) return;

    this.pendingScrollEditor = editor;
    const nowNs = this.nanoTime();
    const elapsedMs = Number(nowNs - this.lastScrollNs) / 1_000_000;
    if (this.lastScrollNs === 0n || elapsedMs >= SCROLL_SAMPLE_MS) {
      this.flushScroll();
    } else if (this.scrollTimer === null) {
      const delay = Math.max(1, Math.min(SCROLL_SAMPLE_MS, Math.ceil(SCROLL_SAMPLE_MS - elapsedMs)));
      this.scrollTimer = setTimeout(() => {
        this.scrollTimer = null;
        this.flushScroll();
      }, delay);
      this.scrollTimer.unref?.();
    }
  }

  private flushScroll(): void {
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    const editor = this.pendingScrollEditor;
    if (!editor) return;
    this.pendingScrollEditor = null;

    const source = this.ensure(editor);
    if (!source) return;
    const state = this.docs.get(this.docKey(editor.document));

    this.lastScrollNs = this.nanoTime();
    const fields = this.viewportFields(editor, state?.lfText);
    const key = JSON.stringify(fields);
    if (key === this.lastViewportKey) return;
    this.lastViewportKey = key;

    this.store.emit('scroll', source, fields);
  }

  viewportFields(editor: VsTextEditor, lfText?: string): Fields {
    const editorCfg = this.vscode.workspace.getConfiguration('editor');
    const fontSizeRaw = editorCfg.get<number>('fontSize');
    const fontSize =
      typeof fontSizeRaw === 'number' && Number.isFinite(fontSizeRaw) && fontSizeRaw > 0
        ? fontSizeRaw
        : 14;

    const optLineHeight = editor.options?.lineHeight;
    const cfgLineHeight = editorCfg.get<number>('lineHeight');
    let lineHeight: number;
    if (typeof optLineHeight === 'number' && Number.isFinite(optLineHeight) && optLineHeight > 0) {
      lineHeight = Math.round(optLineHeight);
    } else if (
      typeof cfgLineHeight === 'number' &&
      Number.isFinite(cfgLineHeight) &&
      cfgLineHeight > 0
    ) {
      lineHeight = cfgLineHeight < 8 ? Math.round(fontSize * cfgLineHeight) : Math.round(cfgLineHeight);
    } else {
      lineHeight = Math.round(fontSize * 1.45);
    }
    lineHeight = Math.max(1, lineHeight);

    const charWidth = Math.max(1, Math.round(fontSize * 0.6));
    const totalLines = Math.max(1, lfText !== undefined ? countLines(lfText) : editor.document.lineCount);

    const ranges = editor.visibleRanges;
    let firstVisibleLine = 0;
    let lastVisibleLine = Math.min(totalLines - 1, 39);
    if (ranges && ranges.length > 0) {
      firstVisibleLine = Math.max(0, Math.min(ranges[0].start.line, totalLines - 1));
      lastVisibleLine = Math.max(
        firstVisibleLine,
        Math.min(ranges[ranges.length - 1].end.line, totalLines - 1)
      );
    }

    const scrollYLines = firstVisibleLine;
    const scrollY = firstVisibleLine * lineHeight;
    const viewportHeight = (lastVisibleLine - firstVisibleLine + 1) * lineHeight;
    const viewportWidth = 100 * charWidth;

    return {
      scrollX: 0,
      scrollY,
      viewportWidth,
      viewportHeight,
      lineHeight,
      charWidth,
      scrollYLines,
      scrollXChars: 0,
      firstVisibleLine,
      lastVisibleLine,
      totalLines,
    };
  }
}
