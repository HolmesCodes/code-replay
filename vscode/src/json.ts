import type { Fields } from './metadata';

const HEX = '0123456789abcdef';

function escapeHex4(code: number): string {
  return (
    '\\u' +
    HEX[(code >>> 12) & 0xf] +
    HEX[(code >>> 8) & 0xf] +
    HEX[(code >>> 4) & 0xf] +
    HEX[code & 0xf]
  );
}

function quoteString(value: string, out: string[]): void {
  out.push('"');
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    let escaped: string | null = null;
    if (c === 0x22) {
      escaped = '\\"';
    } else if (c === 0x5c) {
      escaped = '\\\\';
    } else if (c === 0x0a) {
      escaped = '\\n';
    } else if (c === 0x0d) {
      escaped = '\\r';
    } else if (c === 0x09) {
      escaped = '\\t';
    } else if (c < 0x20 || (c >= 0xd800 && c <= 0xdfff)) {
      // A UTF-16 context boundary can split a surrogate pair. Preserve each code unit.
      escaped = escapeHex4(c);
    }
    if (escaped !== null) {
      if (i > start) out.push(value.slice(start, i));
      out.push(escaped);
      start = i + 1;
    }
  }
  if (start < value.length) {
    out.push(value.slice(start));
  }
  out.push('"');
}

function writeValue(value: unknown, out: string[]): void {
  if (value === null || value === undefined) {
    out.push('null');
    return;
  }
  const kind = typeof value;
  if (kind === 'string') {
    quoteString(value as string, out);
    return;
  }
  if (kind === 'number') {
    out.push(Number.isFinite(value as number) ? String(value) : 'null');
    return;
  }
  if (kind === 'boolean') {
    out.push((value as boolean) ? 'true' : 'false');
    return;
  }
  if (kind === 'bigint') {
    out.push((value as bigint).toString());
    return;
  }
  if (Array.isArray(value)) {
    out.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i !== 0) out.push(',');
      writeValue(value[i], out);
    }
    out.push(']');
    return;
  }
  if (value instanceof Map) {
    out.push('{');
    let first = true;
    for (const [k, v] of value.entries()) {
      if (typeof k !== 'string') {
        throw new Error('Unsupported recorder field key type');
      }
      if (v === undefined) continue;
      if (!first) out.push(',');
      first = false;
      quoteString(k, out);
      out.push(':');
      writeValue(v, out);
    }
    out.push('}');
    return;
  }
  if (kind === 'object') {
    out.push('{');
    let first = true;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (!first) out.push(',');
      first = false;
      quoteString(k, out);
      out.push(':');
      writeValue(v, out);
    }
    out.push('}');
    return;
  }
  throw new Error('Unsupported recorder field type');
}

export function serializeEvent(event: Fields): string {
  const out: string[] = [];
  writeValue(event, out);
  return out.join('');
}

export function serializeBatch(events: Fields[]): string {
  const out: string[] = [];
  for (const event of events) {
    writeValue(event, out);
    out.push('\n');
  }
  return out.join('');
}
