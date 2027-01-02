import { expect, it } from 'vitest';
import { extractBook } from '../src/content/book.js';

const signal = new AbortController().signal;
function database(...records: Buffer[]): Buffer {
  const directory = Buffer.alloc(80 + 8 * records.length);
  directory.write('BOOKMOBI', 60);
  directory.writeUInt16BE(records.length, 76);
  let offset = directory.length;
  records.forEach((record, i) => {
    directory.writeUInt32BE(offset, 78 + i * 8);
    directory.writeUInt32BE(i + 1, 82 + i * 8);
    offset += record.length;
  });
  return Buffer.concat([directory, ...records]);
}

function header(size: number, compression = 1): Buffer {
  const h = Buffer.alloc(272);
  h.writeUInt16BE(compression, 0);
  h.writeUInt32BE(size, 4);
  h.writeUInt16BE(1, 8);
  h.writeUInt16BE(4096, 10);
  h.write('MOBI', 16);
  h.writeUInt32BE(256, 20);
  h.writeUInt32BE(65001, 28);
  h.writeUInt32BE(6, 36);
  return h;
}

it.each(['mobi', 'prc'])('uses byte file positions across Unicode %s page breaks', async (ext) => {
  const first = '<p>Книга</p>';
  const raw = Buffer.from(first + '<mbp:pagebreak/><p>снова</p><form>hidden</form>');
  const result = await extractBook(database(header(raw.length), raw), ext, signal);
  expect(result.sections).toMatchObject([
    { source: 'filepos:0', text: 'Книга' },
    { source: 'filepos:' + Buffer.byteLength(first), text: 'снова' },
  ]);
});

it('bounds PalmDOC backreferences and removes record trailers', async () => {
  const raw = Buffer.from([97, 98, 99, 128, 24, 193, 2, 208, 175, 0, 0x81]);
  const h = header(10, 2);
  h.writeUInt32BE(3, 240);
  expect((await extractBook(database(h, raw), 'mobi', signal)).sections[0]?.text).toBe('abcabc AЯ');
  await expect(
    extractBook(database(header(2, 2), Buffer.from([128, 24])), 'prc', signal),
  ).rejects.toThrow();
});

it('rejects encrypted, truncated or excessive documents before decoding', async () => {
  const encrypted = header(1);
  encrypted.writeUInt16BE(2, 12);
  await expect(extractBook(database(encrypted, Buffer.from('x')), 'mobi', signal)).rejects.toThrow(
    /encrypt/iu,
  );
  await expect(
    extractBook(database(header(0xffffffff), Buffer.from('x')), 'azw3', signal),
  ).rejects.toThrow();
  await expect(
    extractBook(database(header(8), Buffer.from('x')), 'mobi', signal),
  ).rejects.toThrow();
});

function index(tags: number[], row: number[]): Buffer[] {
  const meta = Buffer.alloc(68 + tags.length);
  meta.write('INDX');
  meta.writeUInt32BE(56, 4);
  meta.writeUInt32BE(1, 24);
  meta.write('TAGX', 56);
  meta.writeUInt32BE(12 + tags.length, 60);
  meta.writeUInt32BE(1, 64);
  meta.set(tags, 68);
  const data = Buffer.alloc(62 + row.length);
  data.write('INDX');
  data.writeUInt32BE(56 + row.length, 20);
  data.writeUInt32BE(1, 24);
  data.set(row, 56);
  data.write('IDXT', 56 + row.length);
  data.writeUInt16BE(56, data.length - 2);
  return [meta, data];
}

