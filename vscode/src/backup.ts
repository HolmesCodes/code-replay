import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RecorderMetadata, isPortableRelativePath } from './metadata';
import { verifyBackup } from './restore';
import { RecordingBusy, RecordingPaths, ReplayError, isLocalSoloStoreActive } from './store';
import { ZipWriter } from './zip';

const MANIFEST = 'SHA256SUMS';
const IGNORE = 'recordings/.gitignore';
const ROOTS = ['sessions', 'files', 'segments'] as const;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const INSTRUCTIONS =
  [
    'Code Replay backup v1',
    'Private, unencrypted archive. Contains source text, deletions and any recorded keys.',
    '',
    'Extract this ZIP in a private folder. Open player.html and drop the files from',
    'recordings/sessions onto the player. Open fewer files at a time for large projects.',
    'For a single file, keep recordings/files and any recordings/segments together.',
    'The plugin can recreate HTML previews. They are intentionally excluded here.',
    'SHA256SUMS checks for accidental changes. It does not certify authorship.',
    '',
    'To restore in CLion or VS Code, open a project without a .code-recordings folder.',
    'Choose Code Replay → Restore Recordings… and select this ZIP.',
    'Your project code and any existing history are left alone.',
    '',
    'Архив не зашифрован и может содержать удалённый код и нажатия клавиш.',
    'Распакуйте его в личную папку, откройте player.html и перетащите туда файлы',
    'из recordings/sessions. Для просмотра плагин и интернет не нужны.',
    'Для восстановления откройте проект без папки .code-recordings, выберите',
    'Code Replay → Restore Recordings… и укажите этот ZIP.',
    'Код проекта и уже существующие записи останутся без изменений.',
  ].join('\n') + '\n';

function statNoFollow(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function readRegularNoFollow(filePath: string): { data: Buffer; mtime: Date } {
  const lstat = fs.lstatSync(filePath);
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    throw new ReplayError('Remove symbolic links from recording folders before backup.');
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new ReplayError('Unexpected recording file.');
    const buf = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return {
      data: offset === stat.size ? buf : buf.subarray(0, offset),
      mtime: stat.mtime,
    };
  } finally {
    fs.closeSync(fd);
  }
}

interface CollectedLog {
  fullPath: string;
  relativePosix: string;
}

function collectLogs(folder: string): CollectedLog[] {
  const collected: CollectedLog[] = [];

  function walk(dir: string, relPrefix: string): void {
    const entries = fs.readdirSync(dir);
    for (const name of entries) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new ReplayError('Remove symbolic links from recording folders before backup.');
      }
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (stat.isDirectory()) {
        walk(full, rel);
      } else if (stat.isFile() && name.endsWith(RecorderMetadata.SUFFIX)) {
        collected.push({ fullPath: full, relativePosix: rel });
      }
    }
  }

  for (const root of ROOTS) {
    const start = path.join(folder, root);
    const stat = statNoFollow(start);
    if (stat === null) continue;
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new ReplayError('Unexpected recording directory. Check links and permissions.');
    }
    walk(start, root);
  }

  collected.sort((a, b) =>
    a.relativePosix < b.relativePosix ? -1 : a.relativePosix > b.relativePosix ? 1 : 0,
  );
  return collected;
}

function publishExclusive(temp: string, target: string): void {
  try {
    fs.linkSync(temp, target);
    fs.unlinkSync(temp);
    return;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      throw new ReplayError('Choose a new ZIP name. Existing backups are kept.');
    }
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOSYS' && code !== 'EOPNOTSUPP') {
      throw err;
    }
  }
  if (statNoFollow(target) !== null) {
    throw new ReplayError('Choose a new ZIP name. Existing backups are kept.');
  }
  fs.renameSync(temp, target);
}

export interface CreateBackupOptions {
  checkBusy?: () => void;
}

/** A user-requested, portable backup. Copy original bytes even from an interrupted session. */
export function createBackup(
  paths: RecordingPaths,
  destination: string,
  playerHtmlPath: string,
  options: CreateBackupOptions = {},
): number {
  const folderStat = statNoFollow(paths.folder);
  if (folderStat === null || !folderStat.isDirectory() || folderStat.isSymbolicLink()) {
    throw new ReplayError('This project has no recordings yet.');
  }

  const resolvedDest = path.resolve(destination);
  const parent = fs.realpathSync.native(path.dirname(resolvedDest));
  const target = path.join(parent, path.basename(resolvedDest));
  const projectReal = fs.realpathSync.native(paths.project);
  const relToProject = path.relative(projectReal, target);
  if (relToProject === '' || (!relToProject.startsWith('..') && !path.isAbsolute(relToProject))) {
    throw new ReplayError('Choose a private location outside the project to keep the ZIP out of source control.');
  }
  if (statNoFollow(target) !== null) {
    throw new ReplayError('Choose a new ZIP name. Existing backups are kept.');
  }

  options.checkBusy?.();
  if (isLocalSoloStoreActive(paths.folder)) {
    throw new RecordingBusy();
  }

  const logs = collectLogs(paths.folder);
  if (logs.length === 0) {
    throw new ReplayError('This project has no recordings yet.');
  }
  for (const log of logs) {
    if (!isPortableRelativePath(log.relativePosix)) {
      throw new ReplayError('Unsupported recording file name.');
    }
  }

  const playerBytes = fs.readFileSync(playerHtmlPath);
  const temp = path.join(parent, `.code-replay-${crypto.randomBytes(8).toString('hex')}.part`);

  try {
    const hashes = new Map<string, string>();
    const fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    try {
      const zip = new ZipWriter(fd);
      const put = (name: string, data: Buffer, compress: boolean, mtime?: Date): void => {
        zip.addEntry(name, data, { compress, mtime });
        if (name !== MANIFEST) {
          hashes.set(name, crypto.createHash('sha256').update(data).digest('hex'));
        }
      };

      put(IGNORE, Buffer.from('*\n', 'utf8'), true);
      put('README.txt', Buffer.from(INSTRUCTIONS, 'utf8'), true);
      put('player.html', playerBytes, true);

      for (const log of logs) {
        const { data, mtime } = readRegularNoFollow(log.fullPath);
        // Log entries are already gzip-compressed; store them uncompressed in the ZIP.
        put(`recordings/${log.relativePosix}`, data, false, mtime);
      }

      const manifestLines: string[] = [];
      for (const [name, hash] of hashes.entries()) {
        manifestLines.push(`${hash}  ${name}\n`);
      }
      put(MANIFEST, Buffer.from(manifestLines.join(''), 'utf8'), true);
      zip.finish();
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    verifyBackup(temp, hashes);
    publishExclusive(temp, target);
    return logs.length;
  } finally {
    if (statNoFollow(temp) !== null) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}
