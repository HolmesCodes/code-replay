import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { serializeBatch, serializeEvent } from '../out/json.js';
import {
  KeyTiming,
  RecorderMetadata,
  SessionClock,
  editKind,
  isPortablePart,
  isPortableRelativePath,
  projectSource,
  sourceFrom,
  utf8Size,
} from '../out/metadata.js';

test('project paths are scoped and filtered identically to CLion', () => {
  const root = path.resolve('work', 'project');
  const source = (rel, binary = false, size = 1) => sourceFrom(root, `${root}${path.sep}${rel}`, binary, size, 'Text');

  const rejected = [
    '.git/HEAD',
    '.idea/a.xml',
    'build/a.c',
    'Out/x',
    'cmake-build-release/main.cpp',
    'x/target/x',
    'x/node_modules/x',
    '.code-recordings/test',
    'test.recording.jsonl.gz',
    'src/.env.local',
    'src/mYSEcRetFile.cpp',
    'key.pem',
    'x.KEY',
    '../other.cpp',
    'x/../y',
    'credentials.json',
    'id_ed25519',
    'id_rsa',
    'test.replay.html',
    '.ssh/config',
    '.aws/config',
    '.npmrc',
    '.docker/config.json',
    'nested/.netrc',
    'private_key.json',
    'my.P12',
    'vault.kdbx',
    'auth.json',
    'Passwords.txt',
    'private/credentials.dev.json',
    'id_ecdsa',
    '.git-credentials',
    'local.properties',
    '.replay-restore-123/notes.txt',
    'client.jks',
    '.pgpass',
    '.env.production',
    'docs/code-replay.html',
    'exports/code-replay-events.jsonl',
    'code-replay-ml-dataset.jsonl',
    'PRIVATE_KEY.txt',
    'ID_RSA',
    'CREDENTIALS.JSON',
    '.GIT/index',
    '.IDEA/user.xml',
    'dev.env',
    'key.p8',
    'key.PPK',
    'vault.gpg',
    'stack.tfvars',
    'kubeconfig-dev',
    'my_api_key.txt',
    'code-replay-backup-2027.zip',
    'my_access_token.txt',
  ];

  for (const file of rejected) {
    assert.equal(source(file), null, `expected ${file} to be rejected`);
  }

  const accepted = ['README', 'CMakeLists.txt', 'a.hh', 'a.cxx', 'a.py', 'a.cmake', 'code/test.xyz', 'тест/a.js'];
  for (const file of accepted) {
    assert.equal(source(file)?.relativePath, file, `expected ${file} to be accepted`);
  }

  assert.equal(source('bin', true), null);
  assert.notEqual(source('test', false, RecorderMetadata.LIMIT), null);
  assert.equal(source('test', false, RecorderMetadata.LIMIT + 1), null);
  assert.equal(sourceFrom(root, path.join(path.dirname(root), 'project-copy', 'test.c'), false, 1, ''), null);
  assert.equal(sourceFrom(root, root, false, 1, ''), null);
  assert.equal(source('CMakeLists.txt')?.language, 'CMake');
  assert.equal(source('main.INL')?.language, 'C++');
  assert.equal(source('code/test.xyz')?.language, 'Text');
  assert.equal(source('README')?.extension, '');
  assert.equal(utf8Size('aб字€'), 9);
  assert.equal(utf8Size('🙂'), 4);
  assert.equal(utf8Size('\ud800'), 3);
});

test('portable path validation rejects device names, trailing dots/spaces, and unsafe chars', () => {
  const invalid = [
    'CON.cpp',
    'a/B:1',
    'aux.h',
    'a.',
    'a ',
    '.git/head',
    'x/COM2.log',
    'C:/log',
    'a/*',
    'x/LPT9',
    'x/com¹.txt',
    '',
  ];
  for (const entry of invalid) {
    assert.equal(isPortableRelativePath(entry), false, `expected invalid: ${entry}`);
  }
  assert.equal(isPortablePart('   '), false);
  assert.equal(isPortablePart('a\x01b'), false);
  assert.equal(isPortableRelativePath('src/пример.cpp'), true);
});

