import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { BookSection } from '../content/book.js';
import type { PdfMark } from '../content/document.js';
import { extractPdf, pdfLimit, pdfVersion } from '../content/pdf.js';
import { isBook, type PassageTarget } from '../contracts/documents.js';
import { config } from '../runtime/config.js';
import { digest, readDependencies, restore } from '../storage/document-text.js';
import { pdfPage, rankedPages, type PageRow } from '../storage/pdf-queries.js';
import { renderMatch } from '../storage/snippets.js';
import { createNoteSourceReader } from '../vault/note-source.js';
import { readPublicationSection } from './publication.js';
import { measureSearchStage, measureSearchStageSync } from './search-profile.js';
import { literals, safeRange, semanticRange, targetFor } from './target.js';

const cache = new Map<string, string>();
let units = 0;
function remember(key: string, text: string) {
  if (cache.has(key)) {
    units -= cache.get(key)!.length;
    cache.delete(key);
  }
  while (cache.size >= 128 || units + text.length > 2_097_152) {
    const first = cache.keys().next().value;
    if (!first) return;
    units -= cache.get(first)!.length;
    cache.delete(first);
  }
  cache.set(key, text);
  units += text.length;
}

// Serialize cold reads so simultaneous queries cannot multiply the binary
// and WASM allocation budgets. Queued requests recheck the verified cache.
const verified = new Set<string>();
let reading = Promise.resolve();
function readPage(path: string, row: PageRow, explicit: boolean, preview = true) {
  const files = createNoteSourceReader(config.vaultPath);
  const job = reading.then(async () => {
    const fingerprint = files.fingerprint(path);
    if (!fingerprint) return;
    const sourceKey = JSON.stringify([config.vaultPath, path, fingerprint, row.source]);
    const key = JSON.stringify([
      config.vaultPath,
      path,
      fingerprint,
      row.source,
      row.page,
      row.hash,
    ]);
    let text = cache.get(key);
    if (text === undefined || (explicit && row.ocr && text.length !== row.end - row.start)) {
      const load = () =>
        measureSearchStage('pdfReadAndHash', async () => {
          const data = await files.binary(path, pdfLimit);
          if (
            !data ||
            row.source !== pdfVersion + ':' + createHash('sha256').update(data).digest('hex')
          )
            throw new Error('PDF changed since indexing');
          return data;
        });
      if (preview && row.ocr && row.recognized) {
        if (!verified.has(sourceKey)) await load();
        text = inflateRawSync(row.recognized, { maxOutputLength: 1_048_576 }).toString('utf8');
        if (digest(text) !== row.hash) return;
      } else if (!preview || (row.ocr && !explicit)) {
        if (!verified.has(sourceKey)) await load();
        text = row.excerpt.slice(row.start, row.end);
      } else {
        const source = {
          key: sourceKey,
          load,
        };
        const result = await measureSearchStage('pdfPage', () =>
          extractPdf(source, new AbortController().signal, row.page, !!row.ocr),
        );
        text = restore(result.pages[0]!.text, row.parts);
        if (digest(text) !== row.hash) return;
      }
      if (files.fingerprint(path) !== fingerprint) return;
      if (verified.size >= 128) verified.delete(verified.values().next().value!);
      verified.add(sourceKey);
      if (!preview) {
        readDependencies()?.set(path, fingerprint);
        return '';
      }
      remember(key, text);
    }
    readDependencies()?.set(path, fingerprint);
    return text;
  });
  reading = job.then(
    () => {},
    () => {},
  );
  return job;
}

export async function readPdf(path: string, page: number) {
  const row = pdfPage(path, page);
  if (!row)
    throw new Error(`No indexed PDF page ${page} for ${path}. Check the page and run ohs reindex.`);
  const text = await readPage(path, row, true);
  if (text === undefined) throw new Error(`PDF changed or unavailable: ${path}. Run ohs reindex.`);
  if (row.unreadable && !text.trim())
    throw new Error(
      `No readable text on PDF page ${page} of ${path}. Check local OCR and reindex the file with --force.`,
    );
  return text;
}

export async function readSection(
  path: string,
  row: PageRow,
  preview = true,
): Promise<{ text: string; section?: BookSection } | undefined> {
  if (isBook(path)) return readPublicationSection(path, row);
  const text = await readPage(path, row, false, preview);
  if (text !== undefined) return { text };
}

interface Candidate {
  passage?: PassageTarget;
  annotation?: string;
  path: string;
  snippet: string;
  hit?: { heading: number; start: number; end: number; offset: number };
  chunkText?: string;
  page?: number;
  pages?: number[];
  pdfQuery?: { input: string; expression: string; verbatim: boolean };
  vectorPage?: { input?: string; page: number; start: number; end: number };
}

