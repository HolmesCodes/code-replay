import fs from 'node:fs';
import zlib from 'node:zlib';
import { computeCrc32 } from './historyTail';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;

export const ZIP_STORE = 0;
export const ZIP_DEFLATE = 8;

const REGULAR_FILE_EXTERNAL_ATTR = (0o100644 << 16) >>> 0;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;

export interface DosDateTime {
  dosTime: number;
  dosDate: number;
}

export function dateToDos(date: Date): DosDateTime {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

export function dosToDate(dosDate: number, dosTime: number): Date {
  const year = ((dosDate >>> 9) & 0x7f) + 1980;
  const month = Math.max(1, Math.min(12, (dosDate >>> 5) & 0x0f)) - 1;
  const day = Math.max(1, Math.min(31, dosDate & 0x1f));
  const hours = Math.min(23, (dosTime >>> 11) & 0x1f);
  const minutes = Math.min(59, (dosTime >>> 5) & 0x3f);
  const seconds = Math.min(58, (dosTime & 0x1f) * 2);
  return new Date(year, month, day, hours, minutes, seconds);
}

interface WrittenRecord {
  nameBuf: Buffer;
  method: number;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    offset += fs.writeSync(fd, data, offset, data.length - offset);
  }
}

function readExact(fd: number, length: number, position: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, buf, offset, length - offset, position + offset);
    if (n <= 0) throw new Error('Unexpected end of ZIP archive');
    offset += n;
  }
  return buf;
}

/**
 * Pure TypeScript zero-dependency ZIP writer streaming entries directly to an open file descriptor.
 * Compatible with Java ZipFile, Python zipfile, and standard unzip tools.
 */
export class ZipWriter {
  private readonly fd: number;
  private readonly records: WrittenRecord[] = [];
  private offset = 0;
  private finalized = false;

  constructor(fd: number) {
    this.fd = fd;
  }

  addEntry(name: string, data: Buffer, options: { compress?: boolean; mtime?: Date } = {}): void {
    if (this.finalized) throw new Error('ZIP archive already finalized');
    const nameBuf = Buffer.from(name, 'utf8');
    if (nameBuf.length > 0xffff) throw new Error('ZIP entry name too long');

    const compress = options.compress ?? true;
    const method = compress ? ZIP_DEFLATE : ZIP_STORE;
    const crc32 = computeCrc32(data);
    const payload = compress ? zlib.deflateRawSync(data, { level: 6 }) : data;
    const { dosTime, dosDate } = dateToDos(options.mtime ?? new Date());

    const needsZip64Size = data.length >= 0xffffffff || payload.length >= 0xffffffff;
    const extraBuf = needsZip64Size ? Buffer.alloc(20) : Buffer.alloc(0);
    if (needsZip64Size) {
      extraBuf.writeUInt16LE(0x0001, 0);
      extraBuf.writeUInt16LE(16, 2);
      extraBuf.writeBigUInt64LE(BigInt(data.length), 4);
      extraBuf.writeBigUInt64LE(BigInt(payload.length), 12);
    }

    const localHeaderOffset = this.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(SIG_LOCAL, 0);
    header.writeUInt16LE(needsZip64Size ? 45 : 20, 4);
    header.writeUInt16LE(FLAG_UTF8, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc32 >>> 0, 14);
    header.writeUInt32LE(needsZip64Size ? 0xffffffff : payload.length, 18);
    header.writeUInt32LE(needsZip64Size ? 0xffffffff : data.length, 22);
    header.writeUInt16LE(nameBuf.length, 26);
    header.writeUInt16LE(extraBuf.length, 28);

    writeAll(this.fd, header);
    writeAll(this.fd, nameBuf);
    if (extraBuf.length > 0) writeAll(this.fd, extraBuf);
    if (payload.length > 0) writeAll(this.fd, payload);

    this.offset += header.length + nameBuf.length + extraBuf.length + payload.length;
    this.records.push({
      nameBuf,
      method,
      dosTime,
      dosDate,
      crc32: crc32 >>> 0,
      compressedSize: payload.length,
      uncompressedSize: data.length,
      localHeaderOffset,
    });
  }

