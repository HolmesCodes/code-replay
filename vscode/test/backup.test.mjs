import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBackup } from '../out/backup.js';
import { restoreBackup } from '../out/restore.js';
import { RecordingBusy, RecordingPaths, ReplayError } from '../out/store.js';
import { ZIP_DEFLATE, ZIP_STORE, ZipReader, ZipWriter } from '../out/zip.js';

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

function seedProject(paths) {
  const logs = [
    path.join(paths.sessions, 'session-source.recording.jsonl.gz'),
    paths.file('src/пример.cpp'),
    path.join(paths.segments('src/пример.cpp'), 'session-extra.recording.jsonl.gz'),
  ];
  for (const file of logs) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, frozen('2.2.0'));
  }
  fs.mkdirSync(path.join(paths.folder, 'player'), { recursive: true });
  fs.writeFileSync(path.join(paths.folder, 'player', 'current.replay.html'), 'stale');
  fs.writeFileSync(path.join(paths.folder, 'notes.txt'), 'not a recording');
  return logs;
}

test('backup preserves exact bytes, uses STORE for .gz / DEFLATE for text, and restores cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-backup-'));
  try {
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const paths = new RecordingPaths(project);
    const backupZip = path.join(dir, 'backup.zip');
    const logs = seedProject(paths);

    assert.equal(createBackup(paths, backupZip, playerHtml), 3);

    const reader = ZipReader.open(backupZip);
    try {
      const names = new Set(reader.entries.map((e) => e.name));
      assert.equal(names.size, 7);
      for (const name of names) {
        assert.equal(name.includes('stale') || name.includes('notes') || name.includes('current.replay'), false);
      }

      const byName = new Map(reader.entries.map((e) => [e.name, e]));
      assert.equal(byName.get('player.html').method, ZIP_DEFLATE);
      assert.equal(byName.get('README.txt').method, ZIP_DEFLATE);
      assert.equal(byName.get('SHA256SUMS').method, ZIP_DEFLATE);
      assert.equal(byName.get('recordings/.gitignore').method, ZIP_DEFLATE);
      assert.equal(reader.readEntry(byName.get('recordings/.gitignore')).toString('utf8'), '*\n');
      assert.deepEqual(reader.readEntry(byName.get('player.html')), fs.readFileSync(playerHtml));

      for (const file of logs) {
        const rel = path.relative(paths.folder, file).split(path.sep).join('/');
        const entry = byName.get(`recordings/${rel}`);
        assert.ok(entry, `missing ZIP entry recordings/${rel}`);
        assert.equal(entry.method, ZIP_STORE);
        assert.deepEqual(reader.readEntry(entry), fs.readFileSync(file));
      }

      const manifestLines = reader.readEntry(byName.get('SHA256SUMS')).toString('utf8').trim().split('\n');
      assert.equal(manifestLines.length, 6);
      for (const row of manifestLines) {
        const expectedHash = row.slice(0, 64);
        const entryName = row.slice(66);
        const actualHash = crypto.createHash('sha256').update(reader.readEntry(byName.get(entryName))).digest('hex');
        assert.equal(actualHash, expectedHash);
      }
    } finally {
      reader.close();
    }

    // Native restore into a fresh project
    const otherProject = path.join(dir, 'other');
    fs.mkdirSync(otherProject);
    const otherPaths = new RecordingPaths(otherProject);
    assert.throws(() => otherPaths.requireHistory(), ReplayError);
    assert.equal(fs.existsSync(otherPaths.folder), false);

    assert.equal(restoreBackup(otherPaths, backupZip), 3);
    otherPaths.requireHistory();
    assert.equal(otherPaths.history().length, 1);
    assert.equal(fs.existsSync(path.join(otherPaths.folder, 'player.html')), false);
    assert.equal(fs.existsSync(path.join(otherPaths.folder, 'player')), false);
    assert.equal(fs.readFileSync(path.join(otherPaths.folder, '.gitignore'), 'utf8'), '*\n');
    for (const file of logs) {
      const rel = path.relative(paths.folder, file);
      assert.deepEqual(fs.readFileSync(path.join(otherPaths.folder, rel)), fs.readFileSync(file));
    }
    assert.throws(() => restoreBackup(otherPaths, backupZip), ReplayError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup refuses empty project, inside-project target, existing target, busy peer, symlinks, and unsafe paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-backup-guard-'));
  try {
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const paths = new RecordingPaths(project);
    const backupZip = path.join(dir, 'backup.zip');

    assert.throws(() => createBackup(paths, backupZip, playerHtml), ReplayError);
    assert.equal(fs.existsSync(backupZip), false);

    seedProject(paths);
    assert.throws(() => createBackup(paths, path.join(project, 'private.zip'), playerHtml), ReplayError);
    assert.throws(
      () =>
        createBackup(paths, backupZip, playerHtml, {
          checkBusy: () => {
            throw new RecordingBusy();
          },
        }),
      RecordingBusy,
    );

    fs.writeFileSync(backupZip, 'previous backup');
    assert.throws(() => createBackup(paths, backupZip, playerHtml), ReplayError);
    assert.equal(fs.readFileSync(backupZip, 'utf8'), 'previous backup');
    fs.unlinkSync(backupZip);

    // Symlink rejection
    if (process.platform !== 'win32') {
      const outside = path.join(dir, 'private');
      fs.writeFileSync(outside, 'secret');
      const link = path.join(paths.sessions, 'session-link.recording.jsonl.gz');
      fs.symlinkSync(outside, link);
      assert.throws(() => createBackup(paths, backupZip, playerHtml), ReplayError);
      assert.equal(fs.existsSync(backupZip), false);
      fs.unlinkSync(link);
    }

    // Unsafe path inside files/
    const unsafe = path.join(paths.folder, 'files', 'old', '.git', 'config.recording.jsonl.gz');
    fs.mkdirSync(path.dirname(unsafe), { recursive: true });
    fs.writeFileSync(unsafe, frozen('2.1.0'));
    assert.throws(() => createBackup(paths, backupZip, playerHtml), ReplayError);
    assert.equal(fs.existsSync(backupZip), false);
    assert.equal(
      fs.readdirSync(dir).some((f) => f.endsWith('.part')),
      false,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore rejects tampered checksums and unsafe archive paths without leaving staging dirs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-restore-guard-'));
  try {
    const project = path.join(dir, 'new-project');
    fs.mkdirSync(project);
    const target = new RecordingPaths(project);
    const badZip = path.join(dir, 'bad.zip');
    const validFile = 'recordings/sessions/session-source.recording.jsonl.gz';

    const cases = [
      validFile, // tampered checksum
      'recordings/files/../../lost.recording.jsonl.gz',
      'recordings/files/C:/a.recording.jsonl.gz',
      'recordings/files/..\\lost.recording.jsonl.gz',
      'recordings/player/preview.html',
      'recordings/segments/.git/file.recording.jsonl.gz',
    ];

    for (const badName of cases) {
      const fd = fs.openSync(badZip, 'w');
      try {
        const zip = new ZipWriter(fd);
        const manifest = [];
        for (const entryName of ['README.txt', 'player.html', 'recordings/.gitignore', badName]) {
          const bytes = Buffer.from(frozen('2.1.0'));
          const hash = crypto.createHash('sha256').update(bytes).digest('hex');
          manifest.push(`${hash}  ${entryName}\n`);
          if (entryName === validFile) {
            bytes[0] = bytes[0] ^ 0xff; // Corrupt after hashing
          }
          zip.addEntry(entryName, bytes, { compress: true });
        }
        zip.addEntry('SHA256SUMS', Buffer.from(manifest.join(''), 'utf8'), { compress: true });
        zip.finish();
      } finally {
        fs.closeSync(fd);
      }

      assert.throws(() => restoreBackup(target, badZip), ReplayError, `should reject ${badName}`);
      assert.equal(fs.existsSync(target.folder), false);
      assert.equal(fs.readdirSync(project).length, 0);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bidirectional interoperability with Python tools/backup.py', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-py-backup-'));
  try {
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    const paths = new RecordingPaths(project);
    const logs = seedProject(paths);
    const nodeZip = path.join(dir, 'node-backup.zip');

    // 1. Node creates backup -> Python tools/backup.py verifies & restores it!
    assert.equal(createBackup(paths, nodeZip, playerHtml), 3);
    const pyRestored = path.join(dir, 'py-restored');
    fs.mkdirSync(pyRestored);
    const pyOut = execFileSync(
      'python3',
      [path.join(repoRoot, 'tools', 'backup.py'), nodeZip, '--restore-to', pyRestored],
      { encoding: 'utf8' },
    );
    assert.match(pyOut, /Verified 3 recording files\. Restored project history\./);
    for (const file of logs) {
      const rel = path.relative(paths.folder, file);
      assert.deepEqual(
        fs.readFileSync(path.join(pyRestored, '.code-recordings', rel)),
        fs.readFileSync(file),
      );
    }

    // 2. Python zipfile creates a backup -> Node restoreBackup verifies & restores it!
    const pyZip = path.join(dir, 'python-backup.zip');
    execFileSync(
      'python3',
      [
        '-c',
        `
import hashlib, pathlib, zipfile, sys
src_dir = pathlib.Path(sys.argv[1])
player_path = pathlib.Path(sys.argv[2])
dst_zip = pathlib.Path(sys.argv[3])
hashes = {}
with zipfile.ZipFile(dst_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    def put(name, data, compress=zipfile.ZIP_DEFLATED):
        zi = zipfile.ZipInfo(name, date_time=(2027, 1, 2, 12, 30, 0))
        zi.compress_type = compress
        zf.writestr(zi, data)
        hashes[name] = hashlib.sha256(data).hexdigest()
    put("recordings/.gitignore", b"*\\n")
    put("README.txt", b"Code Replay backup v1\\n")
    put("player.html", player_path.read_bytes())
    for p in sorted(src_dir.rglob("*.recording.jsonl.gz")):
        rel = p.relative_to(src_dir).as_posix()
        put(f"recordings/{rel}", p.read_bytes(), zipfile.ZIP_STORED)
    manifest = "".join(f"{h}  {n}\\n" for n, h in hashes.items()).encode("utf-8")
    zf.writestr("SHA256SUMS", manifest)
`,
        paths.folder,
        playerHtml,
        pyZip,
      ],
      { encoding: 'utf8' },
    );

    const nodeRestored = path.join(dir, 'node-restored');
    fs.mkdirSync(nodeRestored);
    const nodeRestoredPaths = new RecordingPaths(nodeRestored);
    assert.equal(restoreBackup(nodeRestoredPaths, pyZip), 3);
    for (const file of logs) {
      const rel = path.relative(paths.folder, file);
      assert.deepEqual(fs.readFileSync(path.join(nodeRestoredPaths.folder, rel)), fs.readFileSync(file));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