export async function resolveEvidence(hit: Candidate, preview = true, pinned?: number) {
  if (hit.page || hit.passage) return;
  readDependencies()?.set(hit.path, '');
  const lexical = measureSearchStageSync('pdfLexical', () =>
    hit.pdfQuery ? (pinned ? [pinned] : rankedPages(hit.path, hit.pdfQuery.expression)) : [],
  );
  // Isolated word matches in questions often point to the introduction.
  // Prefer semantic evidence unless a unique contiguous phrase matched.
  const onlyTerm =
    lexical.length === 1 && hit.pdfQuery && !hit.pdfQuery.expression.includes(' OR ');
  const marked = onlyTerm && pdfPage(hit.path, lexical[0]!)?.marks;
  const verbatim = hit.pdfQuery?.verbatim || marked ? lexical[0] : undefined;
  const page = pinned ?? verbatim ?? hit.vectorPage?.page ?? lexical[0] ?? 1;
  const row = pdfPage(hit.path, page);
  if (!row) return;
  const verified = await readSection(hit.path, row, preview);
  if (!verified) return;
  const { text, section } = verified;
  if (!section) hit.page = page;
  const alternatives = new Set(lexical);
  if (hit.vectorPage) alternatives.add(hit.vectorPage.page);
  alternatives.delete(page);
  const others = Array.from(alternatives);
  if (hit.vectorPage && hit.vectorPage.page !== page && others.length > 3)
    others[2] = hit.vectorPage.page;
  others.splice(3);
  if (!section && others.length) hit.pages = others;
  if (!preview) return;
  const fragment = hit.vectorPage?.page === page ? hit.vectorPage : undefined;
  const body = fragment ? text.slice(fragment.start - row.start, fragment.end - row.start) : text;
  hit.chunkText = section ? safeRange(body, 0, 4096) : body;
  hit.snippet = hit.chunkText;
  if (fragment) {
    const from = Math.max(0, fragment.start - row.start);
    const focus = semanticRange(body, fragment.input ?? '');
    hit.passage = targetFor(row, text, from + focus.start, focus.length, 'semantic', section);
    if (hit.passage) hit.snippet = safeRange(body, focus.start, focus.start + 4096);
  }
  if (section && !fragment && !lexical.includes(page))
    hit.passage = targetFor(row, text, 0, Math.min(text.length, 160), 'semantic', section);
  if (text && hit.pdfQuery && lexical.includes(page))
    lexicalEvidence(hit, hit.pdfQuery, row, text, section, !!fragment);
}

function lexicalEvidence(
  hit: Candidate,
  query: NonNullable<Candidate['pdfQuery']>,
  row: PageRow,
  text: string,
  section: BookSection | undefined,
  fragment: boolean,
) {
  const literal = literals(text, query.input).next().value;
  if (literal) {
    focusLiteral(hit, row, text, literal.start, literal.end, section);
    return;
  }
  if (fragment && section && hit.passage) return;
  const start = '\u0001',
    end = '\u0002';
  const match = renderMatch(
    { title: '', aliases: null },
    row.hash,
    text,
    query.expression,
    start,
    end,
    64,
    !!row.marks,
  );
  if (row.marks && match.offset >= 0) {
    const marks = JSON.parse(row.marks) as PdfMark[];
    const relevant = marks.filter((m) => m.start <= match.offset && m.end > match.offset);
    if (relevant.length === 1 && relevant[0]?.id) hit.annotation = relevant[0].id;
  }
  if (match.snippet) {
    const first = match.snippet.indexOf(start);
    const last = match.snippet.indexOf(end);
    if (first >= 0 && last > first)
      hit.hit = { heading: 0, start: first, end: last - start.length, offset: 0 };
    hit.snippet = match.snippet.replaceAll(start, '').replaceAll(end, '');
  }
  if (match.offset >= 0 && hit.hit)
    hit.passage = targetFor(
      row,
      text,
      match.offset,
      hit.hit.end - hit.hit.start,
      'literal',
      section,
      hit.annotation,
    );
  if (!fragment) hit.chunkText = hit.snippet;
}

export function focusLiteral(
  hit: Candidate,
  row: PageRow,
  text: string,
  start: number,
  end: number,
  section?: BookSection,
) {
  const target = targetFor(row, text, start, end - start, 'literal', section);
  if (!target) return;
  hit.passage = target;
  if (target.annotation) hit.annotation = target.annotation;
  const prefix = safeRange(text, Math.max(0, start - 56), start);
  hit.snippet = prefix + safeRange(text, start, end + 256);
  hit.hit = { heading: 0, start: prefix.length, end: prefix.length + end - start, offset: 0 };
  hit.chunkText = hit.snippet;
}