  finish(): void {
    if (this.finalized) return;
    this.finalized = true;

    const cdOffset = this.offset;
    let cdSize = 0;

    for (const rec of this.records) {
      const z64Fields: bigint[] = [];
      const needUncomp = rec.uncompressedSize >= 0xffffffff;
      const needComp = rec.compressedSize >= 0xffffffff;
      const needOffset = rec.localHeaderOffset >= 0xffffffff;
      if (needUncomp) z64Fields.push(BigInt(rec.uncompressedSize));
      if (needComp) z64Fields.push(BigInt(rec.compressedSize));
      if (needOffset) z64Fields.push(BigInt(rec.localHeaderOffset));

      const extraBuf = z64Fields.length > 0 ? Buffer.alloc(4 + z64Fields.length * 8) : Buffer.alloc(0);
      if (z64Fields.length > 0) {
        extraBuf.writeUInt16LE(0x0001, 0);
        extraBuf.writeUInt16LE(z64Fields.length * 8, 2);
        for (let i = 0; i < z64Fields.length; i++) {
          extraBuf.writeBigUInt64LE(z64Fields[i], 4 + i * 8);
        }
      }

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(SIG_CENTRAL, 0);
      cd.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
      cd.writeUInt16LE(z64Fields.length > 0 ? 45 : 20, 6);
      cd.writeUInt16LE(FLAG_UTF8, 8);
      cd.writeUInt16LE(rec.method, 10);
      cd.writeUInt16LE(rec.dosTime, 12);
      cd.writeUInt16LE(rec.dosDate, 14);
      cd.writeUInt32LE(rec.crc32, 16);
      cd.writeUInt32LE(needComp ? 0xffffffff : rec.compressedSize, 20);
      cd.writeUInt32LE(needUncomp ? 0xffffffff : rec.uncompressedSize, 24);
      cd.writeUInt16LE(rec.nameBuf.length, 28);
      cd.writeUInt16LE(extraBuf.length, 30);
      cd.writeUInt16LE(0, 32); // comment length
      cd.writeUInt16LE(0, 34); // disk number start
      cd.writeUInt16LE(0, 36); // internal attrs
      cd.writeUInt32LE(REGULAR_FILE_EXTERNAL_ATTR, 38);
      cd.writeUInt32LE(needOffset ? 0xffffffff : rec.localHeaderOffset, 42);

      writeAll(this.fd, cd);
      writeAll(this.fd, rec.nameBuf);
      if (extraBuf.length > 0) writeAll(this.fd, extraBuf);
      cdSize += cd.length + rec.nameBuf.length + extraBuf.length;
    }

    this.offset += cdSize;
    const needsZip64Eocd =
      this.records.length >= 0xffff || cdSize >= 0xffffffff || cdOffset >= 0xffffffff;

    if (needsZip64Eocd) {
      const z64EocdOffset = this.offset;
      const z64Eocd = Buffer.alloc(56);
      z64Eocd.writeUInt32LE(SIG_ZIP64_EOCD, 0);
      z64Eocd.writeBigUInt64LE(44n, 4);
      z64Eocd.writeUInt16LE((3 << 8) | 45, 12);
      z64Eocd.writeUInt16LE(45, 14);
      z64Eocd.writeUInt32LE(0, 16);
      z64Eocd.writeUInt32LE(0, 20);
      z64Eocd.writeBigUInt64LE(BigInt(this.records.length), 24);
      z64Eocd.writeBigUInt64LE(BigInt(this.records.length), 32);
      z64Eocd.writeBigUInt64LE(BigInt(cdSize), 40);
      z64Eocd.writeBigUInt64LE(BigInt(cdOffset), 48);
      writeAll(this.fd, z64Eocd);

      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(SIG_ZIP64_LOCATOR, 0);
      locator.writeUInt32LE(0, 4);
      locator.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
      locator.writeUInt32LE(1, 16);
      writeAll(this.fd, locator);
      this.offset += z64Eocd.length + locator.length;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(Math.min(this.records.length, 0xffff), 8);
    eocd.writeUInt16LE(Math.min(this.records.length, 0xffff), 10);
    eocd.writeUInt32LE(Math.min(cdSize, 0xffffffff), 12);
    eocd.writeUInt32LE(Math.min(cdOffset, 0xffffffff), 16);
    eocd.writeUInt16LE(0, 20);
    writeAll(this.fd, eocd);
    this.offset += eocd.length;
  }
}

export interface ZipEntryInfo {
  readonly name: string;
  readonly method: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly mtime: Date;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
}

/**
 * Pure TypeScript zero-dependency ZIP reader supporting STORE, DEFLATE, UTF-8 names,
 * Java ZipOutputStream data descriptors, and ZIP64 archives.
 */
export class ZipReader {
  private readonly fd: number;
  private readonly fileSize: number;
  readonly entries: readonly ZipEntryInfo[];
  private closed = false;

