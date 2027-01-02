import { requireBook } from './book-text.js';

type RecordAt = (index: number) => Buffer;

function trimTrailer(bytes: Buffer, flags: number): Buffer {
  let end = bytes.length;
  for (let mask = flags >>> 1; mask; mask >>>= 1) {
    if (!(mask & 1)) continue;
    let length = 0;
    for (const digit of bytes.subarray(Math.max(0, end - 4), end)) {
      if (digit & 128) length = 0;
      length = length * 128 + (digit & 127);
    }
    requireBook(length > 0 && length <= end, 'Invalid MOBI record trailer.');
    end -= length;
  }
  if (flags & 1) end -= (bytes.readUInt8(end - 1) & 3) + 1;
  requireBook(end >= 0);
  return bytes.subarray(0, end);
}

function palmDoc(data: Buffer, out: Buffer, at: number): number {
  const start = at;
  for (let p = 0; p < data.length; p++) {
    const code = data.readUInt8(p);
    if (code >= 1 && code <= 8) {
      requireBook(p + code < data.length);
      out.set(data.subarray(p + 1, p + 1 + code), at);
      at += code;
      p += code;
    } else if (code < 128) out.writeUInt8(code, at++);
    else if (code < 192) {
      const ref = (code - 128) * 256 + data.readUInt8(++p);
      const distance = ref >>> 3;
      requireBook(distance > 0 && distance <= at - start, 'Invalid PalmDOC distance.');
      for (let i = 0; i < 3 + (ref & 7); i++) {
        out.writeUInt8(out.readUInt8(at - distance), at);
        at++;
      }
    } else {
      out.writeUInt8(32, at++);
      out.writeUInt8(code - 128, at++);
    }
  }
  return at;
}

interface Phrase {
  bytes: Buffer;
  literal: boolean;
}

function dictionary(record: RecordAt, start: number, count: number): Phrase[] {
  const phrases: Phrase[] = [];
  for (let i = 1; i < count; i++) {
    const block = record(start + i);
    requireBook(block.toString('ascii', 0, 4) === 'CDIC');
    const data = block.subarray(block.readUInt32BE(4));
    const size = Math.min(2 ** block.readUInt32BE(12), block.readUInt32BE(8) - phrases.length);
    requireBook(size >= 0 && size * 2 <= data.length && size + phrases.length <= 262144);
    for (let n = 0; n < size; n++) {
      const offset = data.readUInt16BE(2 * n);
      const length = data.readUInt16BE(offset);
      const end = offset + 2 + (length & 0x7fff);
      requireBook(end <= data.length);
      phrases.push({ bytes: data.subarray(offset + 2, end), literal: !!(length & 0x8000) });
    }
  }
  return phrases;
}

// Expand directly into a fixed output buffer. Limit recursion and total work
// separately since a malformed dictionary can contain cycles or empty phrases.
function huffman(record: RecordAt, header: Buffer, out: Buffer) {
  const start = header.readUInt32BE(112);
  const table = record(start);
  requireBook(table.toString('ascii', 0, 4) === 'HUFF');
  const fast = table.readUInt32BE(8);
  const slow = table.readUInt32BE(12);
  const phrases = dictionary(record, start, header.readUInt32BE(116));
  let budget = 2 * out.length + 65536;
  function expand(bytes: Buffer, at: number, depth = 0): number {
    requireBook(depth < 32, 'Invalid MOBI dictionary nesting.');
    for (let bit = 0; bit < bytes.length * 8;) {
      requireBook(--budget >= 0, 'MOBI expansion limit exceeded.');
      const p = bit >>> 3;
      const shift = bit & 7;
      let bits = 0;
      for (let j = 0; j < 4; j++) bits = (bits << 8) | (bytes[p + j] ?? 0);
      bits = ((bits << shift) | ((bytes[p + 4] ?? 0) >>> (8 - shift))) >>> 0;
      const prefix = table.readUInt32BE(fast + 4 * (bits >>> 24));
      let width = prefix & 31;
      requireBook(width);
      let max = prefix >>> 8;
      if (!(prefix & 128)) {
        while (bits >>> (32 - width) < table.readUInt32BE(slow + 8 * (width - 1)))
          requireBook(++width <= 32);
        max = table.readUInt32BE(slow + 8 * (width - 1) + 4);
      }
      bit += width;
      if (bit > bytes.length * 8) break;
      const phrase = phrases[max - (bits >>> (32 - width))];
      requireBook(phrase, 'Invalid MOBI dictionary index.');
      if (phrase.literal) {
        out.set(phrase.bytes, at);
        at += phrase.bytes.length;
      } else at = expand(phrase.bytes, at, depth + 1);
    }
    return at;
  }
  return expand;
}

export function mobiText(record: RecordAt, header: Buffer): Buffer {
  const compression = header.readUInt16BE(0);
  const length = header.readUInt32BE(4);
  const count = header.readUInt16BE(8);
  const flags = header.readUInt32BE(20) >= 228 ? header.readUInt32BE(240) : 0;
  requireBook(length <= 32 * 1024 * 1024 && count > 0, 'Invalid MOBI text length.');
  requireBook([1, 2, 17480].includes(compression), 'Unsupported MOBI compression.');
  const out = Buffer.alloc(length);
  const expand = compression === 17480 ? huffman(record, header, out) : undefined;
  let at = 0;
  for (let i = 1; i <= count; i++) {
    const bytes = trimTrailer(record(i), flags);
    if (expand) at = expand(bytes, at);
    else if (compression === 2) at = palmDoc(bytes, out, at);
    else {
      out.set(bytes, at);
      at += bytes.length;
    }
  }
  requireBook(at === length, 'Truncated MOBI text.');
  return out;
}
