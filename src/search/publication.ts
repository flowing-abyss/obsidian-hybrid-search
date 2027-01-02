import { createHash } from 'node:crypto';
import type { BookSection, ExtractedBook } from '../content/book.js';
import {
  bookLimit,
  bookVersion,
  parsePublication,
  projectSection,
} from '../content/publication.js';
import { extension, type DocumentWindow } from '../contracts/documents.js';
import { config } from '../runtime/config.js';
import { digest, readDependencies, restore } from '../storage/document-text.js';
import { pdfPage, type PageRow } from '../storage/pdf-queries.js';
import { createNoteSourceReader } from '../vault/note-source.js';

// One cold parse at a time. Never reuse a path without its index identity
// and current device/inode/size/mtime/ctime fingerprint.
const books = new Map<string, { book: ExtractedBook; size: number }>();
// File identity is rechecked on every request. Avoid rehashing a whole
// verified chapter for each scroll window while its cached parse is live.
const verified = new WeakMap<BookSection, string>();
let retained = 0;
let reading = Promise.resolve();
function changed(): never {
  throw new Error('Document changed or unavailable. Run ohs reindex.');
}
async function load(path: string, version: string) {
  const files = createNoteSourceReader(config.vaultPath);
  const fingerprint = files.fingerprint(path);
  if (!fingerprint) changed();
  const key = JSON.stringify([config.vaultPath, path, version, fingerprint]);
  let entry = books.get(key);
  if (!entry) {
    const bytes = await files.binary(path, bookLimit);
    if (!bytes || bookVersion + ':' + createHash('sha256').update(bytes).digest('hex') !== version)
      changed();
    const book = await parsePublication(bytes, extension(path)!, new AbortController().signal);
    const size = book.sections.reduce(
      (n, s) =>
        n +
        s.text.length +
        (s.breaks?.length ?? 0) * 4 +
        (s.marks ?? []).reduce((a, m) => a + m.comment.length + m.exact.length + 256, 0),
      0,
    );
    entry = { book, size };
    while (books.size && (books.size >= 32 || retained + size > 32 * 1024 * 1024)) {
      const oldest = books.keys().next().value!;
      retained -= books.get(oldest)!.size;
      books.delete(oldest);
    }
    retained += size;
  } else books.delete(key);
  books.set(key, entry);
  if (files.fingerprint(path) !== fingerprint) changed();
  readDependencies()?.set(path, fingerprint);
  return entry.book;
}

export function readPublicationSection(path: string, row: PageRow) {
  const job = reading.then(async () => {
    const book = await load(path, row.source);
    const section = book.sections[row.page - 1];
    if (!section) changed();
    if (!row.parts && !section.marks?.length && verified.get(section) === row.hash)
      return { text: section.text, section };
    const raw = projectSection(section);
    const text = restore(raw.text, row.parts);
    if (digest(text) !== row.hash) changed();
    if (!row.parts && !section.marks?.length) verified.set(section, row.hash);
    const projected: BookSection = row.parts
      ? { source: section.source, heading: '', text }
      : section;
    return { text, section: projected };
  });
  reading = job.then(
    () => {},
    () => {},
  );
  return job;
}

export async function windowText(path: string, window: DocumentWindow) {
  const row = pdfPage(path, window.section + 1);
  if (!row || row.version !== window.version) changed();
  const { section } = await readPublicationSection(path, row);
  const { text } = section;
  if (window.start > text.length)
    throw new Error('Window starts after the end of the document section.');
  let start = window.start;
  if (start && text.codePointAt(start - 1)! > 0xffff) start--;
  let end = Math.min(text.length, start + window.length);
  if (text.codePointAt(end - 1)! > 0xffff) end--;
  return {
    snippet: text.slice(start, end),
    window: { section: window.section, start, total: text.length, version: window.version },
  };
}
