import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RecorderMetadata = {
  VERSION: '2.3.0',
  SUFFIX: '.recording.jsonl.gz',
  FOLDER: '.code-recordings',
  LIMIT: 5 * 1024 * 1024,
} as const;

export type Fields = Record<string, unknown>;
export type CaptureMode = 'edits' | 'with_keys';

export interface SourceInfo {
  readonly relativePath: string;
  readonly language: string;
  readonly extension: string;
  readonly fields: Record<string, string>;
}

export function createSourceInfo(relativePath: string, language: string, extension: string): SourceInfo {
  return {
    relativePath,
    language,
    extension,
    fields: {
      document: relativePath,
      relativePath,
      language,
      extension,
    },
  };
}

const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;

const HIDDEN_DIRS = new Set([
  '.git',
  '.idea',
  'build',
  'out',
  'target',
  'node_modules',
  RecorderMetadata.FOLDER,
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.config',
  '.vault',
]);

const PRIVATE_FILES = new Set([
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.npmrc',
  '.netrc',
  '_netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.yarnrc.yml',
  'auth.json',
  'local.properties',
  'gradle.properties',
  'service-account.json',
  'kubeconfig',
  'tokens.json',
  '.envrc',
  'authorized_keys',
  'code-replay.html',
  'code-replay-events.jsonl',
  'code-replay-ml-dataset.jsonl',
  'service_account.json',
  '.pg_service.conf',
  '.gitconfig',
  '.gitconfig.local',
]);

const PRIVATE_EXTENSIONS = new Set([
  'pem',
  'key',
  'pfx',
  'p12',
  'jks',
  'keystore',
  'kdbx',
  'ovpn',
  'env',
  'p8',
  'ppk',
  'gpg',
  'tfvars',
]);

const LANGUAGES: Record<string, string> = {
  cpp: 'C++',
  cc: 'C++',
  cxx: 'C++',
  hpp: 'C++',
  hxx: 'C++',
  h: 'C/C++',
  inl: 'C++',
  c: 'C',
  rs: 'Rust',
  kt: 'Kotlin',
  kts: 'Kotlin',
  py: 'Python',
  java: 'Java',
  js: 'JavaScript',
  ts: 'TypeScript',
  md: 'Markdown',
  yml: 'YAML',
  yaml: 'YAML',
  cmake: 'CMake',
  json: 'JSON',
};

/** The same relative path must be safe in a Unix project, a Windows project and a ZIP entry. */
export function isPortablePart(part: string): boolean {
  if (part.trim().length === 0 || part.endsWith('.') || part.endsWith(' ') || part.toLowerCase() === '.git') {
    return false;
  }
  for (let i = 0; i < part.length; i++) {
    const code = part.charCodeAt(i);
    if (code < 32 || '<>:"/\\|?*'.includes(part[i])) {
      return false;
    }
  }
  const dot = part.indexOf('.');
  const stem = (dot === -1 ? part : part.slice(0, dot)).trimEnd();
  return !DEVICE_NAME.test(stem);
}

export function isPortableRelativePath(relPath: string): boolean {
  if (relPath.length === 0) return false;
  return relPath.split('/').every(isPortablePart);
}

function hasUnnormalizedSegment(raw: string): boolean {
  const segments = raw.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return true;
  }
  return false;
}

export function sourceFrom(
  root: string,
  filePath: string,
  binary: boolean,
  size: number,
  fallbackLanguage: string,
): SourceInfo | null {
  if (binary || !Number.isFinite(size) || size < 0 || size > RecorderMetadata.LIMIT) {
    return null;
  }
  const normRoot = path.resolve(root);
  const rawSuffix = filePath.startsWith(root)
    ? filePath.slice(root.length)
    : filePath.startsWith(normRoot)
      ? filePath.slice(normRoot.length)
      : filePath;
  if (hasUnnormalizedSegment(rawSuffix)) {
    return null;
  }
  const normPath = path.resolve(filePath);
  if (normPath === normRoot) {
    return null;
  }
  const rel = path.relative(normRoot, normPath);
  if (
    rel.length === 0 ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith('..' + path.sep) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    path.isAbsolute(rel)
  ) {
    return null;
  }

  const parts = rel.split(/[\\/]/);
  for (const part of parts) {
    const name = part.toLowerCase();
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot + 1) : '';
    if (
      HIDDEN_DIRS.has(name) ||
      !isPortablePart(name) ||
      name.startsWith('kubeconfig') ||
      name.startsWith('code-replay-backup-') ||
      name.endsWith('.env.local') ||
      name.includes('access_token') ||
      name.includes('access-token') ||
      name.includes('api_key') ||
      name.includes('api-key') ||
      name.startsWith('cmake-build-') ||
      name.startsWith('.replay-restore-') ||
      name.startsWith('.env') ||
      name.includes('secret') ||
      name.includes('password') ||
      name.includes('passwd') ||
      name.includes('passphrase') ||
      name.includes('credential') ||
      name.includes('private_key') ||
      name.includes('private-key') ||
      PRIVATE_EXTENSIONS.has(ext) ||
      name.includes('.recording.jsonl') ||
      name.endsWith('.replay.html') ||
      PRIVATE_FILES.has(name)
    ) {
      return null;
    }
  }

  const fileName = parts[parts.length - 1];
  const lastDot = fileName.lastIndexOf('.');
  const extension = lastDot >= 0 ? fileName.slice(lastDot + 1).toLowerCase() : '';
  const language =
    fileName.toLowerCase() === 'cmakelists.txt' ? 'CMake' : (LANGUAGES[extension] ?? fallbackLanguage);
  return createSourceInfo(parts.join('/'), language, extension);
}

