import { CompoundFile } from '@mdgate/containers';
import { requireBook } from './book-text.js';
import type { ExtractedBook } from './book.js';

const maxCharacters = 32 * 1024 * 1024;

function stream(ole: CompoundFile, name: string): Buffer {
  const data = ole.readStream(name);
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function part(word: Buffer, table: Buffer, offset: number): Buffer {
  const start = word.readUInt32LE(offset);
  const length = word.readUInt32LE(offset + 4);
  requireBook(start + length <= table.length, 'Truncated DOC table.');
  return table.subarray(start, start + length);
}

// MS-DOC 2.6.1. Removed revisions, field and character hiding, web-hidden runs.
const hidden = new Set([0x0800, 0x0802, 0x0811, 0x083c]);
const widths = [1, 1, 2, 4, 2, 2, 0, 3];

function excluded(properties: Buffer): boolean {
  for (let p = 0; p < properties.length;) {
    const code = properties.readUInt16LE(p);
    p += 2;
    if (hidden.has(code) && properties.readUInt8(p) & 1) return true;
    const width = widths[code >>> 13];
    p += width || 1 + properties.readUInt8(p);
  }
  return false;
}

// Character formatting pages address bytes in the original WordDocument stream,
// before Unicode/ANSI pieces are put back into logical reading order.
function removeHidden(word: Buffer, table: Buffer): void {
  const index = part(word, table, 0xfa);
  if (!index.length) return;
  const count = (index.length - 4) / 8;
  requireBook(Number.isInteger(count) && count <= word.length / 512);
  let remaining = word.length;
  for (let i = 0; i < count; i++) {
    const block = index.readUInt32LE((count + 1 + i) * 4) * 512;
    const page = word.subarray(block, block + 512);
    const runs = page.readUInt8(511);
    for (let n = 0; n < runs; n++) {
      const pointer = 2 * page.readUInt8((runs + 1) * 4 + n);
      if (!pointer) continue;
      const props = page.subarray(pointer + 1, pointer + 1 + page.readUInt8(pointer));
      if (!excluded(props)) continue;
      const start = page.readUInt32LE(n * 4);
      const end = page.readUInt32LE((n + 1) * 4);
      remaining -= end - start;
      requireBook(start <= end && end <= word.length && remaining >= 0);
      word.fill(0, start, end);
    }
  }
}

function pieces(word: Buffer, table: Buffer): string {
  const clx = part(word, table, 0x1a2);
  let p = 0;
  const modifiers: boolean[] = [];
  while (clx[p] === 1) {
    const length = clx.readUInt16LE(p + 1);
    p += 3;
    modifiers.push(excluded(clx.subarray(p, p + length)));
    p += length;
  }
  requireBook(clx[p] === 2, 'Missing DOC piece table.');
  const count = (clx.readUInt32LE(p + 1) - 4) / 12;
  p += 5;
  requireBook(Number.isInteger(count) && count > 0 && p + 4 + 12 * count <= clx.length);
  const decoder = new TextDecoder('windows-1252');
  const parts: string[] = [];
  let cp = 0;
  for (let i = 0; i < count; i++) {
    const end = clx.readUInt32LE(p + 4 * (i + 1));
    requireBook(end >= cp && end <= maxCharacters, 'Invalid DOC text length.');
    const at = p + 4 * (count + 1) + 8 * i;
    const encoded = clx.readUInt32LE(at + 2);
    const property = clx.readUInt16LE(at + 6);
    const skip =
      property & 1
        ? modifiers[property >>> 1]
        : property & 0x100 && [0x41, 0x43, 0x50, 0x5c].includes((property >>> 1) & 0x7f);
    const compressed = (encoded & 0x40000000) !== 0;
    const start = compressed ? (encoded & 0x3fffffff) >>> 1 : encoded;
    const stop = start + (end - cp) * (compressed ? 1 : 2);
    requireBook(stop <= word.length, 'Truncated DOC text.');
    if (skip) parts.push('\0'.repeat(end - cp));
    else if (compressed) parts.push(decoder.decode(word.subarray(start, stop)));
    else parts.push(word.toString('utf16le', start, stop));
    cp = end;
  }
  return parts.join('');
}

// Consume field instructions but keep their cached visible results. Consecutive
// cell marks terminate a row. Other controls include note and object anchors.
function visible(raw: string): string {
  const instructions: boolean[] = [];
  let text = '',
    start = 0,
    hiddenLevels = 0;
  for (const match of raw.matchAll(/\p{Cc}/gu)) {
    const at = match.index;
    if (!hiddenLevels) text += raw.slice(start, at);
    const code = raw.charCodeAt(at);
    if (code === 19) {
      instructions.push(true);
      hiddenLevels++;
    } else if (code === 20 && instructions.at(-1)) {
      instructions[instructions.length - 1] = false;
      hiddenLevels--;
    } else if (code === 21) {
      if (instructions.pop()) hiddenLevels--;
    } else if (!hiddenLevels) {
      if (code === 7)
        text += raw.charCodeAt(at + 1) === 7 ? '' : raw.charCodeAt(at - 1) === 7 ? '\n' : '\t';
      else if (code === 9) text += '\t';
      else if (code >= 10 && code <= 14) text += '\n';
    }
    start = at + 1;
  }
  if (!hiddenLevels) text += raw.slice(start);
  return text.trim();
}

export function docBook(data: Uint8Array): ExtractedBook {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  requireBook(
    bytes.length >= 512 && bytes.readUInt16LE(32) === 6 && bytes.readUInt32LE(56) === 4096,
    'Invalid DOC sector layout.',
  );
  const sector = 2 ** bytes.readUInt16LE(30);
  const sectors = Math.ceil(data.length / sector);
  const fat = bytes.readUInt32LE(44);
  requireBook(
    fat > 0 && fat <= Math.ceil((4 * sectors) / sector) + 1 && bytes.readUInt32LE(72) <= fat,
    'Invalid DOC allocation table.',
  );
  const ole = CompoundFile.open(data);
  let word = stream(ole, 'WordDocument');
  // Single-sector OLE streams can be views of the original file. Redact
  // hidden characters on a private buffer before decoding those pieces.
  if (word.buffer === data.buffer) word = Buffer.from(word);
  requireBook(
    word.readUInt16LE(0) === 0xa5ec && word.readUInt16LE(2) >= 0xc1,
    'Unsupported Word version.',
  );
  const flags = word.readUInt16LE(10);
  requireBook(!(flags & 0x8100), 'Encrypted Word document.');
  const table = stream(ole, flags & 0x200 ? '1Table' : '0Table');
  removeHidden(word, table);
  const raw = pieces(word, table);
  // FibRgLw97 stores the lengths of main text, footnotes, headers, macros,
  // annotations, and endnotes in that order. Never index the other subdocuments.
  const blocks: string[] = [];
  let position = 0;
  for (let i = 0; i < 6; i++) {
    const end = position + word.readUInt32LE(76 + 4 * i);
    requireBook(end <= raw.length, 'Invalid DOC story lengths.');
    if ([0, 1, 5].includes(i)) blocks.push(visible(raw.slice(position, end)));
    position = end;
  }
  return { sections: [{ source: 'body', heading: '', text: blocks.filter(Boolean).join('\n') }] };
}
