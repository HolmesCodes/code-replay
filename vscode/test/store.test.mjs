import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { SessionCompression } from '../out/compression.js';
import { HistoryTail } from '../out/historyTail.js';
import { RecorderMetadata, SessionClock, createSourceInfo } from '../out/metadata.js';
import { ReplayPage, readSessionSyncGroupId } from '../out/replayPage.js';
import { QueueFull, RecordingBusy, RecordingPaths, RecordingStore, ReplayError } from '../out/store.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..', '..');
const playerHtml = path.join(repoRoot, 'player.html');

function frozen(version) {
  const b64 = fs.readFileSync(
    path.join(repoRoot, 'src', 'test', 'resources', 'compatibility', `recorder-${version}.gz.b64`),
    'utf8',
  );
  return Buffer.from(b64.replace(/\s+/g, ''), 'base64');
}

function readGzipLines(filePath) {
  return zlib
    .gunzipSync(fs.readFileSync(filePath))
    .toString('utf8')
    .trimEnd()
    .split('\n');
}

function makeTempProject(prefix = 'cr-store-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  return { dir, project, paths: new RecordingPaths(project) };
}

test('flush, multi-member gzip append, per-file mirrors, POSIX perms, and portable HTML', async () => {
  const { dir, paths } = makeTempProject();
  try {
    const cpp = createSourceInfo('src/main.cpp', 'C++', 'cpp');
    const header = createSourceInfo('src/main.h', 'C/C++', 'h');
    const failures = [];

    for (let i = 0; i < 2; i++) {
      const store = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'), {
        reportFailure: (err) => failures.push(err),
      });
      store.emit('sessionMeta', null, { project: 'Example' });
      store.emit('edit', cpp, { newFragment: '</script>', offset: 0, oldFragment: '' });
      await store.flushNow();
      assert.equal(readGzipLines(store.sessionPath).length, 2);
      store.emit('scroll', cpp, { scrollYLines: 0.125 });
      store.emit('fileSwitch', header);
      await store.close();
      assert.equal(readGzipLines(store.sessionPath).length, 5);
    }

    assert.equal(failures.length, 0);
    assert.equal(fs.readFileSync(path.join(paths.folder, '.gitignore'), 'utf8'), '*\n');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(paths.folder).mode & 0o777, 0o700);
      assert.equal(fs.statSync(paths.history()[0]).mode & 0o777, 0o600);
    }

    const logs = paths.history();
    assert.equal(logs.length, 2);
    assert.equal(readGzipLines(paths.file(cpp.relativePath)).length, 8);
    assert.equal(readGzipLines(paths.file(header.relativePath)).length, 6);
    assert.equal(readGzipLines(paths.file(header.relativePath)).some((l) => l.includes('main.cpp')), false);

    const replay = new ReplayPage(playerHtml);
    const previewPath = replay.history(paths);
    const preview = fs.readFileSync(previewPath, 'utf8');
    const payload = preview.split('id="data">')[1].split('</script>')[0].trim().split('\n');
    assert.equal(payload.length, 2);
    for (let i = 0; i < logs.length; i++) {
      assert.deepEqual(Buffer.from(payload[i], 'base64'), fs.readFileSync(logs[i]));
    }
    assert.equal(preview.includes('<!--RECORDINGS-->'), false);
    assert.throws(() => paths.file('../outside'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('symlinked .code-recordings directory cannot write outside project', () => {
  if (process.platform === 'win32') return;
  const { dir, paths } = makeTempProject('cr-symlink-');
  try {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, paths.folder);
    assert.throws(() => paths.prepare());
    assert.equal(fs.existsSync(path.join(outside, '.gitignore')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('interoperates with frozen CLion 2.1.0 + 2.2.0 mirrors and segments damaged tails', async () => {
  const { dir, paths } = makeTempProject('cr-compat-');
  const source = createSourceInfo('src/demo.cpp', 'C++', 'cpp');
  const mirror = paths.file(source.relativePath);
  try {
    const first = frozen('2.1.0');
    const second = frozen('2.2.0');
    const prior = Buffer.concat([first, second]);
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(mirror, prior);

    assert.equal(HistoryTail.canAppend(mirror), true);

    const warnings = [];
    const errors = [];
    const store = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'), {
      notice: (m) => warnings.push(m),
      reportFailure: (e) => errors.push(e),
    });
    store.emit('sessionMeta', null, { project: 'Synthetic example' });
    store.emit('edit', source, { isSnapshot: true, offset: 0, oldFragment: '', newFragment: '' });
    store.emit('edit', source, { isSnapshot: false, offset: 0, oldFragment: '', newFragment: 'ok' });
    await store.close();

    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
    assert.deepEqual(fs.readFileSync(mirror), Buffer.concat([prior, fs.readFileSync(store.sessionPath)]));
    assert.equal(paths.fileHistory(source.relativePath).length, 1);

    // Now truncate tail to simulate crash -> must preserve bytes and route next session to segments/
    const truncated = second.subarray(0, second.length - 2);
    fs.writeFileSync(mirror, truncated);
    assert.equal(HistoryTail.canAppend(mirror), false);

    const next = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'), {
      notice: (m) => warnings.push(m),
      reportFailure: (e) => errors.push(e),
    });
    next.emit('sessionMeta', null, { project: 'Synthetic example' });
    next.emit('edit', source, { isSnapshot: true, offset: 0, oldFragment: '', newFragment: 'v2' });
    await next.close();

    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 1);
    assert.deepEqual(fs.readFileSync(mirror), truncated);
    const history = paths.fileHistory(source.relativePath);
    assert.equal(history.length, 2);
    assert.deepEqual(fs.readFileSync(history[1]), fs.readFileSync(next.sessionPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preferSegments routes directly to segments without warning for concurrent synced IDEs', async () => {
  const { dir, paths } = makeTempProject('cr-seg-');
  const source = createSourceInfo('src/main.cpp', 'C++', 'cpp');
  try {
    const warnings = [];
    const storeA = new RecordingStore(
      paths,
      new SessionClock('Visual Studio Code', '1.96.0', { syncGroupId: 'sync-1' }),
      {
        notice: (m) => warnings.push(m),
        preferSegments: () => true,
      },
    );
    const storeB = new RecordingStore(
      paths,
      new SessionClock('CLion', '2026.1', { syncGroupId: 'sync-1' }),
      {
        notice: (m) => warnings.push(m),
        preferSegments: () => true,
      },
    );

    storeA.emit('sessionMeta', null, { project: 'Synced', syncGroupId: 'sync-1' });
    storeA.emit('edit', source, { isSnapshot: true, offset: 0, oldFragment: 'a', newFragment: 'a' });
    storeB.emit('sessionMeta', null, { project: 'Synced', syncGroupId: 'sync-1' });
    storeB.emit('edit', source, { isSnapshot: true, offset: 0, oldFragment: 'b', newFragment: 'b' });

    await Promise.all([storeA.close(), storeB.close()]);

    assert.equal(warnings.length, 0);
    assert.equal(fs.existsSync(paths.file(source.relativePath)), false);
    assert.equal(paths.fileHistory(source.relativePath).length, 2);

    // ReplayPage.sessionGroup bundles BOTH sessions sharing syncGroupId
    const replay = new ReplayPage(playerHtml);
    assert.equal(readSessionSyncGroupId(storeA.sessionPath), 'sync-1');
    const grouped = replay.sessionGroup(paths, storeA.sessionPath);
    assert.equal(grouped.length, 2);
    assert.ok(grouped.includes(storeA.sessionPath));
    assert.ok(grouped.includes(storeB.sessionPath));

    // Unrelated session is not pulled into the sync group
    const solo = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'));
    solo.emit('sessionMeta', null, { project: 'Solo' });
    await solo.close();
    assert.equal(readSessionSyncGroupId(solo.sessionPath), null);
    assert.deepEqual(replay.sessionGroup(paths, solo.sessionPath), [solo.sessionPath]);
    assert.equal(replay.sessionGroup(paths, storeA.sessionPath).length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compact sessions compact after >=16 batches and project only the target file', async () => {
  const { dir, paths } = makeTempProject('cr-compact-');
  const source = createSourceInfo('src/demo.cpp', 'C++', 'cpp');
  const other = createSourceInfo('src/other.cpp', 'C++', 'cpp');
  try {
    const errors = [];
    const warnings = [];
    const store = new RecordingStore(
      paths,
      new SessionClock('Visual Studio Code', '1.96.0', { fileCopies: false }),
      {
        notice: (m) => warnings.push(m),
        reportFailure: (e) => errors.push(e),
      },
    );
    store.emit('sessionMeta', null, { project: 'Example', fileCopies: false });
    const bigText = '🙂 abc '.repeat(40000);
    store.emit('edit', source, { isSnapshot: true, oldFragment: bigText, newFragment: bigText });
    store.emit('edit', other, { newFragment: 'PRIVATE_SENTINEL src/demo.cpp' });
    for (let i = 0; i < 24; i++) {
      store.emit('caret', source, { offset: i });
      await store.flushNow();
    }
    const before = fs.statSync(store.sessionPath).size;
    await store.close();

    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
    assert.equal(fs.existsSync(paths.file(source.relativePath)), false);
    assert.ok(fs.statSync(store.sessionPath).size < before, 'expected compaction to shrink session file');

    const all = readGzipLines(store.sessionPath);
    assert.equal(all.length, 28);

    const replay = new ReplayPage(playerHtml);
    const pagePath = replay.current(paths, source.relativePath);
    const page = fs.readFileSync(pagePath, 'utf8');
    const encoded = page.split('id="data">')[1].split('</script>')[0].trim();
    const projected = zlib.gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8').trimEnd().split('\n');
    assert.deepEqual(
      projected,
      all.filter((l) => !l.includes('PRIVATE_SENTINEL')),
    );
    assert.equal(projected.length, 27);

    assert.throws(() => replay.current(paths, 'src/not-found.cpp'), ReplayError);
    assert.equal(
      fs.readdirSync(path.join(paths.folder, 'player')).some((f) => f.endsWith('.part')),
      false,
    );

    // Unverified compaction with wrong digest never replaces source
    const beforeBytes = fs.readFileSync(store.sessionPath);
    SessionCompression.compact(store.sessionPath, beforeBytes.length, Buffer.alloc(32));
    assert.deepEqual(fs.readFileSync(store.sessionPath), beforeBytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('large final snapshot keeps small verifiable tail, and failure modes behave safely', async () => {
  const { dir, paths } = makeTempProject('cr-safety-');
  const source = createSourceInfo('src/demo.cpp', 'C++', 'cpp');
  try {
    // Large final snapshot (>256 KiB compressed) writes sessionEnd in its own final gzip member
    const store = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'));
    const randomText = crypto.randomBytes(400000).toString('base64');
    store.emit('sessionMeta');
    store.emit('edit', source, { isSnapshot: true, newFragment: randomText });
    await store.close();
    const mirror = paths.file(source.relativePath);
    assert.ok(fs.statSync(mirror).size > 262144);
    assert.equal(HistoryTail.canAppend(mirror), true);
    assert.equal(readGzipLines(mirror).length, 3);

    // Corrupt CRC and future schemaVersion:3 stay untouched and route to segment
    const corrupt = Buffer.from(frozen('2.1.0'));
    corrupt[corrupt.length - 8] ^= 1;
    fs.writeFileSync(mirror, corrupt);
    assert.equal(HistoryTail.canAppend(mirror), false);

    const future = zlib.gzipSync(Buffer.from('{"schemaVersion":3,"type":"sessionEnd","seq":2}\n', 'utf8'));
    fs.writeFileSync(mirror, future);
    assert.equal(HistoryTail.canAppend(mirror), false);

    // Competing solo writers & checkBusy
    const a = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'));
    const busyErrors = [];
    const b = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'), {
      reportFailure: (e) => busyErrors.push(e),
    });
    a.emit('sessionMeta');
    await a.flushNow();
    b.emit('sessionMeta');
    await assert.rejects(() => b.close(), RecordingBusy);
    assert.equal(busyErrors.length, 1);
    assert.ok(busyErrors[0] instanceof RecordingBusy);
    assert.equal(fs.existsSync(b.sessionPath), false);
    await a.close();
    await a.close(); // Idempotent

    // External modification stops further appends and does not mask failure
    const modErrors = [];
    const c = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'), {
      reportFailure: (e) => modErrors.push(e),
    });
    c.emit('sessionMeta');
    await c.flushNow();
    fs.appendFileSync(c.sessionPath, Buffer.from([0x1f, 0x8b, 0x08]));
    const interrupted = fs.readFileSync(c.sessionPath);
    c.emit('caret', source, { offset: 1 });
    await assert.rejects(() => c.flushNow());
    await assert.rejects(() => c.close());
    assert.deepEqual(fs.readFileSync(c.sessionPath), interrupted);
    assert.equal(modErrors.length, 1);

    // Broken mirror directory does not stop the durable project log
    const broken = makeTempProject('cr-broken-mirror-');
    try {
      fs.mkdirSync(broken.paths.folder, { recursive: true });
      const blockingFile = path.join(broken.paths.folder, 'files');
      fs.writeFileSync(blockingFile, 'not a directory');
      const brokenWarnings = [];
      const brokenErrors = [];
      const d = new RecordingStore(broken.paths, new SessionClock('Visual Studio Code', '1.96.0'), {
        notice: (m) => brokenWarnings.push(m),
        reportFailure: (e) => brokenErrors.push(e),
      });
      d.emit('sessionMeta');
      d.emit('edit', source, { isSnapshot: true, offset: 0, oldFragment: '', newFragment: 'ok' });
      await d.flushNow();
      d.emit('caret', source, { offset: 2 });
      await d.close();
      assert.equal(fs.readFileSync(blockingFile, 'utf8'), 'not a directory');
      assert.equal(brokenWarnings.length, 1);
      assert.equal(brokenErrors.length, 0);
      assert.equal(readGzipLines(d.sessionPath).length, 4);
      assert.ok(readGzipLines(d.sessionPath).at(-1).includes('"type":"sessionEnd"'));
    } finally {
      fs.rmSync(broken.dir, { recursive: true, force: true });
    }

    // QueueFull on >8192 pending events
    const qErrors = [];
    const q = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'), {
      reportFailure: (e) => qErrors.push(e),
    });
    for (let i = 0; i < 8200; i++) {
      q.emit('caret', source, { offset: i });
    }
    assert.equal(qErrors.length, 1);
    assert.ok(qErrors[0] instanceof QueueFull);
    await assert.rejects(() => q.close(), QueueFull);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generated VS Code recording passes Python tools/recording.py validator with --compare-root', async () => {
  const { dir, project, paths } = makeTempProject('cr-py-');
  try {
    const filePath = path.join(project, 'src', 'hello.cpp');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const src = createSourceInfo('src/hello.cpp', 'C++', 'cpp');

    const store = new RecordingStore(paths, new SessionClock('Visual Studio Code', '1.96.0'));
    store.emit('sessionMeta', null, {
      project: 'CrossTool',
      os: 'Mac OS X',
      includeKeys: false,
      fileCopies: true,
    });
    const initial = 'int main() {\n  return 0;\n}\n';
    store.emit('edit', src, {
      offset: 0,
      oldFragment: initial,
      newFragment: initial,
      oldLength: initial.length,
      newLength: initial.length,
      isSnapshot: true,
      line: 0,
      column: 0,
      docLength: initial.length,
      lineCount: 4,
      commandName: null,
      isUndo: false,
      isRedo: false,
      editKind: 'snapshot',
      contextBefore: '',
      contextAfter: '',
    });
    // Replace "0" at offset 22 with "42"
    const finalText = 'int main() {\n  return 42;\n}\n';
    store.emit('edit', src, {
      offset: 22,
      oldFragment: '0',
      newFragment: '42',
      oldLength: 1,
      newLength: 2,
      isSnapshot: false,
      line: 1,
      column: 9,
      docLength: finalText.length,
      lineCount: 4,
      commandName: 'Typing',
      isUndo: false,
      isRedo: false,
      editKind: 'replace',
      contextBefore: 'int main() {\n  return ',
      contextAfter: ';\n}\n',
    });
    await store.close();

    fs.writeFileSync(filePath, finalText, 'utf8');

    const out = execFileSync(
      'python3',
      [path.join(repoRoot, 'tools', 'recording.py'), store.sessionPath, '--compare-root', project],
      { encoding: 'utf8' },
    );
    const summary = JSON.parse(out);
    assert.equal(summary.sessions, 1);
    assert.equal(summary.documents, 1);
    assert.equal(summary.changes, 1);
    assert.equal(summary.events.sessionMeta, 1);
    assert.equal(summary.events.sessionEnd, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