/** Validates source eligibility AND checks lstatSync on every path segment below root so symlinks are never followed. */
export function projectSource(
  root: string,
  filePath: string,
  binary: boolean,
  size: number,
  fallbackLanguage: string,
): SourceInfo | null {
  const source = sourceFrom(root, filePath, binary, size, fallbackLanguage);
  if (source === null) return null;

  let current = path.resolve(root);
  const parts = source.relativePath.split('/');
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    const isLast = i === parts.length - 1;
    if (isLast ? stat.isDirectory() : !stat.isDirectory()) {
      return null;
    }
  }
  return source;
}

export function utf8Size(text: string): number {
  let bytes = 0;
  let index = 0;
  while (index < text.length) {
    const c = text.charCodeAt(index++);
    if (c < 128) {
      bytes += 1;
    } else if (c < 2048) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff && index < text.length) {
      const next = text.charCodeAt(index);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index++;
        bytes += 4;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isSingleCodePoint(text: string): boolean {
  if (text.length === 1) return true;
  if (text.length === 2) {
    const hi = text.charCodeAt(0);
    const lo = text.charCodeAt(1);
    return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
  }
  return false;
}

export function editKind(
  command: string | null | undefined,
  undo: boolean,
  redo: boolean,
  oldText: string,
  newText: string,
): string {
  const action = (command ?? '').toLowerCase();
  if (undo) return 'undo';
  if (redo) return 'redo';
  if (action.includes('paste') || action.includes('вставить')) return 'paste';
  if (action.includes('completion') || action.includes('complete') || action.includes('дополнени')) return 'completion';
  if (action.includes('reformat') || action.includes('переформатир')) return 'reformat';
  if (newText.length === 0) return 'delete';
  if (oldText.length > 0) return 'replace';
  if (newText.startsWith('\n') && /^[ \t]*$/.test(newText.slice(1))) return 'newline';
  if (isSingleCodePoint(newText)) return 'typing';
  return 'insert';
}

/** Preserve the initial key-down across repeats. Clear on focus loss to avoid phantom holds. */
export class KeyTiming {
  private readonly pressed = new Map<string, bigint>();
  private lastRelease: bigint | null = null;
  private lastDown: bigint | null = null;

  update(code: number, location: number, down: boolean, nowNs: bigint, character?: string | null): Fields {
    // Some layouts deliver VK_UNDEFINED (0) for multiple simultaneously held characters.
    const ch = code === 0 && character ? character.toLowerCase() : '';
    const id = `${code}:${location}:${ch}`;
    let first: bigint | undefined;
    if (down) {
      first = this.pressed.get(id);
      if (first === undefined) {
        this.pressed.set(id, nowNs);
      }
    } else {
      first = this.pressed.get(id);
      if (first !== undefined) {
        this.pressed.delete(id);
      }
    }
    const repeat = down && first !== undefined;
    const deltas: Fields = {
      isAutoRepeat: repeat,
      holdMs: down || first === undefined ? null : Number(nowNs - first) / 1e6,
      flightMs: down && !repeat && this.lastRelease !== null ? Number(nowNs - this.lastRelease) / 1e6 : null,
      interDownMs: down && !repeat && this.lastDown !== null ? Number(nowNs - this.lastDown) / 1e6 : null,
    };
    if (!down && first !== undefined) this.lastRelease = nowNs;
    if (down && !repeat) this.lastDown = nowNs;
    return deltas;
  }

  clear(): void {
    this.pressed.clear();
    this.lastRelease = null;
    this.lastDown = null;
  }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function formatSessionDate(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `-${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}`
  );
}

export interface SessionClockOptions {
  nanoTime?: () => bigint;
  now?: () => Date;
  fileCopies?: boolean;
  syncGroupId?: string | null;
  id?: string;
}

/** Event order is assigned on the producer side, never when the disk catches up. */
export class SessionClock {
  readonly id: string;
  readonly fileName: string;
  readonly fileCopies: boolean;
  readonly syncGroupId: string | null;
  private readonly ideName: string;
  private readonly ideVersion: string;
  private readonly nanoTime: () => bigint;
  private readonly now: () => Date;
  private readonly origin: bigint;
  private last = 0n;
  private sequence = 0;

  constructor(ideName: string, ideVersion: string, options: SessionClockOptions = {}) {
    this.ideName = ideName;
    this.ideVersion = ideVersion;
    this.nanoTime = options.nanoTime ?? (() => process.hrtime.bigint());
    this.now = options.now ?? (() => new Date());
    this.fileCopies = options.fileCopies ?? true;
    this.syncGroupId = options.syncGroupId ?? null;
    this.id = options.id ?? crypto.randomUUID();
    this.fileName =
      `session-${formatSessionDate(this.now())}-${this.id}` +
      (this.fileCopies ? '' : '-compact') +
      RecorderMetadata.SUFFIX;
    this.origin = this.nanoTime();
  }

  event(type: string, source: SourceInfo | null = null, fields: Fields = {}): Fields {
    const rawElapsed = this.nanoTime() - this.origin;
    const elapsed = rawElapsed > this.last ? rawElapsed : this.last;
    const dtMs = Number(elapsed - this.last) / 1e6;
    this.last = elapsed;
    this.sequence += 1;

    const ev: Fields = {
      schemaVersion: 2,
      seq: this.sequence,
      sessionId: this.id,
      type,
      editor: 'vscode',
      ideName: this.ideName,
      ideVersion: this.ideVersion,
      recorderVersion: RecorderMetadata.VERSION,
      timestamp: this.now().toISOString(),
      monoNs: Number(elapsed),
      dtMs,
    };
    if (source !== null) {
      ev.document = source.fields.document;
      ev.relativePath = source.fields.relativePath;
      ev.language = source.fields.language;
      ev.extension = source.fields.extension;
    }
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        ev[key] = value;
      }
    }
    return ev;
  }
}
