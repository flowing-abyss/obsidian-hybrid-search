import { kf8Chapters } from './book-kf8.js';
import { readerMarks } from './book-marks.js';
import { markupSection } from './book-markup.js';
import { mobiText } from './book-mobi-compression.js';
import { label, requireBook } from './book-text.js';
import type { BookSection, ExtractedBook } from './book.js';

function palmRecords(bytes: Buffer): Buffer[] {
  requireBook(bytes.toString('latin1', 60, 68) === 'BOOKMOBI', 'Invalid Palm database.');
  const count = bytes.readUInt16BE(76);
  const records: Buffer[] = [];
  let start = bytes.readUInt32BE(78);
  requireBook(start >= 78 + 8 * count);
  for (let i = 0; i < count; i++) {
    const end = i === count - 1 ? bytes.length : bytes.readUInt32BE(86 + i * 8);
    requireBook(start < end && end <= bytes.length, 'Invalid MOBI record directory.');
    records.push(bytes.subarray(start, end));
    start = end;
  }
  return records;
}

function readHeader(header: Buffer): number {
  requireBook(header.readUInt16BE(12) === 0, 'Encrypted MOBI document.');
  requireBook(header.toString('latin1', 16, 20) === 'MOBI', 'Invalid MOBI header.');
  const start = header.readUInt32BE(20) + 16;
  requireBook(start >= 132 && start <= header.length);
  if (!(header.readUInt32BE(128) & 64)) return 0;
  requireBook(header.toString('latin1', start, start + 4) === 'EXTH');
  const end = start + header.readUInt32BE(start + 4);
  requireBook(end <= header.length);
  let boundary = 0;
  let at = start + 12;
  for (let i = 0; i < header.readUInt32BE(start + 8); i++) {
    const type = header.readUInt32BE(at);
    const length = header.readUInt32BE(at + 4);
    requireBook(length >= 8 && at + length <= end);
    if (type === 121 && length === 12) boundary = header.readUInt32BE(at + 8);
    if (type === 122)
      requireBook(
        header.toString('latin1', at + 8, at + length) !== 'true',
        'Fixed-layout MOBI document.',
      );
    at += length;
  }
  return boundary === 0xffffffff || header.readUInt32BE(36) >= 8 ? 0 : boundary;
}

function mobiMarks(data: Buffer, records: Buffer[], lastText: number) {
  const marker = Buffer.from('urn:abyss-documents:reader\0');
  const eof = records.at(-1)?.toString('hex', 0, 5) === 'e98e0d0a';
  const slot = records.length - (eof ? 2 : 1);
  const payload = records[slot];
  if (slot <= lastText || !payload?.subarray(0, marker.length).equals(marker)) return;
  // Abyss disables reader state on resource/read-only databases, chained
  // directories and ambiguous owner records. Keep the publication searchable.
  if (
    data.readUInt16BE(32) & 3 ||
    data.readUInt32BE(52) ||
    data.readUInt32BE(56) ||
    data.readUInt32BE(72)
  )
    return;
  const owner = marker.subarray(0, -1);
  const ids = new Set<number>();
  for (const [i, record] of records.entries()) {
    if (i === slot) continue;
    if (record.subarray(0, owner.length).equals(owner)) return;
    ids.add(data.readUInt32BE(82 + 8 * i) & 0xffffff);
  }
  let id = 0xab0000;
  while (ids.has(id)) id++;
  if (data.readUInt32BE(82 + 8 * slot) === id) return readerMarks(payload.subarray(marker.length));
}

function* mobi6Chapters(raw: Buffer) {
  // MOBI6 filepos is a byte offset, including each preceding page break.
  let from = 0,
    start = 0;
  for (const match of raw.toString('latin1').matchAll(/<\s*(?:mbp:)?pagebreak[^>]*>/giu)) {
    yield { source: 'filepos:' + start, bytes: raw.subarray(from, match.index) };
    start = match.index;
    from = start + match[0].length;
  }
  yield { source: 'filepos:' + start, bytes: raw.subarray(from) };
}

export function mobiBook(data: Uint8Array): ExtractedBook {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const records = palmRecords(bytes);
  let base = 0;
  const record = (n: number) => {
    const raw = records[n + base];
    requireBook(raw, 'Missing MOBI record.');
    return raw;
  };
  base = readHeader(record(0));
  const header = record(0);
  if (base) readHeader(header);
  const encoding = header.readUInt32BE(28);
  requireBook(encoding === 65001 || encoding === 1252, 'Unsupported MOBI encoding.');
  const decoder = new TextDecoder(encoding === 65001 ? 'utf-8' : 'windows-1252', { fatal: true });
  const titleAt = header.readUInt32BE(84);
  const title = label(decoder.decode(header.subarray(titleAt, titleAt + header.readUInt32BE(88))));
  const raw = mobiText(record, header);
  const kf8 = header.readUInt32BE(36) >= 8;
  const chapters = kf8 ? kf8Chapters(record, header, raw) : mobi6Chapters(raw);
  const marks = mobiMarks(bytes, records, base + header.readUInt16BE(8));
  const sections: BookSection[] = [];
  for (const chapter of chapters) {
    const html = decoder.decode(chapter.bytes).replace(/\r\n?/gu, '\n');
    const { section } = markupSection(html, chapter.source, 'mobi', marks);
    if (section.text.trim()) sections.push(section);
    requireBook(sections.length <= 16384, 'Too many MOBI chapters.');
  }
  requireBook(sections.length, 'Missing MOBI chapters.');
  return { title: title || undefined, sections };
}