  private constructor(fd: number, fileSize: number, entries: ZipEntryInfo[]) {
    this.fd = fd;
    this.fileSize = fileSize;
    this.entries = entries;
  }

  static open(filePath: string): ZipReader {
    const lstat = fs.lstatSync(filePath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      throw new Error('ZIP path is not a regular file');
    }
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      const fileSize = stat.size;
      if (fileSize < 22) throw new Error('Invalid ZIP archive: too small');

      const searchLen = Math.min(fileSize, 65535 + 22);
      const tailStart = fileSize - searchLen;
      const tail = readExact(fd, searchLen, tailStart);

      let eocdRel = -1;
      for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === SIG_EOCD) {
          const commentLen = tail.readUInt16LE(i + 20);
          if (i + 22 + commentLen === tail.length) {
            eocdRel = i;
            break;
          }
        }
      }
      if (eocdRel < 0) throw new Error('Invalid ZIP archive: missing EOCD');

      const eocdPos = tailStart + eocdRel;
      const diskNum = tail.readUInt16LE(eocdRel + 4);
      const cdDisk = tail.readUInt16LE(eocdRel + 6);
      if (diskNum !== 0 || cdDisk !== 0) {
        throw new Error('Multi-disk ZIP archives are not supported');
      }

      let entryCount = tail.readUInt16LE(eocdRel + 10);
      let cdSize = tail.readUInt32LE(eocdRel + 12);
      let cdOffset = tail.readUInt32LE(eocdRel + 16);

      // Check for ZIP64 EOCD Locator immediately before EOCD.
      if (eocdPos >= 20) {
        const locator = readExact(fd, 20, eocdPos - 20);
        if (locator.readUInt32LE(0) === SIG_ZIP64_LOCATOR) {
          const z64Offset = Number(locator.readBigUInt64LE(8));
          if (z64Offset < 0 || z64Offset + 56 > fileSize) {
            throw new Error('Invalid ZIP64 EOCD offset');
          }
          const z64 = readExact(fd, 56, z64Offset);
          if (z64.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
            throw new Error('Invalid ZIP64 EOCD signature');
          }
          entryCount = Number(z64.readBigUInt64LE(32));
          cdSize = Number(z64.readBigUInt64LE(40));
          cdOffset = Number(z64.readBigUInt64LE(48));
        }
      }

