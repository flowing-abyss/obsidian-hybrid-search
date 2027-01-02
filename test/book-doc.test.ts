import { expect, it } from 'vitest';
import { extractBook } from '../src/content/book.js';

// Tiny Word 97 compound document with two regular streams and a single Unicode piece.
function fixture(flags: number, property: number) {
  const data = Buffer.alloc(19 * 512);
  data.write('d0cf11e0a1b11ae1', 'hex');
  data.writeUInt16LE(3, 26);
  data.writeUInt16LE(0xfffe, 28);
  data.writeUInt16LE(9, 30);
  data.writeUInt16LE(6, 32);
  data.writeUInt32LE(1, 44);
  data.writeUInt32LE(1, 48);
  data.writeUInt32LE(4096, 56);
  data.fill(255, 80, 1024);
  const fat = data.subarray(512, 1024);
  fat.writeInt32LE(-3, 0);
  for (let i = 1; i <= 17; i++) fat.writeInt32LE(i % 8 === 1 ? -2 : i + 1, i * 4);
  const entry = (i: number, name: string, start: number) => {
    const header = data.subarray(1024 + 128 * i);
    header.write(name, 'utf16le');
    header.writeUInt16LE(2 * name.length + 2, 64);
    header[66] = i ? 2 : 5;
    header.writeInt32LE(-1, 68);
    header.writeInt32LE(i === 1 ? 2 : -1, 72);
    header.writeInt32LE(i ? -1 : 1, 76);
    header.writeInt32LE(start, 116);
    header.writeUInt32LE(i ? 4096 : 0, 120);
  };
  entry(0, 'Root Entry', -2);
  entry(1, 'WordDocument', 2);
  entry(2, '1Table', 10);
  const word = data.subarray(1536);
  const table = word.subarray(4096);
  const main = 'Журнал\rsecretвидно\x07время\x07\x07\x13HYPERLINK ignored\x14ссылка\x15\r';
  const notes = '\x02 Сноска\r';
  word.writeUInt16LE(0xa5ec, 0);
  word.writeUInt16LE(0xc1, 2);
  word.writeUInt16LE(flags | 0x200, 10);
  word.writeUInt32LE(main.length, 76);
  word.writeUInt32LE(notes.length, 80);
  word.writeUInt32LE(21, 0x1a6);
  word.writeUInt32LE(32, 0xfa);
  word.writeUInt32LE(12, 0xfe);
  word.write(main + notes, 1024, 'utf16le');
  table[0] = 2;
  table.writeUInt32LE(16, 1);
  table.writeUInt32LE(main.length + notes.length, 9);
  table.writeUInt32LE(1024, 15);
  table.writeUInt32LE(4, 40);
  const page = word.subarray(2048);
  page.writeUInt32LE(1024 + 2 * main.indexOf('secret'), 0);
  page.writeUInt32LE(1024 + 2 * main.indexOf('видно'), 4);
  page[8] = 16;
  page[32] = 3;
  page.writeUInt16LE(property, 33);
  page[35] = 1;
  page[511] = 1;
  return data;
}

it.each([0x083c, 0x0800])(
  'projects DOC tables, field results and footnotes without property %i text',
  async (property) => {
    const data = fixture(0, property);
    const original = Buffer.from(data);
    const result = await extractBook(data, 'doc', new AbortController().signal);
    expect(result.sections[0]?.text).toBe('Журнал\nвидно\tвремя\nссылка\nСноска');
    expect(data.equals(original)).toBe(true);
  },
);

it('rejects encrypted DOC', async () => {
  await expect(
    extractBook(fixture(0x100, 0x0800), 'doc', new AbortController().signal),
  ).rejects.toThrow(/encrypt/iu);
});

it('preserves the input when a Word stream fits into one 4 KiB OLE sector', async () => {
  const small = fixture(0, 0x083c);
  const bytes = Buffer.alloc(5 * 4096);
  small.copy(bytes, 0, 0, 512);
  bytes.writeUInt16LE(4, 26);
  bytes.writeUInt16LE(12, 30);
  bytes.writeUInt32LE(1, 40);
  bytes.fill(255, 4096, 8192);
  bytes.writeInt32LE(-3, 4096);
  for (const index of [1, 2, 3]) bytes.writeInt32LE(-2, 4096 + 4 * index);
  small.copy(bytes, 8192, 1024, 1536);
  bytes.writeUInt32LE(3, 8192 + 256 + 116);
  small.copy(bytes, 3 * 4096, 1536);
  const original = Buffer.from(bytes);
  const result = await extractBook(bytes, 'doc', new AbortController().signal);
  expect(result.sections[0]?.text).not.toContain('secret');
  expect(bytes.equals(original)).toBe(true);
});
