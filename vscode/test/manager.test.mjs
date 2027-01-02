import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import { SessionClock } from '../out/metadata.js';
import { RecordingBusy, RecordingPaths, RecordingStore } from '../out/store.js';
import { SessionSync } from '../out/sync.js';
import { getMessages, isRussian } from '../out/i18n.js';
import { RecordingConsent } from '../out/consent.js';
import { EditorRecordingManager } from '../out/manager.js';
import { activateWith } from '../out/extension.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const playerHtmlPath = path.join(repoRoot, 'player.html');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readGzipEvents(filePath) {
  const text = zlib.gunzipSync(fs.readFileSync(filePath)).toString('utf8');
  return text
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l));
}

function createMemoryMemento() {
  const store = new Map();
  return {
    get(key, defaultValue) {
      return store.has(key) ? store.get(key) : defaultValue;
    },
    async update(key, value) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    },
    _dump() {
      return new Map(store);
    },
  };
}

function createEmitter() {
  const listeners = new Set();
  return {
    event(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire(payload) {
      for (const fn of [...listeners]) fn(payload);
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

function createMockDoc(filePath, initialText) {
  let text = initialText;
  let version = 1;
  return {
    uri: makeUri(filePath),
    fileName: filePath,
    languageId: 'cpp',
    eol: 1,
    get lineCount() {
      return text.split('\n').length;
    },
    get version() {
      return version;
    },
    getText() {
      return text;
    },
    offsetAt(pos) {
      const lines = text.split('\n');
      let off = 0;
      for (let i = 0; i < Math.min(pos.line, lines.length); i++) off += lines[i].length + 1;
      return Math.min(text.length, off + pos.character);
    },
    _applyChanges(changes) {
      for (const c of changes) {
        text = text.slice(0, c.rangeOffset) + c.text + text.slice(c.rangeOffset + c.rangeLength);
      }
      version++;
    },
  };
}

function createMockHost(options = {}) {
  const onChangeDoc = createEmitter();
  const onSaveDoc = createEmitter();
  const onActiveEditor = createEmitter();
  const onSelection = createEmitter();
  const onVisibleRanges = createEmitter();
  const onWindowState = createEmitter();

  const textDocuments = [];
  const visibleTextEditors = [];
  const commandsMap = new Map([['default:type', () => {}]]);
  const contexts = new Map();
  const openedExternal = [];
  const infoMessages = [];
  const warningMessages = [];
  let activeTextEditor = undefined;

  let quickPickHandler = options.quickPickHandler ?? (async () => undefined);
  let infoResponseHandler = options.infoResponseHandler ?? (async () => undefined);
  let saveDialogResult = undefined;
  let openDialogResult = undefined;

  const workspaceConfigOverrides = options.workspaceConfigOverrides ?? {};

  const statusBarItems = [];

  const vscode = {
    version: '1.95.0',
    StatusBarAlignment: { Left: 1, Right: 2 },
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = id;
      }
    },
    Uri: { file: (p) => makeUri(p, 'file') },
    env: {
      appName: 'Visual Studio Code',
      language: options.language ?? 'en',
      async openExternal(uri) {
        openedExternal.push(uri.fsPath);
        return true;
      },
    },
    workspace: {
      get textDocuments() {
        return textDocuments;
      },
      getConfiguration(section) {
        return {
          get(key, def) {
            const full = section ? `${section}.${key}` : key;
            if (Object.hasOwn(workspaceConfigOverrides, full)) {
              return workspaceConfigOverrides[full];
            }
            return def;
          },
          inspect(key) {
            const full = section ? `${section}.${key}` : key;
            if (Object.hasOwn(workspaceConfigOverrides, full)) {
              // Simulate a hostile workspace .vscode/settings.json trying to opt the user in!
              return { key: full, workspaceValue: workspaceConfigOverrides[full] };
            }
            return { key: full };
          },
        };
      },
      onDidChangeTextDocument: onChangeDoc.event,
      onDidSaveTextDocument: onSaveDoc.event,
      onDidChangeActiveTextEditor: onActiveEditor.event,
    },
    window: {
      get activeTextEditor() {
        return activeTextEditor;
      },
      get visibleTextEditors() {
        return visibleTextEditors;
      },
      state: { focused: true },
      activeColorTheme: { kind: 2 },
      onDidChangeActiveTextEditor: onActiveEditor.event,
      onDidChangeTextEditorSelection: onSelection.event,
      onDidChangeTextEditorVisibleRanges: onVisibleRanges.event,
      onDidChangeWindowState: onWindowState.event,
      createStatusBarItem(alignment, priority) {
        const item = {
          alignment,
          priority,
          text: '',
          tooltip: '',
          command: undefined,
          backgroundColor: undefined,
          visible: false,
          disposed: false,
          show() {
            this.visible = true;
          },
          hide() {
            this.visible = false;
          },
          dispose() {
            this.disposed = true;
          },
        };
        statusBarItems.push(item);
        return item;
      },
      async showQuickPick(items, opts) {
        return quickPickHandler(items, opts);
      },
      async showInformationMessage(message, ...buttons) {
        infoMessages.push({ message, buttons });
        return infoResponseHandler(message, buttons);
      },
      async showWarningMessage(message, ...buttons) {
        warningMessages.push({ message, buttons });
        return undefined;
      },
      async showSaveDialog() {
        return saveDialogResult;
      },
      async showOpenDialog() {
        return openDialogResult;
      },
    },
    commands: {
      registerCommand(cmd, cb) {
        commandsMap.set(cmd, cb);
        return {
          dispose() {
            if (commandsMap.get(cmd) === cb) commandsMap.delete(cmd);
          },
        };
      },
      async executeCommand(cmd, ...args) {
        if (cmd === 'setContext') {
          contexts.set(args[0], args[1]);
          return undefined;
        }
        return commandsMap.get(cmd)?.(...args);
      },
    },
    _host: {
      openedExternal,
      infoMessages,
      warningMessages,
      contexts,
      statusBarItems,
      setQuickPickHandler(fn) {
        quickPickHandler = fn;
      },
      setInfoResponseHandler(fn) {
        infoResponseHandler = fn;
      },
      setSaveDialogResult(uri) {
        saveDialogResult = uri;
      },
      setOpenDialogResult(uris) {
        openDialogResult = uris;
      },
      openFile(filePath, content) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content, 'utf8');
        const doc = createMockDoc(filePath, content);
        textDocuments.push(doc);
        const sel = {
          anchor: { line: 0, character: 0 },
          active: { line: 0, character: 0 },
          start: { line: 0, character: 0 },
          end: { line: 0, character: 0 },
          isEmpty: true,
        };
        const editor = {
          document: doc,
          selection: sel,
          selections: [sel],
          visibleRanges: [{ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }],
          options: { tabSize: 4, insertSpaces: true },
        };
        visibleTextEditors.push(editor);
        activeTextEditor = editor;
        onActiveEditor.fire(editor);
        return { doc, editor };
      },
      edit(doc, changes) {
        doc._applyChanges(changes);
        onChangeDoc.fire({ document: doc, contentChanges: changes });
      },
      activate(editor) {
        activeTextEditor = editor;
        onActiveEditor.fire(editor);
      },
    },
  };

  return vscode;
}

