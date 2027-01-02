import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

import { SessionClock, RecorderMetadata } from '../out/metadata.js';
import { serializeBatch } from '../out/json.js';
import { RecordingPaths, RecordingStore, RecordingBusy } from '../out/store.js';
import { ReplayPage } from '../out/replayPage.js';
import { createBackup } from '../out/backup.js';
import { restoreBackup } from '../out/restore.js';
import { SessionSync } from '../out/sync.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const playerHtmlPath = path.join(repoRoot, 'player.html');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeGzipLines(filePath, events) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const raw = serializeBatch(events);
  fs.writeFileSync(filePath, zlib.gzipSync(Buffer.from(raw, 'utf8')));
}

test('Cross-IDE end-to-end: CLion + VS Code synced session, same-file reload, Chrome playback, Python validator, and backup/restore', async () => {
  const workDir = makeTempDir('code-replay-e2e-');
  const projectDir = path.join(workDir, 'project');
  const syncRoot = path.join(workDir, 'sync');
  const backupZip = path.join(workDir, 'cross-ide-backup.zip');
  const restoredProject = path.join(workDir, 'restored');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'scripts'), { recursive: true });
  fs.mkdirSync(restoredProject, { recursive: true });

  const initialCpp = 'int main() {\n    return 0;\n}\n';
  const clionCpp = 'int main() {\n    return 42;\n}\n';
  const finalCpp = 'int main() {\n    return 99;\n}\n';
  const initialPy = 'def greet():\n    return "hi"\n';
  const finalPy = 'def greet():\n    return "hello"\n';

  fs.writeFileSync(path.join(projectDir, 'src', 'main.cpp'), finalCpp, 'utf8');
  fs.writeFileSync(path.join(projectDir, 'scripts', 'helper.py'), finalPy, 'utf8');

  const clionSync = new SessionSync(projectDir, 'jetbrains', 'CLion', { syncRoot });
  const vscodeSync = new SessionSync(projectDir, 'vscode', 'Visual Studio Code', { syncRoot });
  assert.equal(clionSync.syncDir, vscodeSync.syncDir, 'CLion and VS Code must resolve identical syncDir');

  const paths = new RecordingPaths(projectDir);
  paths.prepare();

  try {
    // 1. CLion starts synced recording
    const state = clionSync.publishStart({
      mode: 'with_keys',
      fileCopies: true,
      excludedPaths: ['src/secret.env'],
    });
    const syncGroupId = state.syncGroupId;
    const clionSessionId = '11111111-2222-4333-8444-555555555555';
    const clionFileName = `session-20270102-120000-${clionSessionId}${RecorderMetadata.SUFFIX}`;
    const clionSessionPath = path.join(paths.sessions, clionFileName);

    clionSync.updatePeer({
      recording: true,
      syncGroupId,
      sessionId: clionSessionId,
      sessionFile: clionFileName,
    });

    assert.equal(vscodeSync.hasLiveSyncedPeer(syncGroupId), true);

    // 2. VS Code joins the SAME syncGroupId and writes concurrently (routing per-file copies to segments/)
    let vNano = 0n;
    let vNowMs = Date.parse('2027-01-02T12:00:01.000Z');
    const vClock = new SessionClock('Visual Studio Code', '1.96.0', {
      fileCopies: true,
      syncGroupId,
      nanoTime: () => vNano,
      now: () => new Date(vNowMs),
    });
    const failures = [];
    const vStore = new RecordingStore(paths, vClock, {
      preferSegments: () => vscodeSync.hasLiveSyncedPeer(syncGroupId),
      checkBusy: () => {
        if (vscodeSync.hasLiveRecordingPeer(syncGroupId)) throw new RecordingBusy('Busy');
      },
      reportFailure: (err) => failures.push(err),
    });

    vscodeSync.updatePeer({
      recording: true,
      syncGroupId,
      sessionId: vClock.id,
      sessionFile: vClock.fileName,
    });

    // While peers are active, backup must refuse with RecordingBusy
    assert.throws(
      () =>
        createBackup(paths, backupZip, playerHtmlPath, {
          checkBusy: () => {
            if (vscodeSync.hasLiveRecordingPeer(null) || clionSync.hasLiveRecordingPeer(null)) {
              throw new RecordingBusy('Busy');
            }
          },
        }),
      RecordingBusy,
    );

    // Emit VS Code events (12:00:01 -> 12:00:05): edit scripts/helper.py AND src/main.cpp (42 -> 99)
    const pySource = {
      relativePath: 'scripts/helper.py',
      language: 'Python',
      extension: 'py',
      fields: { document: 'scripts/helper.py', relativePath: 'scripts/helper.py', language: 'Python', extension: 'py' },
    };
    const cppSource = {
      relativePath: 'src/main.cpp',
      language: 'C++',
      extension: 'cpp',
      fields: { document: 'src/main.cpp', relativePath: 'src/main.cpp', language: 'C++', extension: 'cpp' },
    };

    vStore.emit('sessionMeta', null, {
      project: 'CrossIDE',
      os: 'Mac OS X',
      font: 'JetBrains Mono',
      fontSize: 14,
      lineSpacing: 1.4,
      includeKeys: true,
      fileCopies: true,
      theme: 'dark',
      syncGroupId,
    });

    vNano = 1_000_000_000n; // 12:00:02
    vNowMs = Date.parse('2027-01-02T12:00:02.000Z');
    vStore.emit('fileSwitch', pySource);
    vStore.emit('edit', pySource, {
      offset: 0,
      oldFragment: initialPy,
      newFragment: initialPy,
      oldLength: initialPy.length,
      newLength: initialPy.length,
      isSnapshot: true,
      line: 0,
      column: 0,
      docLength: initialPy.length,
      lineCount: 3,
      commandName: null,
      isUndo: false,
      isRedo: false,
      editKind: 'snapshot',
      contextBefore: '',
      contextAfter: '',
      tabSize: 4,
    });

    vNano = 1_500_000_000n; // 12:00:02.5
    vNowMs = Date.parse('2027-01-02T12:00:02.500Z');
    vStore.emit('keystroke', pySource, {
      phase: 'down',
      keyCode: 69,
      keyName: 'E',
      keyChar: 'e',
      keyLocation: 1,
      modifiers: 0,
      modifierNames: [],
      isAutoRepeat: false,
      holdMs: null,
      flightMs: null,
      interDownMs: 95,
      caretOffset: 26,
      caretLine: 1,
      caretColumn: 13,
    });
    vStore.emit('edit', pySource, {
      offset: 25,
      oldFragment: 'hi',
      newFragment: 'hello',
      oldLength: 2,
      newLength: 5,
      isSnapshot: false,
      line: 1,
      column: 12,
      docLength: finalPy.length,
      lineCount: 3,
      commandName: 'Typing',
      isUndo: false,
      isRedo: false,
      editKind: 'replace',
      contextBefore: initialPy.slice(0, 25),
      contextAfter: initialPy.slice(27),
    });

    vNano = 3_000_000_000n; // 12:00:04 (after CLion edited main.cpp 0 -> 42 at 12:00:00.5)
    vNowMs = Date.parse('2027-01-02T12:00:04.000Z');
    vStore.emit('fileSwitch', cppSource);
    vStore.emit('edit', cppSource, {
      offset: 0,
      oldFragment: clionCpp,
      newFragment: clionCpp,
      oldLength: clionCpp.length,
      newLength: clionCpp.length,
      isSnapshot: true,
      line: 0,
      column: 0,
      docLength: clionCpp.length,
      lineCount: 4,
      commandName: null,
      isUndo: false,
      isRedo: false,
      editKind: 'snapshot',
      contextBefore: '',
      contextAfter: '',
      tabSize: 4,
    });

    vNano = 3_500_000_000n; // 12:00:04.5
    vNowMs = Date.parse('2027-01-02T12:00:04.500Z');
    vStore.emit('edit', cppSource, {
      offset: 24,
      oldFragment: '42',
      newFragment: '99',
      oldLength: 2,
      newLength: 2,
      isSnapshot: false,
      line: 1,
      column: 11,
      docLength: finalCpp.length,
      lineCount: 4,
      commandName: 'Typing',
      isUndo: false,
      isRedo: false,
      editKind: 'replace',
      contextBefore: clionCpp.slice(0, 24),
      contextAfter: clionCpp.slice(26),
    });
    vStore.emit('action', cppSource, { actionId: 'SaveAll', offset: 26 });

    await vStore.close();
    assert.deepEqual(failures, []);

    // Verify VS Code routed per-file copies to segments/ (NOT files/) because CLion peer was live!
    assert.equal(fs.existsSync(paths.file('src/main.cpp')), false);
    assert.equal(fs.existsSync(path.join(paths.segments('src/main.cpp'), vClock.fileName)), true);
    assert.equal(fs.existsSync(path.join(paths.segments('scripts/helper.py'), vClock.fileName)), true);

    // Write CLion's matching session stream (12:00:00 -> 12:00:05.5) including VFS reload of src/main.cpp (42 -> 99)
    const clionBase = (seq, monoMs, type, extra = {}) => ({
      schemaVersion: 2,
      seq,
      sessionId: clionSessionId,
      type,
      editor: 'jetbrains',
      ideName: 'CLion',
      ideVersion: '2025.1',
      recorderVersion: RecorderMetadata.VERSION,
      timestamp: new Date(Date.parse('2027-01-02T12:00:00.000Z') + monoMs).toISOString(),
      monoNs: monoMs * 1_000_000,
      dtMs: seq === 1 ? 0 : 500,
      ...extra,
    });

    const clionEvents = [
      clionBase(1, 0, 'sessionMeta', {
        project: 'CrossIDE',
        os: 'Mac OS X',
        font: 'JetBrains Mono',
        fontSize: 14,
        lineSpacing: 1.4,
        includeKeys: true,
        fileCopies: true,
        theme: 'dark',
        syncGroupId,
      }),
      clionBase(2, 100, 'fileSwitch', cppSource.fields),
      clionBase(3, 150, 'edit', {
        ...cppSource.fields,
        offset: 0,
        oldFragment: initialCpp,
        newFragment: initialCpp,
        oldLength: initialCpp.length,
        newLength: initialCpp.length,
        isSnapshot: true,
        line: 0,
        column: 0,
        docLength: initialCpp.length,
        lineCount: 4,
        commandName: null,
        isUndo: false,
        isRedo: false,
        editKind: 'snapshot',
        contextBefore: '',
        contextAfter: '',
        tabSize: 4,
      }),
      clionBase(4, 500, 'edit', {
        ...cppSource.fields,
        offset: 24,
        oldFragment: '0',
        newFragment: '42',
        oldLength: 1,
        newLength: 2,
        isSnapshot: false,
        line: 1,
        column: 11,
        docLength: clionCpp.length,
        lineCount: 4,
        commandName: 'Typing',
        isUndo: false,
        isRedo: false,
        editKind: 'replace',
        contextBefore: initialCpp.slice(0, 24),
        contextAfter: initialCpp.slice(25),
      }),
      // Simulated CLion VFS reload at 12:00:05.0 after VS Code saved src/main.cpp (42 -> 99)
      clionBase(5, 5000, 'edit', {
        ...cppSource.fields,
        offset: 24,
        oldFragment: '42',
        newFragment: '99',
        oldLength: 2,
        newLength: 2,
        isSnapshot: false,
        line: 1,
        column: 11,
        docLength: finalCpp.length,
        lineCount: 4,
        commandName: null,
        isUndo: false,
        isRedo: false,
        editKind: 'replace',
        contextBefore: clionCpp.slice(0, 24),
        contextAfter: clionCpp.slice(26),
      }),
      clionBase(6, 5500, 'sessionEnd'),
    ];
    writeGzipLines(clionSessionPath, clionEvents);
    writeGzipLines(paths.file('src/main.cpp'), clionEvents);

    // 3. Stop both peers cleanly
    vscodeSync.removePeer();
    vscodeSync.publishStop(syncGroupId, ['src/secret.env']);
    clionSync.removePeer();
    assert.equal(clionSync.readState()?.active, false);

    // 4. ReplayPage.session() must automatically bundle BOTH CLion and VS Code sessions
    const replay = new ReplayPage(playerHtmlPath);
    const groupFiles = replay.sessionGroup(paths, vStore.sessionPath);
    assert.equal(groupFiles.length, 2, 'sessionGroup must bundle both CLion and VS Code logs');
    const sessionHtml = replay.session(paths, vStore.sessionPath);
    assert.equal(fs.existsSync(sessionHtml), true);

    // Also verify current-file replay combines files/ (CLion) + segments/ (VS Code)
    const currentHtml = replay.current(paths, 'src/main.cpp');
    assert.equal(fs.existsSync(currentHtml), true);

    // 5. Validate combined CLion + VS Code session logs with Python tools/recording.py --compare-root
    const pyCheck = spawnSync(
      'python3',
      [path.join(repoRoot, 'tools', 'recording.py'), '--compare-root', projectDir, ...groupFiles],
      { encoding: 'utf8' },
    );
    assert.equal(pyCheck.status, 0, `recording.py failed: ${pyCheck.stderr}`);
    const pySummary = JSON.parse(pyCheck.stdout);
    assert.equal(pySummary.sessions, 2);
    assert.equal(pySummary.documents, 2);
    assert.equal(pySummary.changes, 4);

    // 6. Backup with VS Code createBackup -> verify & restore with Python tools/backup.py -> restore with VS Code restoreBackup
    const backedUpCount = createBackup(paths, backupZip, playerHtmlPath);
    assert.equal(backedUpCount, 5); // 2 sessions + 1 files/ + 2 segments/

    const pyBackup = spawnSync(
      'python3',
      [path.join(repoRoot, 'tools', 'backup.py'), backupZip, '--restore-to', restoredProject],
      { encoding: 'utf8' },
    );
    assert.equal(pyBackup.status, 0, `backup.py failed: ${pyBackup.stderr}`);
    assert.equal(new RecordingPaths(restoredProject).history().length, 2);

    const restoredProject2 = path.join(workDir, 'restored2');
    fs.mkdirSync(restoredProject2, { recursive: true });
    assert.equal(restoreBackup(new RecordingPaths(restoredProject2), backupZip), 5);

    // 7. Replay the generated combined CLion + VS Code session.replay.html in real headless Chrome (Playwright)
    const require = createRequire(import.meta.url);
    const { chromium } = require(path.join(repoRoot, 'node_modules', 'playwright-core'));
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const pageErrors = [];
    const externalRequests = [];
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
      page.on('pageerror', (err) => pageErrors.push(err));
      page.on('request', (req) => {
        if (/^https?:/.test(req.url())) externalRequests.push(req.url());
      });
      await page.goto(pathToFileURL(sessionHtml).href);
      await page.waitForSelector('#project:not(:empty)');
      assert.equal(await page.locator('#project').textContent(), 'CrossIDE');

      // At start (CLion), #ideTag must be visible and show CLion
      await page.keyboard.press('Home');
      assert.equal(await page.locator('#ideTag').isVisible(), true);
      const startIde = (await page.locator('#ideTag').textContent()).trim();
      assert.equal(startIde, 'CLion');

      // Step through edits and confirm we observe both CLion and Visual Studio Code in #ideTag
      const seenIdes = new Set([startIde]);
      for (let i = 0; i < 4; i++) {
        await page.click('#next');
        seenIdes.add((await page.locator('#ideTag').textContent()).trim());
      }
      assert.equal(seenIdes.has('CLion'), true, `Expected CLion in ${[...seenIdes]}`);
      assert.equal(seenIdes.has('VS Code'), true, `Expected VS Code in ${[...seenIdes]}`);

      // Verify both recorded files appear as tabs and zero warnings/errors occurred
      const tabTexts = await page.locator('#tabs button').allTextContents();
      assert.ok(tabTexts.some((t) => t.includes('main.cpp')), `Missing main.cpp tab: ${tabTexts}`);
      assert.ok(tabTexts.some((t) => t.includes('helper.py')), `Missing helper.py tab: ${tabTexts}`);

      // Export ML dataset directly from the browser for the interleaved synced session
      await page.click('#showData');
      const dlPromise = page.waitForEvent('download', { timeout: 30000 });
      await page.click('#downloadMl');
      const dl = await dlPromise;
      const mlPath = path.join(workDir, 'synced-ml.jsonl');
      await dl.saveAs(mlPath);
      const mlLines = fs.readFileSync(mlPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(mlLines.length, 4);
      assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors}`);
      assert.equal(externalRequests.length, 0, `Unexpected network calls: ${externalRequests}`);
    } finally {
      await browser.close();
    }
  } finally {
    clionSync.dispose();
    vscodeSync.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