test('projectSource rejects symlinks anywhere along path from root to file', () => {
  if (process.platform === 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-meta-'));
  try {
    const root = path.join(tmp, 'project');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const realFile = path.join(root, 'src', 'main.cpp');
    fs.writeFileSync(realFile, 'int main() {}\n');
    const outsideFile = path.join(outside, 'secret.cpp');
    fs.writeFileSync(outsideFile, 'int x = 1;\n');

    const linkFile = path.join(root, 'src', 'link.cpp');
    fs.symlinkSync(outsideFile, linkFile);

    const linkDir = path.join(root, 'linked-dir');
    fs.symlinkSync(outside, linkDir);

    assert.equal(projectSource(root, realFile, false, 14, 'Text')?.relativePath, 'src/main.cpp');
    assert.equal(projectSource(root, linkFile, false, 11, 'Text'), null);
    assert.equal(projectSource(root, path.join(linkDir, 'secret.cpp'), false, 11, 'Text'), null);
    assert.equal(projectSource(root, path.join(root, 'src'), false, 0, 'Text'), null);
    assert.equal(projectSource(root, path.join(root, 'src', 'missing.cpp'), false, 10, 'Text'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('monotonic clock, key order, and key timing survive jumps and non-English layouts', () => {
  let t = 0n;
  const clock = new SessionClock('Visual Studio Code', '1.96.0', {
    nanoTime: () => t,
    now: () => new Date(1798893000000 + Number(t / 1_000_000n)),
    fileCopies: false,
    syncGroupId: 'grp-1',
    id: '11111111-2222-4333-8444-555555555555',
  });
  assert.equal(clock.fileCopies, false);
  assert.equal(clock.syncGroupId, 'grp-1');
  assert.match(clock.fileName, /^session-\d{8}-\d{6}-11111111-2222-4333-8444-555555555555-compact\.recording\.jsonl\.gz$/);

  const src = sourceFrom('/proj', '/proj/src/main.ts', false, 10, 'TypeScript');
  assert.ok(src);

  const first = clock.event('sessionMeta', null, { project: 'Demo', syncGroupId: 'grp-1' });
  t = 2_500_000n;
  const second = clock.event('edit', src, { offset: 0, newFragment: 'hi' });
  t = 1_000_000n; // Backward jump must clamp to last monoNs
  const third = clock.event('caret', src, { offset: 2 });

  assert.equal(second.dtMs, 2.5);
  assert.equal(second.seq, 2);
  assert.equal(second.editor, 'vscode');
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(third.monoNs, 2_500_000);
  assert.equal(third.dtMs, 0);

  // Exact key order required by FileProjection & HistoryTail
  assert.deepEqual(Object.keys(second), [
    'schemaVersion',
    'seq',
    'sessionId',
    'type',
    'editor',
    'ideName',
    'ideVersion',
    'recorderVersion',
    'timestamp',
    'monoNs',
    'dtMs',
    'document',
    'relativePath',
    'language',
    'extension',
    'offset',
    'newFragment',
  ]);

  const timing = new KeyTiming();
  assert.equal(timing.update(65, 1, true, 0n).flightMs, null);
  assert.equal(timing.update(65, 1, true, 10_000_000n).isAutoRepeat, true);
  assert.equal(timing.update(65, 1, false, 25_000_000n).holdMs, 25);
  assert.equal(timing.update(66, 1, true, 27_500_000n).flightMs, 2.5);
  timing.clear();
  assert.equal(timing.update(66, 1, false, 31_000_000n).holdMs, null);

  // VK_UNDEFINED (0) with Cyrillic characters
  timing.update(0, 0, true, 0n, 'ф');
  assert.equal(timing.update(0, 0, true, 10_000_000n, 'ы').isAutoRepeat, false);
  assert.equal(timing.update(0, 0, false, 15_000_000n, 'Ф').holdMs, 15);
  assert.equal(timing.update(0, 0, false, 24_000_000n, 'ы').holdMs, 14);
});

test('editKind classification matches CLion', () => {
  assert.equal(editKind(null, false, false, '', '\n    \t'), 'newline');
  assert.equal(editKind(null, false, false, '', '\n    x'), 'insert');
  assert.equal(editKind('Вставить', false, false, '', 'тест'), 'paste');
  assert.equal(editKind('Paste', false, false, '', 'a'), 'paste');
  assert.equal(editKind('Typing', false, false, '', '😃'), 'typing');
  assert.equal(editKind('Typing', true, false, 'x', ''), 'undo');
  assert.equal(editKind('Typing', false, true, '', 'x'), 'redo');
  assert.equal(editKind('Code Completion', false, false, '', 'main'), 'completion');
  assert.equal(editKind(null, false, false, 'ab', ''), 'delete');
  assert.equal(editKind(null, false, false, 'a', 'b'), 'replace');
  assert.equal(editKind('Reformat Code', false, false, 'x', 'x '), 'reformat');
});

test('JSON serializer escapes control characters, surrogates, and non-finite numbers', () => {
  assert.equal(
    serializeBatch([{ x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NEGATIVE_INFINITY }]),
    '{"x":null,"y":null,"z":null}\n',
  );
  assert.equal(
    serializeBatch([{ x: 'a\t\n\r"\u0000\\\ud800', c: [null, 1, true] }]),
    '{"x":"a\\t\\n\\r\\"\\u0000\\\\\\ud800","c":[null,1,true]}\n',
  );
  const prefix = 'A'.repeat(8192 - 7);
  const text = prefix + '🙂' + 'я'.repeat(8192);
  assert.equal(
    serializeBatch([{ a: text }, { b: 0 }]),
    `{"a":"${prefix}\\ud83d\\ude42${'я'.repeat(8192)}"}\n{"b":0}\n`,
  );
  assert.equal(serializeEvent({ a: 1, b: undefined, c: null }), '{"a":1,"c":null}');
});