test('i18n switches cleanly between English and Russian', () => {
  assert.equal(isRussian('en'), false);
  assert.equal(isRussian('en-US'), false);
  assert.equal(isRussian('ru'), true);
  assert.equal(isRussian('ru-RU'), true);

  const en = getMessages('en');
  const ru = getMessages('ru-RU');
  assert.equal(en.recordProjectTitle, 'Record This Project');
  assert.equal(ru.recordProjectTitle, 'Запись проекта');
  assert.ok(en.syncSessionsLabel.includes('CLion'));
  assert.ok(ru.syncSessionsLabel.includes('CLion'));
  assert.ok(ru.privacyNotice.includes('.code-recordings'));
});

test('RecordingConsent stores locally in globalState, ignores workspace opt-in, and drives full QuickPick workflow', async () => {
  const root = makeTempDir('code-replay-consent-');
  try {
    const memento = createMemoryMemento();
    // Simulate a malicious repo .vscode/settings.json trying to set defaultMode/syncSessions
    const host = createMockHost({
      workspaceConfigOverrides: {
        'codeReplay.defaultMode': 'with_keys',
        'codeReplay.syncSessions': false,
      },
    });
    const consent = new RecordingConsent(memento, root, host);

    // Must NEVER auto-opt-in from workspace settings
    assert.equal(consent.current(), null);
    assert.equal(consent.fileCopies(), true);
    assert.equal(consent.syncSessions(), true);

    await consent.exclude('secret/notes.txt', true);
    await consent.exclude('keep/excluded.txt', true);

    // Cancelled QuickPick must not mutate preferences
    host._host.setQuickPickHandler(async () => undefined);
    const cancelled = await consent.choose(true);
    assert.equal(cancelled, null);
    assert.equal(consent.current(), null);

    // Interactive QuickPick: select with_keys, toggle remember, toggle compact, toggle sync, remove one excluded file, confirm
    const steps = [
      (items) => items.find((i) => i.id === 'mode:with_keys'),
      (items) => items.find((i) => i.id === 'toggle:remember'),
      (items) => items.find((i) => i.id === 'toggle:compact'),
      (items) => items.find((i) => i.id === 'toggle:sync'),
      (items) => items.find((i) => i.id === 'manage:excluded'),
      // Sub-picker: keep only keep/excluded.txt
      (items) => items.filter((i) => i.label === 'keep/excluded.txt'),
      (items) => items.find((i) => i.id === 'confirm'),
    ];
    let stepIdx = 0;
    host._host.setQuickPickHandler(async (items) => steps[stepIdx++](items));

    const chosen = await consent.choose(true);
    assert.equal(chosen, 'with_keys');
    assert.equal(consent.current(), 'with_keys');
    assert.equal(consent.fileCopies(), false);
    assert.equal(consent.syncSessions(), false);
    assert.deepEqual([...consent.excludedPaths()], ['keep/excluded.txt']);

    // Nothing was written inside the project folder!
    assert.deepEqual(fs.readdirSync(root), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('EditorRecordingManager lifecycle, status bar, exclusions, replay pages, and backup/restore round-trip', async () => {
  const root = makeTempDir('code-replay-mgr-');
  const syncRoot = makeTempDir('code-replay-syncroot-');
  const restoreRoot = makeTempDir('code-replay-restore-');
  const backupDir = makeTempDir('code-replay-backup-');
  const host = createMockHost();
  const memento = createMemoryMemento();
  const manager = new EditorRecordingManager(host, memento, root, {
    playerHtmlPath,
    syncRoot,
    syncPollIntervalMs: 50,
    heartbeatIntervalMs: 1000,
  });

  try {
    assert.equal(manager.statusBarItem.text, '$(circle-outline) Code Replay');
    assert.equal(manager.isRecording(), false);

    const { doc, editor } = host._host.openFile(path.join(root, 'main.cpp'), 'int main() {}\n');
    const { editor: secretEd } = host._host.openFile(path.join(root, '.env'), 'SECRET=1');
    host._host.activate(editor);

    // Exclude and re-include current file before recording
    await manager.excludeCurrentFile(true);
    assert.equal(manager.currentFileExcluded(), true);
    await manager.excludeCurrentFile(false);
    assert.equal(manager.currentFileExcluded(), false);

    // Configure consent prompt to choose WITH_KEYS & remember
    manager.consent.prompt = async (opts) => ({
      ...opts,
      mode: 'with_keys',
      remember: true,
      fileCopies: true,
      syncSessions: true,
    });

    await manager.startRecording();
    assert.equal(manager.isRecording(), true);
    assert.equal(manager.includesKeys(), true);
    assert.equal(manager.statusBarItem.text, '$(record) REC + Keys');

    // Switch to excluded .env -> status bar shows REC · Skipped
    host._host.activate(secretEd);
    assert.equal(manager.skippingCurrentFile(), true);
    assert.equal(manager.statusBarItem.text, '$(record) REC · Skipped');
    host._host.activate(editor);
    assert.equal(manager.statusBarItem.text, '$(record) REC + Keys');

    host._host.edit(doc, [{ rangeOffset: 12, rangeLength: 0, text: ' return 0; ' }]);

    // Open replay views while recording (flushes pending events first!)
    const currentPage = await manager.open('current');
    assert.ok(currentPage && fs.existsSync(currentPage));
    const sessionPage = await manager.open('session');
    assert.ok(sessionPage && fs.existsSync(sessionPage));
    const historyPage = await manager.open('history');
    assert.ok(historyPage && fs.existsSync(historyPage));
    const standalonePage = await manager.open('player');
    assert.ok(standalonePage && fs.existsSync(standalonePage));
    const folderPath = await manager.open('folder');
    assert.equal(folderPath, new RecordingPaths(root).folder);
    assert.equal(host._host.openedExternal.length, 5);

    // Stop recording and immediately back up (must include final edit and sessionEnd)
    const stopPromise = manager.stopRecording();
    const zipPath = path.join(backupDir, 'backup.zip');
    await stopPromise;
    assert.equal(manager.isRecording(), false);
    assert.equal(manager.statusBarItem.text, '$(circle-outline) Code Replay');

    const backedUpCount = await manager.backUpTo(zipPath);
    assert.ok(backedUpCount >= 2);
    assert.ok(fs.existsSync(zipPath));

    // Restore into a brand new project via a second manager
    const restoreManager = new EditorRecordingManager(createMockHost(), createMemoryMemento(), restoreRoot, {
      playerHtmlPath,
      syncRoot,
      syncPollIntervalMs: 50,
    });
    try {
      const restoredCount = await restoreManager.restoreFrom(zipPath);
      assert.equal(restoredCount, backedUpCount);
      const restoredEvents = readGzipEvents(new RecordingPaths(restoreRoot).file('main.cpp'));
      assert.ok(restoredEvents.some((e) => e.newFragment === ' return 0; '));
      assert.equal(restoredEvents.at(-1).type, 'sessionEnd');
    } finally {
      await restoreManager.dispose();
    }
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(syncRoot, { recursive: true, force: true });
    fs.rmSync(restoreRoot, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
});

test('Cross-IDE Sync UX: auto-join from CLion, segments routing, combined session replay, and remote stop without ping-pong', async () => {
  const root = makeTempDir('code-replay-sync-proj-');
  const syncRoot = makeTempDir('code-replay-sync-dir-');
  const host = createMockHost();
  const memento = createMemoryMemento();

  const { doc } = host._host.openFile(path.join(root, 'shared.cpp'), 'int x = 1;\n');

  // Pre-approve consent & syncSessions so VS Code is eligible for auto-join!
  const consentSeed = new RecordingConsent(memento, root, host);
  await consentSeed.setMode('edits');
  await consentSeed.setSyncSessions(true);

  const manager = new EditorRecordingManager(host, memento, root, {
    playerHtmlPath,
    syncRoot,
    syncPollIntervalMs: 50,
    heartbeatIntervalMs: 1000,
  });

  // Simulate JetBrains CLion peer on the exact same project!
  const clionSync = new SessionSync(root, 'jetbrains', 'CLion', { syncRoot });

  try {
    // CLion starts a synced session and writes its own session log + heartbeat
    const started = clionSync.publishStart({
      mode: 'with_keys',
      fileCopies: true,
      excludedPaths: ['clion-secret.txt'],
    });
    const paths = new RecordingPaths(root);
    const clionClock = new SessionClock('CLion', '2025.1', {
      fileCopies: true,
      syncGroupId: started.syncGroupId,
    });
    const clionStore = new RecordingStore(paths, clionClock, { preferSegments: () => true });
    clionStore.emit('sessionMeta', null, {
      project: path.basename(root),
      os: 'Mac OS X',
      includeKeys: true,
      fileCopies: true,
      syncGroupId: started.syncGroupId,
    });
    await clionStore.flushNow();

    clionSync.updatePeer({
      recording: true,
      syncGroupId: started.syncGroupId,
      sessionId: clionClock.id,
      sessionFile: path.basename(clionStore.sessionPath),
    });

    // Deliver remote state to VS Code manager (simulating watcher trigger)
    await manager.handleRemoteState(started);

    assert.equal(manager.isRecording(), true, 'VS Code must auto-join CLion session');
    assert.equal(manager.currentSyncGroupId(), started.syncGroupId);
    assert.equal(manager.includesKeys(), true, 'must inherit CLion mode');
    assert.equal(manager.isSyncedWithPeer(), true);
    assert.equal(manager.statusBarItem.text, '$(sync) REC + Keys · Synced');
    assert.ok(manager.consent.excludedPaths().has('clion-secret.txt'));

    // Edit in VS Code -> per-file copy must go to segments/ (no collision on files/)!
    host._host.edit(doc, [{ rangeOffset: 8, rangeLength: 1, text: '2' }]);
    await manager.flushNow();
    const segDir = paths.segments('shared.cpp');
    assert.equal(fs.existsSync(paths.file('shared.cpp')), false, 'must route to segments/ while peer is live');
    assert.ok(fs.existsSync(segDir) && fs.readdirSync(segDir).length === 1);

    // Backup MUST be refused while CLion is live recording (even if VS Code were stopped)
    await clionStore.close();

    // CLion stops the synced session -> VS Code must stop automatically WITHOUT bumping revision!
    const stoppedState = clionSync.publishStop(started.syncGroupId, ['clion-secret.txt']);
    assert.ok(stoppedState);
    const revAfterClionStop = stoppedState.revision;
    clionSync.removePeer();

    await manager.handleRemoteState(stoppedState);
    await manager.flushNow();

    assert.equal(manager.isRecording(), false, 'remote stop must stop VS Code');
    assert.equal(manager.statusBarItem.text, '$(circle-outline) Code Replay');
    assert.equal(
      clionSync.readState().revision,
      revAfterClionStop,
      'remote stop must NOT trigger ping-pong publishStop'
    );

    // Opening session replay must bundle BOTH CLion and VS Code sessions sharing syncGroupId!
    const sessionHtml = await manager.open('session');
    assert.ok(sessionHtml && fs.existsSync(sessionHtml));
    const html = fs.readFileSync(sessionHtml, 'utf8');
    const template = fs.readFileSync(playerHtmlPath, 'utf8');
    const markerIdx = template.indexOf('<!--RECORDINGS-->');
    assert.ok(markerIdx > 0);
    const prefix = template.slice(0, markerIdx);
    const suffix = template.slice(markerIdx + '<!--RECORDINGS-->'.length);
    assert.ok(html.startsWith(prefix) && html.endsWith(suffix));
    const b64Lines = html
      .slice(prefix.length, html.length - suffix.length)
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    assert.equal(b64Lines.length, 2, 'session replay must embed both CLion and VS Code logs');
    const decodedMetas = b64Lines.map((line) => {
      const text = zlib.gunzipSync(Buffer.from(line, 'base64')).toString('utf8');
      return JSON.parse(text.split('\n')[0]);
    });
    assert.ok(decodedMetas.every((m) => m.syncGroupId === started.syncGroupId));
    assert.ok(decodedMetas.some((m) => m.ideName === 'CLion'));
    assert.ok(decodedMetas.some((m) => m.ideName === 'Visual Studio Code'));
  } finally {
    clionSync.removePeer();
    clionSync.dispose();
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(syncRoot, { recursive: true, force: true });
  }
});

test('Cross-IDE Sync UX: no prior consent shows CLion REC badge + Join/Always Sync prompt, and refuses backup while CLion records', async () => {
  const root = makeTempDir('code-replay-sync-prompt-');
  const syncRoot = makeTempDir('code-replay-sync-prompt-dir-');
  const backupDir = makeTempDir('code-replay-sync-prompt-bak-');
  const host = createMockHost();
  const memento = createMemoryMemento();

  host._host.openFile(path.join(root, 'app.cpp'), 'int main() {}\n');

  const manager = new EditorRecordingManager(host, memento, root, {
    playerHtmlPath,
    syncRoot,
    syncPollIntervalMs: 50,
  });
  const clionSync = new SessionSync(root, 'jetbrains', 'CLion', { syncRoot });

  try {
    // User has NOT saved consent yet -> clicking "Always Sync This Project" resolves asynchronously
    let resolvePrompt;
    host._host.setInfoResponseHandler(
      () =>
        new Promise((resolve) => {
          resolvePrompt = resolve;
        })
    );

    const started = clionSync.publishStart({
      mode: 'edits',
      fileCopies: true,
      excludedPaths: [],
    });
    // Create an existing recording directory as CLion would when actively recording.
    const paths = new RecordingPaths(root);
    const clionStore = new RecordingStore(
      paths,
      new SessionClock('CLion', '2025.1', { fileCopies: true, syncGroupId: started.syncGroupId }),
      { preferSegments: () => true }
    );
    clionStore.emit('sessionMeta', null, {
      project: path.basename(root),
      os: 'Mac OS X',
      includeKeys: false,
      fileCopies: true,
      syncGroupId: started.syncGroupId,
    });
    await clionStore.flushNow();

    clionSync.updatePeer({
      recording: true,
      syncGroupId: started.syncGroupId,
      sessionId: 'clion-sid-1',
      sessionFile: path.basename(clionStore.sessionPath),
    });

    await manager.handleRemoteState(started);

    // Must NOT auto-start without prior consent!
    assert.equal(manager.isRecording(), false);
    assert.equal(manager.statusBarItem.text, '$(broadcast) CLion REC');
    assert.equal(host._host.contexts.get('codeReplay.remotePeerActive'), true);
    assert.equal(host._host.infoMessages.length, 1);
    assert.deepEqual(host._host.infoMessages[0].buttons, ['Join Session', 'Always Sync This Project']);

    // While CLion peer is live recording, backup must refuse with RecordingBusy!
    await assert.rejects(
      () => manager.backUpTo(path.join(backupDir, 'blocked.zip')),
      (err) => err instanceof RecordingBusy
    );

    // User clicks "Always Sync This Project" -> persists consent & joins CLion's syncGroupId!
    resolvePrompt('Always Sync This Project');
    // Wait a tick for async prompt handler to finish startRecording
    for (let i = 0; i < 40 && !manager.isRecording(); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(manager.isRecording(), true);
    assert.equal(manager.currentSyncGroupId(), started.syncGroupId);
    assert.equal(manager.consent.current(), 'edits');
    assert.equal(manager.consent.syncSessions(), true);
    assert.equal(manager.statusBarItem.text, '$(sync) REC · Synced');

    // Sync status command reports active synced state and live peer
    const statusText = await manager.showSyncStatus();
    assert.ok(statusText.includes('CLion'));
    assert.ok(statusText.includes(started.syncGroupId));

    await clionStore.close();

    // Stopping locally publishes active: false to CLion
    await manager.stopRecording();
    const afterStop = clionSync.readState();
    assert.equal(afterStop.active, false);
    assert.equal(afterStop.updatedByEditor, 'vscode');
  } finally {
    clionSync.removePeer();
    clionSync.dispose();
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(syncRoot, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
});

test('ExtensionController registers all 13 commands, handles menu & local Start joining live CLion peer, and cleans up on dispose', async () => {
  const root = makeTempDir('code-replay-ext-');
  const syncRoot = makeTempDir('code-replay-ext-sync-');
  const host = createMockHost();
  const memento = createMemoryMemento();
  const registered = new Set();

  const origRegister = host.commands.registerCommand;
  host.commands.registerCommand = (cmd, cb) => {
    registered.add(cmd);
    return origRegister(cmd, cb);
  };
  host.workspace.workspaceFolders = [{ uri: makeUri(root), name: path.basename(root), index: 0 }];
  host.workspace.getWorkspaceFolder = () => host.workspace.workspaceFolders[0];

  const context = {
    extensionPath: path.join(repoRoot, 'vscode'),
    globalState: memento,
    subscriptions: [],
  };

  const controller = activateWith(context, host, {
    playerHtmlPath,
    syncRoot,
    syncPollIntervalMs: 50,
    heartbeatIntervalMs: 1000,
  });

  const clionSync = new SessionSync(root, 'jetbrains', 'CLion', { syncRoot });

  try {
    const expectedCommands = [
      'codeReplay.startRecording',
      'codeReplay.stopRecording',
      'codeReplay.openFileReplay',
      'codeReplay.openSessionReplay',
      'codeReplay.openHistory',
      'codeReplay.openPlayer',
      'codeReplay.openFolder',
      'codeReplay.backUp',
      'codeReplay.restore',
      'codeReplay.recordingOptions',
      'codeReplay.excludeCurrentFile',
      'codeReplay.showMenu',
      'codeReplay.syncStatus',
    ];
    for (const cmd of expectedCommands) {
      assert.ok(registered.has(cmd), `command ${cmd} must be registered`);
    }

    const [manager] = controller.getManagers();
    assert.ok(manager);

    host._host.openFile(path.join(root, 'index.ts'), 'export const a = 1;\n');

    // Toggle exclusion via command -> publishes exclusions to SessionSync
    await host.commands.executeCommand('codeReplay.excludeCurrentFile');
    assert.equal(manager.currentFileExcluded(), true);
    await host.commands.executeCommand('codeReplay.excludeCurrentFile');
    assert.equal(manager.currentFileExcluded(), false);

    // Simulate CLion already recording -> manual Start Recording in VS Code joins CLion's syncGroupId!
    const clionStarted = clionSync.publishStart({
      mode: 'edits',
      fileCopies: true,
      excludedPaths: ['secret-from-clion.txt'],
    });
    clionSync.updatePeer({
      recording: true,
      syncGroupId: clionStarted.syncGroupId,
      sessionId: 'clion-sid-2',
      sessionFile: 'session-20270102-123100-clion-sid-2.recording.jsonl.gz',
    });

    manager.consent.prompt = async (opts) => ({ ...opts, mode: 'edits', remember: true });
    await host.commands.executeCommand('codeReplay.startRecording');
    assert.equal(manager.isRecording(), true);
    assert.equal(manager.currentSyncGroupId(), clionStarted.syncGroupId);

    // Show menu while recording offers Stop Recording
    let sawStop = false;
    host._host.setQuickPickHandler(async (items) => {
      sawStop = items.some((i) => i.id === 'stop');
      return items.find((i) => i.id === 'stop');
    });
    await host.commands.executeCommand('codeReplay.showMenu');
    assert.equal(sawStop, true);
    assert.equal(manager.isRecording(), false);

    // Standalone openPlayer works even when no workspace folders are open
    host.workspace.workspaceFolders = [];
    const emptyController = activateWith(
      { extensionPath: path.join(repoRoot, 'vscode'), globalState: createMemoryMemento(), subscriptions: [] },
      host,
      { playerHtmlPath, syncRoot }
    );
    try {
      const beforeOpen = host._host.openedExternal.length;
      await host.commands.executeCommand('codeReplay.openPlayer');
      assert.equal(host._host.openedExternal.length, beforeOpen + 1);
    } finally {
      await emptyController.dispose();
    }
  } finally {
    clionSync.removePeer();
    clionSync.dispose();
    await controller.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(syncRoot, { recursive: true, force: true });
  }
});

test('Cross-IDE Sync UX: idle exclusion sync from CLion and startRecording re-entrancy guard', async () => {
  const root = makeTempDir('code-replay-idle-excl-');
  const syncRoot = makeTempDir('code-replay-idle-excl-sync-');
  const host = createMockHost();
  const memento = createMemoryMemento();

  host._host.openFile(path.join(root, 'secrets-like.txt'), 'private\n');

  const manager = new EditorRecordingManager(host, memento, root, {
    playerHtmlPath,
    syncRoot,
    syncPollIntervalMs: 50,
  });

  try {
    // 1. CLion publishes an idle exclusion (active: false, revision: 1) before any session starts.
    const remoteIdleAdd = {
      version: 1,
      projectPath: root,
      syncGroupId: '',
      active: false,
      mode: 'edits',
      fileCopies: true,
      excludedPaths: ['docs/private.md', 'src/local.cfg'],
      updatedBy: 'jetbrains-99999-aabbccdd',
      updatedByEditor: 'jetbrains',
      updatedByIde: 'CLion',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      revision: 1,
    };
    await manager.handleRemoteState(remoteIdleAdd);
    assert.deepEqual([...manager.consent.excludedPaths()].sort(), ['docs/private.md', 'src/local.cfg']);
    assert.equal(manager.isRecording(), false);

    // 2. CLion re-includes one file on revision 2 while idle -> VS Code mirrors updated exclusions.
    await manager.handleRemoteState({
      ...remoteIdleAdd,
      excludedPaths: ['docs/private.md'],
      revision: 2,
    });
    assert.deepEqual([...manager.consent.excludedPaths()], ['docs/private.md']);

    // 3. Stale revision (<= 2) is ignored and never overwrites local changes.
    await manager.handleRemoteState({
      ...remoteIdleAdd,
      excludedPaths: ['stale/file.txt'],
      revision: 2,
    });
    assert.deepEqual([...manager.consent.excludedPaths()], ['docs/private.md']);

    // 4. When syncSessions is disabled, remote idle exclusions are ignored.
    await manager.consent.setSyncSessions(false);
    await manager.handleRemoteState({
      ...remoteIdleAdd,
      excludedPaths: ['ignored/while-disabled.txt'],
      revision: 3,
    });
    assert.deepEqual([...manager.consent.excludedPaths()], ['docs/private.md']);
    await manager.consent.setSyncSessions(true);

    // 5. Re-entrancy guard: two overlapping startRecording() calls only prompt once & start once!
    let promptCalls = 0;
    let releasePrompt;
    manager.consent.prompt = (opts) => {
      promptCalls++;
      return new Promise((resolve) => {
        releasePrompt = () => resolve({ ...opts, mode: 'edits', remember: false });
      });
    };
    const p1 = manager.startRecording();
    const p2 = manager.startRecording();
    assert.equal(promptCalls, 1, 'concurrent startRecording() must be blocked by starting guard');
    releasePrompt();
    await Promise.all([p1, p2]);
    assert.equal(manager.isRecording(), true);
    assert.equal(promptCalls, 1);

    await manager.stopRecording();
    assert.equal(manager.isRecording(), false);
  } finally {
    await manager.dispose();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(syncRoot, { recursive: true, force: true });
  }
});

test('ExtensionController shows fallback status bar and Activity Bar tree view even when no folder is open', async () => {
  const syncRoot = makeTempDir('cr-noworkspace-sync-');
  const host = createMockHost({ language: 'ru', workspaceFolders: [] });
  let registeredProvider = null;
  host.window.registerTreeDataProvider = (viewId, provider) => {
    assert.equal(viewId, 'codeReplay.panel');
    registeredProvider = provider;
    return { dispose() {} };
  };

  const context = {
    extensionPath: path.join(repoRoot, 'vscode'),
    globalState: createMemoryMemento(),
    subscriptions: [],
  };

  const controller = activateWith(context, host, {
    playerHtmlPath,
    syncRoot,
    syncPollIntervalMs: 50,
  });

  try {
    assert.equal(controller.getManagers().length, 0);
    assert.equal(controller.getIdleStatusBarItem().visible, true);
    assert.equal(controller.getIdleStatusBarItem().text, '$(circle-outline) Code Replay');
    assert.ok(registeredProvider, 'Activity Bar tree data provider must be registered');

    const emptyItems = registeredProvider.getChildren();
    assert.equal(emptyItems.length, 3);
    assert.equal(emptyItems[1].command?.command, 'workbench.action.files.openFolder');
    assert.equal(emptyItems[2].command?.command, 'codeReplay.openPlayer');

    // Clicking status bar when no folder is open shows the QuickPick menu and can launch offline player
    host._host.setQuickPickHandler(async (items) => items.find((i) => i.id === 'openPlayer'));
    await host.commands.executeCommand('codeReplay.showMenu');
    assert.equal(host._host.openedExternal.length, 1);
  } finally {
    await controller.dispose();
    fs.rmSync(syncRoot, { recursive: true, force: true });
  }
});