      if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdPos) {
        throw new Error('Invalid ZIP central directory bounds');
      }

      const cdBuf = readExact(fd, cdSize, cdOffset);
      const entries: ZipEntryInfo[] = [];
      let pos = 0;

      for (let i = 0; i < entryCount; i++) {
        if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== SIG_CENTRAL) {
          throw new Error('Corrupt ZIP central directory entry');
        }
        const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
        const flags = cdBuf.readUInt16LE(pos + 8);
        const method = cdBuf.readUInt16LE(pos + 10);
        const dosTime = cdBuf.readUInt16LE(pos + 12);
        const dosDate = cdBuf.readUInt16LE(pos + 14);
        const crc32 = cdBuf.readUInt32LE(pos + 16);
        let compressedSize = cdBuf.readUInt32LE(pos + 20);
        let uncompressedSize = cdBuf.readUInt32LE(pos + 24);
        const nameLen = cdBuf.readUInt16LE(pos + 28);
        const extraLen = cdBuf.readUInt16LE(pos + 30);
        const commentLen = cdBuf.readUInt16LE(pos + 32);
        const externalAttr = cdBuf.readUInt32LE(pos + 38);
        let localHeaderOffset = cdBuf.readUInt32LE(pos + 42);

        const endOfEntry = pos + 46 + nameLen + extraLen + commentLen;
        if (endOfEntry > cdBuf.length) {
          throw new Error('Truncated ZIP central directory entry');
        }

        const nameBuf = cdBuf.subarray(pos + 46, pos + 46 + nameLen);
        const name = nameBuf.toString('utf8');
        const extra = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);

        // Parse ZIP64 extra field (0x0001) if needed.
        if (
          uncompressedSize === 0xffffffff ||
          compressedSize === 0xffffffff ||
          localHeaderOffset === 0xffffffff
        ) {
          let epos = 0;
          while (epos + 4 <= extra.length) {
            const headerId = extra.readUInt16LE(epos);
            const dataSize = extra.readUInt16LE(epos + 2);
            epos += 4;
            if (epos + dataSize > extra.length) break;
            if (headerId === 0x0001) {
              let fpos = epos;
              if (uncompressedSize === 0xffffffff) {
                if (fpos + 8 > epos + dataSize) throw new Error('Invalid ZIP64 extra');
                uncompressedSize = Number(extra.readBigUInt64LE(fpos));
                fpos += 8;
              }
              if (compressedSize === 0xffffffff) {
                if (fpos + 8 > epos + dataSize) throw new Error('Invalid ZIP64 extra');
                compressedSize = Number(extra.readBigUInt64LE(fpos));
                fpos += 8;
              }
              if (localHeaderOffset === 0xffffffff) {
                if (fpos + 8 > epos + dataSize) throw new Error('Invalid ZIP64 extra');
                localHeaderOffset = Number(extra.readBigUInt64LE(fpos));
                fpos += 8;
              }
              break;
            }
            epos += dataSize;
          }
        }

        const unixMode = (externalAttr >>> 16) & 0o170000;
        const isUnix = (versionMadeBy >>> 8) === 3;
        const isSymlink = isUnix && unixMode === 0o120000;
        const isDirectory = name.endsWith('/') || (isUnix && unixMode === 0o040000);

        entries.push({
          name,
          method,
          flags,
          crc32,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
          mtime: dosToDate(dosDate, dosTime),
          isDirectory,
          isSymlink,
        });
        pos = endOfEntry;
      }

      if (pos !== cdBuf.length) {
        throw new Error('Trailing data in ZIP central directory');
      }

      return new ZipReader(fd, fileSize, entries);
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
      throw err;
    }
  }

  getEntry(name: string): ZipEntryInfo | undefined {
    return this.entries.find((e) => e.name === name);
  }

  readEntry(entry: ZipEntryInfo, maxBytes?: number): Buffer {
    if (this.closed) throw new Error('ZIP reader closed');
    if ((entry.flags & FLAG_ENCRYPTED) !== 0) {
      throw new Error('Encrypted ZIP entries are not supported');
    }
    if (entry.method !== ZIP_STORE && entry.method !== ZIP_DEFLATE) {
      throw new Error(`Unsupported ZIP compression method: ${entry.method}`);
    }
    if (maxBytes !== undefined && entry.uncompressedSize > maxBytes) {
      throw new Error('ZIP entry exceeds maximum allowed size');
    }
    if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > this.fileSize) {
      throw new Error('Invalid local header offset');
    }

    const local = readExact(this.fd, 30, entry.localHeaderOffset);
    if (local.readUInt32LE(0) !== SIG_LOCAL) {
      throw new Error('Invalid ZIP local file header');
    }
    const localNameLen = local.readUInt16LE(26);
    const localExtraLen = local.readUInt16LE(28);
    const dataOffset = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + entry.compressedSize > this.fileSize) {
      throw new Error('ZIP entry data extends beyond end of archive');
    }

    const localName = readExact(this.fd, localNameLen, entry.localHeaderOffset + 30).toString('utf8');
    if (localName !== entry.name) {
      throw new Error('ZIP local header name does not match central directory');
    }

    const raw =
      entry.compressedSize === 0 ? Buffer.alloc(0) : readExact(this.fd, entry.compressedSize, dataOffset);

    let data: Buffer;
    if (entry.method === ZIP_STORE) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        throw new Error('Stored ZIP entry size mismatch');
      }
      data = raw;
    } else {
      data = zlib.inflateRawSync(raw, { maxOutputLength: entry.uncompressedSize });
    }

    if (data.length !== entry.uncompressedSize) {
      throw new Error('ZIP entry uncompressed size mismatch');
    }
    if (computeCrc32(data) !== entry.crc32) {
      throw new Error('ZIP entry CRC-32 mismatch');
    }
    return data;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    fs.closeSync(this.fd);
  }
}