it('reconstructs KF8 fragments inside skeletons before extracting text', async () => {
  const root = '<html><body></body></html>';
  const fragment = '<p>🧭</p>';
  const raw = Buffer.from(root + fragment);
  const h = header(raw.length);
  h.writeUInt32BE(8, 36);
  h.writeUInt32BE(2, 248);
  h.writeUInt32BE(4, 252);
  const fragments = index([6, 2, 1, 0], [2, 49, 50, 1, 128, 128 + Buffer.byteLength(fragment)]);
  const skeletons = index([1, 1, 1, 0, 6, 2, 2, 0], [1, 48, 3, 129, 128, 128 + root.length]);
  const book = database(h, raw, ...fragments, ...skeletons);
  const result = await extractBook(book, 'azw3', signal);
  expect(result.sections).toMatchObject([{ source: 'skel:0', text: '🧭' }]);
});

it('resolves HUFF/CDIC phrases and rejects dictionary cycles', async () => {
  const h = header(4, 17480);
  h.writeUInt32BE(2, 112);
  h.writeUInt32BE(2, 116);
  const huff = Buffer.alloc(1040);
  huff.write('HUFF');
  huff.writeUInt32BE(16, 8);
  huff.writeUInt32BE(0x88, 16);
  const dict = Buffer.alloc(24);
  dict.write('CDIC');
  dict.writeUInt32BE(16, 4);
  dict.writeUInt32BE(1, 8);
  dict.writeUInt32BE(0, 12);
  dict.writeUInt16BE(2, 16);
  dict.writeUInt16BE(0x8004, 18);
  dict.write('book', 20);
  const read = () => extractBook(database(h, Buffer.from([0]), huff, dict), 'mobi', signal);
  expect((await read()).sections[0]?.text).toBe('book');
  dict.writeUInt16BE(1, 18);
  dict[20] = 0;
  await expect(read()).rejects.toThrow(/nesting/iu);
});

it('indexes only the unique reader record, including edits and removal before the EOF record', async () => {
  const story = Buffer.from('<p>North</p>');
  const h = header(story.length);
  h.writeUInt32BE(0xffffffff, 108);
  const mark = {
    id: '39aa35dd-2d38-4398-88b6-6b4658405685',
    source: 'filepos:0',
    start: 0,
    end: 5,
    exact: 'North',
    prefix: '',
    suffix: '',
    created: '2027-01-01T10:00:00.000Z',
    color: '#aabbcc',
  };
  const read = async (comment: string | null, duplicate = false) => {
    const json = JSON.stringify({
      version: 1,
      position: null,
      marks: comment ? [{ ...mark, comment }] : [],
    });
    const extra = Buffer.from('urn:abyss-documents:reader\0' + json);
    const book = database(
      h,
      story,
      ...(duplicate ? [extra] : []),
      extra,
      Buffer.from('e98e0d0a', 'hex'),
    );
    book.writeUInt32BE(0xab0000, 82 + 8 * (duplicate ? 3 : 2));
    return (await extractBook(book, 'prc', signal)).sections[0]?.marks;
  };
  expect(await read('note')).toMatchObject([{ id: mark.id, exact: 'North', comment: 'note' }]);
  expect(await read('changed')).toMatchObject([{ id: mark.id, comment: 'changed' }]);
  expect(await read(null)).toBeUndefined();
  expect(await read('private', true)).toBeUndefined();
});

it('reads the active combo rendition and rejects encryption in its second header', async () => {
  const first = Buffer.concat([header(3), Buffer.alloc(24)]);
  first.writeUInt32BE(64, 128);
  first.write('EXTH', 272);
  first.writeUInt32BE(24, 276);
  first.writeUInt32BE(1, 280);
  first.writeUInt32BE(121, 284);
  first.writeUInt32BE(12, 288);
  first.writeUInt32BE(3, 292);
  const second = header(3);
  const read = () =>
    extractBook(
      database(first, Buffer.from('old'), Buffer.from('BOUNDARY'), second, Buffer.from('new')),
      'mobi',
      signal,
    );
  expect((await read()).sections[0]?.text).toBe('new');
  second.writeUInt16BE(2, 12);
  await expect(read()).rejects.toThrow(/encrypt/iu);
});
