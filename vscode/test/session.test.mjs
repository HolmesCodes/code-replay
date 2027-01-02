import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { SessionClock } from '../out/metadata.js';
import { RecordingPaths, RecordingStore } from '../out/store.js';
import { RecordingSession, humanOsName, normalizeLf, rawToLfOffset } from '../out/session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

function makeTempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'code-replay-session-test-'));
}

function readGzipEvents(filePath) {
  const buf = fs.readFileSync(filePath);
  // Node zlib.gunzipSync supports concatenated gzip members!
  const text = zlib.gunzipSync(buf).toString('utf8');
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function createEmitter() {
  const listeners = new Set();
  return {
    event(listener) {
      listeners.add(listener);
      return {
        dispose() {
          listeners.delete(listener);
        },
      };
    },
    fire(payload) {
      for (const fn of [...listeners]) {
        fn(payload);
      }
    },
    size() {
      return listeners.size;
    },
  };
}

function makeUri(filePath, scheme = 'file') {
  return {
    scheme,
    fsPath: filePath,
    toString() {
      return `${scheme}://${filePath}`;
    },
  };
}

function computeLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function createMockDocument(filePath, initialText, options = {}) {
  let text = initialText;
  let version = 1;
  const eol = options.eol ?? (initialText.includes('\r\n') ? 2 : 1);
  const scheme = options.scheme ?? 'file';
  const languageId = options.languageId ?? 'plaintext';
  const isUntitled = options.isUntitled ?? false;
  const uri = makeUri(filePath, scheme);

  const doc = {
    uri,
    fileName: filePath,
    languageId,
    eol,
    isUntitled,
    get version() {
      return version;
    },
    get lineCount() {
      return computeLineStarts(text).length;
    },
    getText() {
      return text;
    },
    offsetAt(pos) {
      const starts = computeLineStarts(text);
      const lineIdx = Math.max(0, Math.min(pos.line, starts.length - 1));
      const lineStart = starts[lineIdx];
      const nextStart = lineIdx + 1 < starts.length ? starts[lineIdx + 1] : text.length;
      let lineEnd = nextStart;
      if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
      if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
      const col = Math.max(0, Math.min(pos.character, lineEnd - lineStart));
      return lineStart + col;
    },
    positionAt(offset) {
      const clamped = Math.max(0, Math.min(offset, text.length));
      const starts = computeLineStarts(text);
      let line = 0;
      for (let i = 0; i < starts.length; i++) {
        if (starts[i] <= clamped) line = i;
        else break;
      }
      return { line, character: clamped - starts[line] };
    },
    _setTextRaw(next) {
      text = next;
      version++;
    },
    _applyChanges(changes) {
      for (const ch of changes) {
        text = text.slice(0, ch.rangeOffset) + ch.text + text.slice(ch.rangeOffset + ch.rangeLength);
      }
      version++;
    },
  };
  return doc;
}

function makeSelection(anchor, active) {
  const before =
    anchor.line < active.line ||
    (anchor.line === active.line && anchor.character <= active.character);
  return {
    anchor,
    active,
    start: before ? anchor : active,
    end: before ? active : anchor,
    isEmpty: anchor.line === active.line && anchor.character === active.character,
  };
}

function createMockEditor(doc, options = {}) {
  const initialPos = { line: 0, character: 0 };
  let selections = [makeSelection(initialPos, initialPos)];
  let visibleRanges = options.visibleRanges ?? [
    { start: { line: 0, character: 0 }, end: { line: Math.max(0, doc.lineCount - 1), character: 0 } },
  ];
  return {
    document: doc,
    get selection() {
      return selections[0];
    },
    get selections() {
      return selections;
    },
    get visibleRanges() {
      return visibleRanges;
    },
    options: {
      tabSize: options.tabSize ?? 4,
      insertSpaces: options.insertSpaces ?? true,
      lineHeight: options.lineHeight,
    },
    _setSelections(next) {
      selections = next;
    },
    _setVisibleRanges(next) {
      visibleRanges = next;
    },
  };
}

function createMockVscode(options = {}) {
  const onChangeDoc = createEmitter();
  const onSaveDoc = createEmitter();
  const onOpenDoc = createEmitter();
  const onCloseDoc = createEmitter();
  const onActiveEditor = createEmitter();
  const onSelection = createEmitter();
  const onVisibleRanges = createEmitter();
  const onWindowState = createEmitter();

  const textDocuments = [];
  const visibleTextEditors = [];
  const commandsMap = new Map();
  const defaultTypeCalls = [];

  let activeTextEditor = undefined;
  let focused = options.focused ?? true;
  const themeKind = options.themeKind ?? 2; // Dark
  const failRegisterType = options.failRegisterType ?? false;

  const editorConfigValues = {
    fontFamily: options.fontFamily ?? "'JetBrains Mono', monospace",
    fontSize: options.fontSize ?? 14,
    lineHeight: options.lineHeight ?? 0,
    tabSize: options.tabSize ?? 4,
  };

  commandsMap.set('default:type', (args) => {
    defaultTypeCalls.push(args);
    return undefined;
  });

  const vscode = {
    env: {
      appName: 'Visual Studio Code',
      language: options.language ?? 'en',
    },
    workspace: {
      get textDocuments() {
        return textDocuments;
      },
      getConfiguration(section) {
        return {
          get(key, def) {
            if (section === 'editor' && Object.hasOwn(editorConfigValues, key)) {
              return editorConfigValues[key];
            }
            return def;
          },
        };
      },
      onDidChangeTextDocument: onChangeDoc.event,
      onDidSaveTextDocument: onSaveDoc.event,
      onDidOpenTextDocument: onOpenDoc.event,
      onDidCloseTextDocument: onCloseDoc.event,
    },
    window: {
      get activeTextEditor() {
        return activeTextEditor;
      },
      get visibleTextEditors() {
        return visibleTextEditors;
      },
      get state() {
        return { focused };
      },
      activeColorTheme: { kind: themeKind },
      onDidChangeActiveTextEditor: onActiveEditor.event,
      onDidChangeTextEditorSelection: onSelection.event,
      onDidChangeTextEditorVisibleRanges: onVisibleRanges.event,
      onDidChangeWindowState: onWindowState.event,
    },
    commands: {
      registerCommand(cmd, cb) {
        if (cmd === 'type' && failRegisterType) {
          throw new Error("command 'type' already exists");
        }
        commandsMap.set(cmd, cb);
        return {
          dispose() {
            if (commandsMap.get(cmd) === cb) {
              commandsMap.delete(cmd);
            }
          },
        };
      },
      async executeCommand(cmd, ...args) {
        const handler = commandsMap.get(cmd);
        if (!handler) return undefined;
        return handler(...args);
      },
    },
    // Test helpers
    _helpers: {
      commandsMap,
      defaultTypeCalls,
      openFile(filePath, content, docOpts = {}, editorOpts = {}) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf8');
        const doc = createMockDocument(filePath, content, docOpts);
        textDocuments.push(doc);
        onOpenDoc.fire(doc);
        const ed = createMockEditor(doc, editorOpts);
        visibleTextEditors.push(ed);
        return { doc, editor: ed };
      },
      addDocumentOnly(filePath, content, docOpts = {}) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf8');
        const doc = createMockDocument(filePath, content, docOpts);
        textDocuments.push(doc);
        onOpenDoc.fire(doc);
        return doc;
      },
      activate(editor) {
        activeTextEditor = editor;
        onActiveEditor.fire(editor);
      },
      edit(doc, changes, reason) {
        doc._applyChanges(changes);
        onChangeDoc.fire({ document: doc, contentChanges: changes, reason });
      },
      fireDivergentEdit(doc, newRawText, bogusChanges, reason) {
        doc._setTextRaw(newRawText);
        onChangeDoc.fire({ document: doc, contentChanges: bogusChanges, reason });
      },
      save(doc) {
        onSaveDoc.fire(doc);
      },
      select(editor, anchor, active) {
        const sel = makeSelection(anchor, active);
        editor._setSelections([sel]);
        onSelection.fire({ textEditor: editor, selections: [sel] });
      },
      setMultiCarets(editor, positions) {
        const sels = positions.map((p) => makeSelection(p, p));
        editor._setSelections(sels);
        onSelection.fire({ textEditor: editor, selections: sels });
      },
      scroll(editor, firstLine, lastLine) {
        const ranges = [{ start: { line: firstLine, character: 0 }, end: { line: lastLine, character: 0 } }];
        editor._setVisibleRanges(ranges);
        onVisibleRanges.fire({ textEditor: editor, visibleRanges: ranges });
      },
      setFocused(value) {
        focused = value;
        onWindowState.fire({ focused });
      },
      listenerCounts() {
        return {
          changeDoc: onChangeDoc.size(),
          saveDoc: onSaveDoc.size(),
          activeEditor: onActiveEditor.size(),
          selection: onSelection.size(),
          visibleRanges: onVisibleRanges.size(),
          windowState: onWindowState.size(),
        };
      },
    },
  };

  return vscode;
}

