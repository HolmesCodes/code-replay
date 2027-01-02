import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionSync, canonicalProjectPath, projectSyncKey, resolveSyncRoot } from '../out/sync.js';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('canonicalProjectPath and projectSyncKey follow SYNC_PROTOCOL.md verbatim', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sync-key-'));
  try {
    const project = path.join(dir, 'MyProject');
    fs.mkdirSync(project);

    const expectedCanonical = fs.realpathSync.native(project).replace(/\\/g, '/').replace(/\/+$/, '');
    assert.equal(canonicalProjectPath(project), expectedCanonical);
    assert.equal(canonicalProjectPath(project + path.sep), expectedCanonical);
    assert.equal(
      projectSyncKey(project),
      crypto.createHash('sha256').update(expectedCanonical, 'utf8').digest('hex'),
    );

    // Symlinked path resolves to the exact same canonical key
    if (process.platform !== 'win32') {
      const link = path.join(dir, 'link-to-project');
      fs.symlinkSync(project, link);
      assert.equal(projectSyncKey(link), projectSyncKey(project));
    }

    // Root "/" stays "/"
    if (process.platform !== 'win32') {
      assert.equal(canonicalProjectPath('/'), '/');
    }

    // resolveSyncRoot respects CODE_REPLAY_SYNC_DIR
    const prev = process.env.CODE_REPLAY_SYNC_DIR;
    try {
      process.env.CODE_REPLAY_SYNC_DIR = ` ${dir} `;
      assert.equal(resolveSyncRoot(), path.resolve(dir));
      delete process.env.CODE_REPLAY_SYNC_DIR;
      assert.equal(resolveSyncRoot(), path.join(os.homedir(), '.code-replay', 'sync'));
    } finally {
      if (prev === undefined) delete process.env.CODE_REPLAY_SYNC_DIR;
      else process.env.CODE_REPLAY_SYNC_DIR = prev;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('state publish lifecycle, monotonic revisions, exclusions, and private POSIX modes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sync-state-'));
  try {
    const project = path.join(dir, 'proj');
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(project);

    let now = 1798893000000;
    const sync = new SessionSync(project, 'vscode', 'Visual Studio Code', {
      syncRoot,
      nowMs: () => now,
    });

    assert.equal(sync.readState(), null);
    assert.equal(sync.publishExclusions([]), null);
    assert.equal(sync.readState(), null);

    const started = sync.publishStart({
      mode: 'with_keys',
      fileCopies: true,
      excludedPaths: ['src/Z.txt', 'src/a.txt', 'src/z.txt', '../escape.txt'],
    });
    assert.equal(started.version, 1);
    assert.equal(started.active, true);
    assert.equal(started.mode, 'with_keys');
    assert.equal(started.revision, 1);
    assert.deepEqual(started.excludedPaths, ['src/a.txt', 'src/z.txt']);
    assert.equal(started.updatedByEditor, 'vscode');
    assert.equal(started.updatedByIde, 'Visual Studio Code');

    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(sync.syncDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(sync.syncDir, 'state.json')).mode & 0o777, 0o600);
    }

    // Unchanged exclusions return previous state without bumping revision
    const unchanged = sync.publishExclusions(['src/Z.txt', 'src/A.txt']);
    assert.deepEqual(unchanged, started);
    assert.equal(sync.readState()?.revision, 1);

    now += 5000;
    const excl = sync.publishExclusions(['src/b.txt', 'src/a.txt']);
    assert.ok(excl);
    assert.equal(excl.revision, 2);
    assert.equal(excl.active, true);
    assert.equal(excl.startedAt, started.startedAt);
    assert.deepEqual(excl.excludedPaths, ['src/a.txt', 'src/b.txt']);

    // Mismatched syncGroupId cannot stop the current group
    assert.equal(sync.publishStop('wrong-group', []), null);
    assert.equal(sync.readState()?.active, true);

    now += 3000;
    const stopped = sync.publishStop(started.syncGroupId, ['src/a.txt']);
    assert.ok(stopped);
    assert.equal(stopped.active, false);
    assert.equal(stopped.revision, 3);
    assert.equal(stopped.startedAt, started.startedAt);
    assert.deepEqual(sync.readState(), stopped);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-first-session exclusion publishing creates inactive state and deduplicates unchanged updates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sync-pre-excl-'));
  try {
    const project = path.join(dir, 'proj');
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(project);

    let now = 1798893000000;
    const sync = new SessionSync(project, 'vscode', 'Visual Studio Code', {
      syncRoot,
      nowMs: () => now,
    });

    assert.equal(sync.publishExclusions([]), null);
    assert.equal(sync.readState(), null);

    const created = sync.publishExclusions(['src/Private.txt', 'src/Alpha.txt']);
    assert.ok(created);
    assert.equal(created.version, 1);
    assert.equal(created.active, false);
    assert.equal(created.mode, 'edits');
    assert.equal(created.fileCopies, true);
    assert.equal(created.revision, 1);
    assert.deepEqual(created.excludedPaths, ['src/alpha.txt', 'src/private.txt']);
    assert.equal(created.startedAt, created.updatedAt);

    // Calling again with equivalent list does not bump revision
    now += 2000;
    const same = sync.publishExclusions(['src/alpha.txt', 'src/PRIVATE.TXT']);
    assert.deepEqual(same, created);
    assert.equal(sync.readState()?.revision, 1);

    // Updating exclusions before any session bumps revision and stays inactive
    now += 2000;
    const updated = sync.publishExclusions(['src/alpha.txt']);
    assert.ok(updated);
    assert.equal(updated.active, false);
    assert.equal(updated.revision, 2);
    assert.deepEqual(updated.excludedPaths, ['src/alpha.txt']);
    assert.equal(updated.syncGroupId, created.syncGroupId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('peer liveness, stale/dead PID pruning, and conflict checks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sync-peers-'));
  try {
    const project = path.join(dir, 'proj');
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(project);

    let now = 1798893000000;
    const alivePids = new Set([process.pid, 424242]);

    const vscodeSync = new SessionSync(project, 'vscode', 'Visual Studio Code', {
      syncRoot,
      nowMs: () => now,
      isPidAlive: (pid) => alivePids.has(pid),
    });
    const clionSync = new SessionSync(project, 'jetbrains', 'CLion', {
      syncRoot,
      nowMs: () => now,
      isPidAlive: (pid) => alivePids.has(pid),
    });

    clionSync.updatePeer({
      recording: true,
      syncGroupId: 'grp-shared',
      sessionId: 'sess-clion',
      sessionFile: 'session-clion.recording.jsonl.gz',
    });
    vscodeSync.updatePeer({
      recording: true,
      syncGroupId: 'grp-shared',
      sessionId: 'sess-vsc',
      sessionFile: 'session-vsc.recording.jsonl.gz',
    });

    // Exclude self by default; includeSelf shows both
    assert.equal(vscodeSync.listLivePeers().length, 1);
    assert.equal(vscodeSync.listLivePeers()[0].editor, 'jetbrains');
    assert.equal(vscodeSync.listLivePeers(true).length, 2);

    // Same syncGroupId is synced, not conflicting; different group IS conflicting
    assert.equal(vscodeSync.hasLiveSyncedPeer('grp-shared'), true);
    assert.equal(vscodeSync.hasLiveRecordingPeer('grp-shared'), false);
    assert.equal(vscodeSync.hasLiveRecordingPeer('grp-other'), true);
    assert.equal(vscodeSync.hasLiveRecordingPeer(null), true);

    // Write a dead-PID peer and a stale peer -> both pruned opportunistically
    const peersDir = path.join(vscodeSync.syncDir, 'peers');
    const deadFile = path.join(peersDir, 'jetbrains-999999-deadbeef.json');
    fs.writeFileSync(
      deadFile,
      JSON.stringify({
        version: 1,
        instanceId: 'jetbrains-999999-deadbeef',
        editor: 'jetbrains',
        ideName: 'CLion',
        pid: 999999,
        recording: true,
        syncGroupId: 'grp-old',
        sessionId: 'old',
        sessionFile: null,
        updatedAtMs: now,
      }),
    );
    const staleFile = path.join(peersDir, 'jetbrains-424242-stale001.json');
    fs.writeFileSync(
      staleFile,
      JSON.stringify({
        version: 1,
        instanceId: 'jetbrains-424242-stale001',
        editor: 'jetbrains',
        ideName: 'CLion',
        pid: 424242,
        recording: true,
        syncGroupId: 'grp-stale',
        sessionId: 'stale',
        sessionFile: null,
        updatedAtMs: now - 16_000,
      }),
    );

    const live = vscodeSync.listLivePeers();
    assert.equal(live.length, 1);
    assert.equal(live[0].instanceId, clionSync.instanceId);
    assert.equal(fs.existsSync(deadFile), false);
    assert.equal(fs.existsSync(staleFile), false);

    // Removing peer clears live peer state
    clionSync.removePeer();
    assert.equal(vscodeSync.listLivePeers().length, 0);
    assert.equal(vscodeSync.hasLiveRecordingPeer(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watcher delivers remote CLion start/stop and peer changes without echoing self writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-sync-watch-'));
  try {
    const project = path.join(dir, 'proj');
    const syncRoot = path.join(dir, 'sync');
    fs.mkdirSync(project);

    const vscodeSync = new SessionSync(project, 'vscode', 'Visual Studio Code', {
      syncRoot,
      pollIntervalMs: 35,
    });
    const clionSync = new SessionSync(project, 'jetbrains', 'CLion', {
      syncRoot,
      pollIntervalMs: 35,
    });

    const remoteStates = [];
    const peerSnapshots = [];

    vscodeSync.startWatching({
      onRemoteState: (s) => remoteStates.push(s),
      onPeersChanged: (p) => peerSnapshots.push(p),
    });

    // Self write must NOT trigger onRemoteState
    const localStart = vscodeSync.publishStart({
      mode: 'edits',
      fileCopies: true,
      excludedPaths: [],
    });
    await delay(80);
    assert.equal(remoteStates.length, 0);

    // Remote CLion stops & starts a new synced session + registers peer
    clionSync.publishStop(localStart.syncGroupId, []);
    clionSync.updatePeer({
      recording: true,
      syncGroupId: 'grp-from-clion',
      sessionId: 'clion-1',
      sessionFile: 'session-clion.recording.jsonl.gz',
    });
    await delay(100);
    assert.ok(remoteStates.some((s) => s.active === false && s.updatedByEditor === 'jetbrains'));
    assert.ok(peerSnapshots.some((p) => p.length === 1 && p[0].editor === 'jetbrains'));

    clionSync.publishStart({
      syncGroupId: 'grp-from-clion',
      mode: 'with_keys',
      fileCopies: false,
      excludedPaths: ['src/secret_notes.txt'],
    });
    await delay(100);
    const lastState = remoteStates[remoteStates.length - 1];
    assert.equal(lastState.active, true);
    assert.equal(lastState.syncGroupId, 'grp-from-clion');
    assert.equal(lastState.mode, 'with_keys');

    vscodeSync.dispose();
    clionSync.dispose();
    assert.equal(vscodeSync.listLivePeers(true).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