test('helper functions normalizeLf, rawToLfOffset, and humanOsName', () => {
  assert.equal(humanOsName('darwin'), 'Mac OS X');
  assert.equal(humanOsName('win32'), 'Windows');
  assert.equal(humanOsName('linux'), 'Linux');
  assert.equal(normalizeLf('a\r\nb\r\nc'), 'a\nb\nc');
  assert.equal(rawToLfOffset('a\r\nb', 0), 0);
  assert.equal(rawToLfOffset('a\r\nb', 1), 1);
  assert.equal(rawToLfOffset('a\r\nb', 2), 1);
  assert.equal(rawToLfOffset('a\r\nb', 3), 2);
  assert.equal(rawToLfOffset('a\r\nb', 4), 3);
});

test('RecordingSession emits sessionMeta, snapshot, sequential deltas, undo/redo, save, and passes tools/recording.py', async () => {
  const root = makeTempProject();
  try {
    let nowNs = 1_000_000_000n;
    const nanoTime = () => {
      nowNs += 5_000_000n;
      return nowNs;
    };
    const vscode = createMockVscode({ themeKind: 1, fontSize: 16, fontFamily: '"Fira Code", monospace' });
    const { doc, editor } = vscode._helpers.openFile(
      path.join(root, 'src', 'demo.ts'),
      'alpha\nbeta\n',
      { languageId: 'typescript' },
      { tabSize: 2 }
    );
    vscode._helpers.activate(editor);

    const paths = new RecordingPaths(root);
    const clock = new SessionClock('Visual Studio Code', '1.95.0', {
      fileCopies: true,
      syncGroupId: 'group-abc',
      nanoTime,
    });
    const store = new RecordingStore(paths, clock);
    const session = new RecordingSession(vscode, root, store, {
      includeKeys: false,
      excludedPaths: new Set(),
      syncGroupId: 'group-abc',
      platform: 'darwin',
      nanoTime,
    });

    session.start();

    // Select "beta" then replace it with "gamma"
    vscode._helpers.select(editor, { line: 1, character: 0 }, { line: 1, character: 4 });
    vscode._helpers.edit(doc, [{ rangeOffset: 6, rangeLength: 4, text: 'gamma' }]);

    // Undo (reason: 1) and Redo (reason: 2)
    vscode._helpers.edit(doc, [{ rangeOffset: 6, rangeLength: 5, text: 'beta' }], 1);
    vscode._helpers.edit(doc, [{ rangeOffset: 6, rangeLength: 4, text: 'gamma' }], 2);

    // Backspace / Enter / Tab inferred actions (since includeKeys is false)
    vscode._helpers.select(editor, { line: 1, character: 5 }, { line: 1, character: 5 });
    vscode._helpers.edit(doc, [{ rangeOffset: 10, rangeLength: 1, text: '' }]); // backspace 'a'
    vscode._helpers.edit(doc, [{ rangeOffset: 10, rangeLength: 0, text: '\n  ' }]); // enter
    vscode._helpers.edit(doc, [{ rangeOffset: 13, rangeLength: 0, text: '  ' }]); // soft tab (tabSize=2)
    vscode._helpers.save(doc);

    session.flushPosition();
    session.dispose();
    await store.close();

    // All listeners cleaned up
    const counts = vscode._helpers.listenerCounts();
    assert.equal(counts.changeDoc, 0);
    assert.equal(counts.activeEditor, 0);
    assert.equal(vscode._helpers.commandsMap.has('type'), false);

    const events = readGzipEvents(paths.file('src/demo.ts'));
    const meta = events[0];
    assert.equal(meta.type, 'sessionMeta');
    assert.equal(meta.editor, 'vscode');
    assert.equal(meta.os, 'Mac OS X');
    assert.equal(meta.font, 'Fira Code');
    assert.equal(meta.fontSize, 16);
    assert.equal(meta.theme, 'light');
    assert.equal(meta.includeKeys, false);
    assert.equal(meta.fileCopies, true);
    assert.equal(meta.syncGroupId, 'group-abc');

    const edits = events.filter((e) => e.type === 'edit');
    assert.equal(edits[0].isSnapshot, true);
    assert.equal(edits[0].editKind, 'snapshot');
    assert.equal(edits[0].tabSize, 2);
    assert.equal(edits[0].newFragment, 'alpha\nbeta\n');

    assert.equal(edits[1].isSnapshot, false);
    assert.equal(edits[1].offset, 6);
    assert.equal(edits[1].oldFragment, 'beta');
    assert.equal(edits[1].newFragment, 'gamma');
    assert.equal(edits[1].contextBefore, 'alpha\n');
    assert.equal(edits[1].contextAfter, '\n');
    assert.equal(edits[1].line, 1);
    assert.equal(edits[1].column, 0);
    assert.equal(edits[1].docLength, 12);

    assert.equal(edits[2].isUndo, true);
    assert.equal(edits[2].editKind, 'undo');
    assert.equal(edits[3].isRedo, true);
    assert.equal(edits[3].editKind, 'redo');

    const actions = events.filter((e) => e.type === 'action').map((e) => e.actionId);
    assert.ok(actions.includes('$Undo'));
    assert.ok(actions.includes('$Redo'));
    assert.ok(actions.includes('EditorBackSpace'));
    assert.ok(actions.includes('EditorEnter'));
    assert.ok(actions.includes('EditorTab'));
    assert.ok(actions.includes('SaveAll'));

    assert.equal(events[events.length - 1].type, 'sessionEnd');

    // Cross-verify the generated session log with Python validator!
    execFileSync('python3', [path.join(repoRoot, 'tools', 'recording.py'), store.sessionPath], {
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RecordingSession normalizes CRLF documents to LF with exact UTF-16 offset mapping and validates cleanly', async () => {
  const root = makeTempProject();
  try {
    const vscode = createMockVscode();
    const { doc, editor } = vscode._helpers.openFile(
      path.join(root, 'win.cpp'),
      'int a = 1;\r\nint b = 2;\r\nreturn a + b;\r\n',
      { languageId: 'cpp', eol: 2 }
    );
    vscode._helpers.activate(editor);

    const paths = new RecordingPaths(root);
    const clock = new SessionClock('Visual Studio Code', '1.95.0', { fileCopies: true });
    const store = new RecordingStore(paths, clock);
    const session = new RecordingSession(vscode, root, store, {
      includeKeys: false,
      excludedPaths: new Set(),
      platform: 'win32',
    });

    session.start();

    // Select "2" on line 1 (raw offset = 20, LF offset = 19)
    vscode._helpers.select(editor, { line: 1, character: 8 }, { line: 1, character: 9 });
    // Replace "2" with "42\r\nint c = 3;" in raw CRLF coordinates!
    const rawOffset2 = doc.offsetAt({ line: 1, character: 8 });
    assert.equal(rawOffset2, 20);
    vscode._helpers.edit(doc, [{ rangeOffset: rawOffset2, rangeLength: 1, text: '42\r\nint c = 3' }]);

    // Delete a CRLF newline between line 0 and line 1
    const rawNewline0 = doc.offsetAt({ line: 0, character: 10 });
    vscode._helpers.edit(doc, [{ rangeOffset: rawNewline0, rangeLength: 2, text: ' ' }]);

    session.flushPosition();
    session.dispose();
    await store.close();

    const events = readGzipEvents(store.sessionPath);
    const meta = events[0];
    assert.equal(meta.os, 'Windows');
    assert.equal(meta.syncGroupId, undefined);

    const edits = events.filter((e) => e.type === 'edit');
    assert.equal(edits.length, 3);
    assert.equal(edits[0].isSnapshot, true);
    assert.ok(!edits[0].newFragment.includes('\r'), 'snapshot must be LF-normalized');
    assert.equal(edits[0].newFragment, 'int a = 1;\nint b = 2;\nreturn a + b;\n');

    assert.equal(edits[1].offset, 19);
    assert.equal(edits[1].oldFragment, '2');
    assert.equal(edits[1].newFragment, '42\nint c = 3');
    assert.ok(!edits[1].newFragment.includes('\r'));

    assert.equal(edits[2].offset, 10);
    assert.equal(edits[2].oldFragment, '\n');
    assert.equal(edits[2].newFragment, ' ');

    const sel = events.find((e) => e.type === 'selection');
    assert.equal(sel.startOffset, 19);
    assert.equal(sel.endOffset, 20);
    assert.equal(sel.selectedText, '2');

    // Cross-verify with Python validator: proves LF replay reconstructs exact document!
    execFileSync('python3', [path.join(repoRoot, 'tools', 'recording.py'), store.sessionPath], {
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RecordingSession emits recovery snapshot on shadow divergence and handles NUL / >5MiB rejection + recovery', async () => {
  const root = makeTempProject();
  try {
    const vscode = createMockVscode();
    const { doc, editor } = vscode._helpers.openFile(path.join(root, 'recover.txt'), 'safe');
    vscode._helpers.activate(editor);

    const paths = new RecordingPaths(root);
    const clock = new SessionClock('Visual Studio Code', '1.95.0', { fileCopies: true });
    const store = new RecordingStore(paths, clock);
    const visibilityChanges = [];
    const session = new RecordingSession(vscode, root, store, {
      includeKeys: false,
      excludedPaths: new Set(),
      onVisibilityChanged: () => visibilityChanges.push(session.skippingCurrentFile),
    });

    session.start();
    assert.equal(session.skippingCurrentFile, false);

    // 1. Insert NUL byte -> rejected, never emitted
    vscode._helpers.edit(doc, [{ rangeOffset: 0, rangeLength: 4, text: '\u0000REJECTED' }]);
    assert.equal(session.skippingCurrentFile, true);
    vscode._helpers.edit(doc, [{ rangeOffset: 2, rangeLength: 0, text: 'SECRET_WHILE_INVALID' }]);

    // 2. Recover to valid text -> emits recovery snapshot
    vscode._helpers.edit(doc, [{ rangeOffset: 0, rangeLength: doc.getText().length, text: 'safe again' }]);
    assert.equal(session.skippingCurrentFile, false);
    vscode._helpers.edit(doc, [{ rangeOffset: 10, rangeLength: 0, text: '!' }]);

    // 2b. Oversized buffer (> 5 MiB) -> rejected and never emitted, then recovers cleanly
    const oversized = 'A'.repeat(5 * 1024 * 1024 + 64);
    vscode._helpers.edit(doc, [{ rangeOffset: 0, rangeLength: doc.getText().length, text: oversized }]);
    assert.equal(session.skippingCurrentFile, true);
    vscode._helpers.edit(doc, [{ rangeOffset: 0, rangeLength: doc.getText().length, text: 'small again' }]);
    assert.equal(session.skippingCurrentFile, false);

    // 3. Simulate shadow divergence -> emits recovery snapshot instead of broken delta
    vscode._helpers.fireDivergentEdit(doc, 'completely different text', [
      { rangeOffset: 0, rangeLength: 1, text: 'X' },
    ]);

    session.dispose();
    await store.close();

    const rawJsonl = zlib.gunzipSync(fs.readFileSync(paths.file('recover.txt'))).toString('utf8');
    assert.ok(!rawJsonl.includes('REJECTED'));
    assert.ok(!rawJsonl.includes('SECRET_WHILE_INVALID'));
    assert.ok(!rawJsonl.includes('\\u0000'));
    assert.ok(!rawJsonl.includes('AAAAAAAAAA'), 'oversized buffer must never be written');

    const events = readGzipEvents(paths.file('recover.txt'));
    const edits = events.filter((e) => e.type === 'edit');
    assert.equal(edits[0].editKind, 'snapshot');
    assert.equal(edits[1].editKind, 'recovery');
    assert.equal(edits[1].newFragment, 'safe again');
    assert.equal(edits[2].newFragment, '!');
    assert.equal(edits[3].editKind, 'recovery');
    assert.equal(edits[3].newFragment, 'small again');
    assert.equal(edits[4].editKind, 'recovery');
    assert.equal(edits[4].newFragment, 'completely different text');
    assert.ok(visibilityChanges.includes(true));
    assert.ok(visibilityChanges.includes(false));

    execFileSync('python3', [path.join(repoRoot, 'tools', 'recording.py'), store.sessionPath], {
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RecordingSession enforces privacy filters, exclusions, multi-caret cap, selection bound, and scroll throttle', async () => {
  const root = makeTempProject();
  try {
    let nowNs = 10_000_000_000n;
    const nanoTime = () => nowNs;

    const vscode = createMockVscode();
    const bigText = 'a\n'.repeat(3000);
    const { doc: mainDoc, editor: mainEditor } = vscode._helpers.openFile(path.join(root, 'view.txt'), bigText);
    const { editor: secretEditor } = vscode._helpers.openFile(path.join(root, '.env.local'), 'API_SECRET=123');
    const { doc: excludedDoc, editor: excludedEditor } = vscode._helpers.openFile(
      path.join(root, 'work', 'private.txt'),
      'DO_NOT_RECORD'
    );
    vscode._helpers.activate(mainEditor);

    const paths = new RecordingPaths(root);
    const clock = new SessionClock('Visual Studio Code', '1.95.0', { fileCopies: true, nanoTime });
    const store = new RecordingStore(paths, clock);
    const session = new RecordingSession(vscode, root, store, {
      includeKeys: false,
      excludedPaths: new Set(['work/private.txt']),
      nanoTime,
    });

    session.start();
    assert.equal(session.skippingCurrentFile, false);

    // Huge selection > 4096 chars -> capped at 4096 in selectedText
    vscode._helpers.select(mainEditor, { line: 0, character: 0 }, { line: 2500, character: 0 });
    // Clear selection, then empty->empty should NOT emit duplicate selection
    nowNs += 50_000_000n;
    vscode._helpers.select(mainEditor, { line: 0, character: 0 }, { line: 0, character: 0 });
    nowNs += 50_000_000n;
    vscode._helpers.select(mainEditor, { line: 1, character: 0 }, { line: 1, character: 0 });

    // 80 carets -> caretCount: 80, carets.length === 64
    const positions = [];
    for (let i = 0; i < 80; i++) positions.push({ line: i, character: 0 });
    vscode._helpers.setMultiCarets(mainEditor, positions);
    session.flushPosition();

    // Leading scroll after >35ms emits immediately; rapid follow-ups within 35ms coalesce to trailing sample!
    nowNs += 5_000_000n;
    vscode._helpers.scroll(mainEditor, 10, 40);
    nowNs += 5_000_000n;
    vscode._helpers.scroll(mainEditor, 15, 45);
    nowNs += 5_000_000n;
    vscode._helpers.scroll(mainEditor, 25, 55);
    session.flushPosition();
    // Same viewport again -> deduped
    nowNs += 100_000_000n;
    vscode._helpers.scroll(mainEditor, 25, 55);
    session.flushPosition();

    // Switch to secret and excluded files -> skippingCurrentFile true, edits suppressed
    vscode._helpers.activate(secretEditor);
    assert.equal(session.skippingCurrentFile, true);
    vscode._helpers.activate(excludedEditor);
    assert.equal(session.skippingCurrentFile, true);
    vscode._helpers.edit(excludedDoc, [{ rangeOffset: 0, rangeLength: 0, text: 'LEAK' }]);
    vscode._helpers.activate(mainEditor);
    assert.equal(session.skippingCurrentFile, false);

    session.dispose();
    await store.close();

    const raw = zlib.gunzipSync(fs.readFileSync(store.sessionPath)).toString('utf8');
    assert.ok(!raw.includes('API_SECRET'));
    assert.ok(!raw.includes('DO_NOT_RECORD'));
    assert.ok(!raw.includes('LEAK'));
    assert.equal(fs.existsSync(paths.file('work/private.txt')), false);

    const events = readGzipEvents(paths.file('view.txt'));
    const selections = events.filter((e) => e.type === 'selection');
    assert.equal(selections.length, 2, 'only non-empty selection + clearing selection (no empty->empty)');
    assert.equal(selections[0].selectedLength, 5000);
    assert.equal(selections[0].selectedText.length, 4096);

    const lastCaret = events.filter((e) => e.type === 'caret').at(-1);
    assert.equal(lastCaret.caretCount, 80);
    assert.equal(lastCaret.carets.length, 64);

    // Before switching away from view.txt, there must be exactly 1 scroll at line 25
    // (10..40 was coalesced, duplicate 25..55 was deduped), plus 1 fresh capture on fileSwitch back!
    const fileSwitches = events
      .map((e, i) => (e.type === 'fileSwitch' ? i : -1))
      .filter((i) => i >= 0);
    assert.equal(fileSwitches.length, 2);
    const scrollsBeforeReturn = events
      .slice(0, fileSwitches[1])
      .filter((e) => e.type === 'scroll' && e.firstVisibleLine === 25);
    assert.equal(scrollsBeforeReturn.length, 1, 'identical viewport must be deduplicated');
    assert.equal(scrollsBeforeReturn[0].scrollYLines, 25);
    assert.equal(scrollsBeforeReturn[0].scrollY, 25 * scrollsBeforeReturn[0].lineHeight);
    assert.equal(
      events.filter((e) => e.type === 'scroll' && e.firstVisibleLine === 15).length,
      0,
      'intermediate throttled scroll must be coalesced by trailing sample'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RecordingSession captures optional keystrokes safely with focus/exclusion guards and survives type command conflict', async () => {
  const root = makeTempProject();
  try {
    let nowNs = 1_000_000_000n;
    const nanoTime = () => nowNs;

    const vscode = createMockVscode({ focused: true });
    const { editor } = vscode._helpers.openFile(path.join(root, 'keys.txt'), 'hi');
    const { editor: secretEditor } = vscode._helpers.openFile(path.join(root, 'secrets.txt'), 'pw');
    vscode._helpers.activate(editor);

    const paths = new RecordingPaths(root);
    const clock = new SessionClock('Visual Studio Code', '1.95.0', { fileCopies: true, nanoTime });
    const store = new RecordingStore(paths, clock);
    const session = new RecordingSession(vscode, root, store, {
      includeKeys: true,
      excludedPaths: new Set(),
      nanoTime,
    });

    session.start();
    assert.equal(vscode._helpers.commandsMap.has('type'), true);

    // Typed double 'l' + Cyrillic 'ф' + Enter
    await vscode.commands.executeCommand('type', { text: 'l' });
    nowNs += 45_000_000n;
    await vscode.commands.executeCommand('type', { text: 'l' });
    nowNs += 60_000_000n;
    await vscode.commands.executeCommand('type', { text: 'ф' });

    // Blur window -> keystroke MUST NOT be recorded, and KeyTiming must reset!
    vscode._helpers.setFocused(false);
    nowNs += 30_000_000n;
    await vscode.commands.executeCommand('type', { text: 'x' });

    // Refocus -> first key must have interDownMs: null
    vscode._helpers.setFocused(true);
    nowNs += 100_000_000n;
    await vscode.commands.executeCommand('type', { text: 'a' });

    // Switch to secret file -> keystroke MUST NOT be recorded, but still forwarded to default:type!
    vscode._helpers.activate(secretEditor);
    nowNs += 20_000_000n;
    await vscode.commands.executeCommand('type', { text: 's' });

    session.dispose();
    // `type` command registration MUST be removed immediately on dispose!
    assert.equal(vscode._helpers.commandsMap.has('type'), false);
    assert.equal(vscode._helpers.defaultTypeCalls.length, 6, 'every type call must forward to default:type');
    await store.close();

    const events = readGzipEvents(paths.file('keys.txt'));
    const keys = events.filter((e) => e.type === 'keystroke');
    assert.equal(keys.length, 4);
    assert.equal(keys[0].keyCode, 76);
    assert.equal(keys[0].keyChar, 'l');
    assert.equal(keys[0].interDownMs, null);
    assert.equal(keys[0].isAutoRepeat, false);
    assert.equal(keys[0].holdMs, null);
    assert.equal(keys[0].flightMs, null);

    // Second identical 'l' has exact interDownMs and is NOT falsely flagged as auto-repeat!
    assert.equal(keys[1].keyChar, 'l');
    assert.equal(keys[1].interDownMs, 45);
    assert.equal(keys[1].isAutoRepeat, false);

    // Cyrillic uses VK_UNDEFINED (0) with keyChar preserved
    assert.equal(keys[2].keyCode, 0);
    assert.equal(keys[2].keyChar, 'ф');
    assert.equal(keys[2].interDownMs, 60);

    // After blur + refocus, interDownMs is null again (and 'x' and 's' never entered log)
    assert.equal(keys[3].keyChar, 'a');
    assert.equal(keys[3].interDownMs, null);
    assert.ok(events.some((e) => e.type === 'focusStatus' && e.focused === false));
    assert.ok(events.some((e) => e.type === 'focusStatus' && e.focused === true));

    // Also verify conflict fallback when another extension (e.g. VSCodeVim) owns `type`
    const conflictVscode = createMockVscode({ failRegisterType: true });
    const { doc: cDoc, editor: cEd } = conflictVscode._helpers.openFile(path.join(root, 'vim.txt'), 'abc');
    conflictVscode._helpers.activate(cEd);
    const store2 = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.95.0'));
    const session2 = new RecordingSession(conflictVscode, root, store2, {
      includeKeys: true,
      excludedPaths: new Set(),
    });
    session2.start(); // Must not throw!
    conflictVscode._helpers.edit(cDoc, [{ rangeOffset: 3, rangeLength: 0, text: 'd' }]);
    session2.dispose();
    await store2.close();
    const vimEvents = readGzipEvents(paths.file('vim.txt'));
    assert.ok(vimEvents.some((e) => e.type === 'edit' && e.newFragment === 'd'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('RecordingSession pre-caches open background tabs so untouched tabs are omitted and background refactors emit exact deltas', async () => {
  const root = makeTempProject();
  try {
    const vscode = createMockVscode();
    const { editor: activeEd } = vscode._helpers.openFile(path.join(root, 'active.ts'), 'const x = 1;');
    const untouchedDoc = vscode._helpers.addDocumentOnly(path.join(root, 'untouched.ts'), 'const y = 2;');
    const refactorDoc = vscode._helpers.addDocumentOnly(path.join(root, 'bg.ts'), 'oldName();');
    vscode._helpers.activate(activeEd);

    const paths = new RecordingPaths(root);
    const store = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.95.0'));
    const session = new RecordingSession(vscode, root, store, {
      includeKeys: false,
      excludedPaths: new Set(),
    });

    session.start();
    // Refactor background file without ever activating its tab
    vscode._helpers.edit(refactorDoc, [{ rangeOffset: 0, rangeLength: 7, text: 'newName' }]);
    session.dispose();
    await store.close();

    assert.equal(fs.existsSync(paths.file('untouched.ts')), false, 'untouched tab must not be written');
    assert.equal(untouchedDoc.getText(), 'const y = 2;');

    const bgEvents = readGzipEvents(paths.file('bg.ts')).filter((e) => e.type === 'edit');
    assert.equal(bgEvents.length, 2);
    assert.equal(bgEvents[0].isSnapshot, true);
    assert.equal(bgEvents[0].newFragment, 'oldName();');
    assert.equal(bgEvents[1].isSnapshot, false);
    assert.equal(bgEvents[1].oldFragment, 'oldName');
    assert.equal(bgEvents[1].newFragment, 'newName');

    execFileSync('python3', [path.join(repoRoot, 'tools', 'recording.py'), store.sessionPath], {
      stdio: 'pipe',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
