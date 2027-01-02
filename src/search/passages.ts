import { isPdf } from '../content/pdf.js';
import { extension, isBook, isSectioned } from '../contracts/documents.js';
import type { FilterPredicate } from '../contracts/filter-predicate.js';
import { activeModelName } from '../inference/embedder.js';
import { assertEmbeddingModelCompatible, hasVecTable } from '../storage/db.js';
import { digest } from '../storage/document-text.js';
import {
  acceptsDocument,
  bodyLine,
  documentChunks,
  markdownProjection,
  type Passage,
} from '../storage/passages.js';
import { pdfPage, rankedPages } from '../storage/pdf-queries.js';
import { readFragment, readNoteIdentity } from '../storage/search-queries.js';
import { renderMatch } from '../storage/snippets.js';
import { lexicalQuery } from './lexical-query.js';
import { lexicalPassage, semanticMatch } from './markdown-passage.js';
import { focusLiteral, readSection, resolveEvidence } from './pdf.js';
import { windowText } from './publication.js';
import type { SearchOptions, SearchResult } from './searcher.js';
import { literals } from './target.js';

interface Place {
  page?: number;
  chunk?: Passage;
  semantic?: number;
  lexical?: number;
  text?: string;
  offset?: number;
  length?: number;
}
type Anchor = NonNullable<SearchResult['previewAnchors']>[number];
type Hit = NonNullable<ReturnType<typeof readNoteIdentity>> & {
  passage?: NonNullable<SearchResult['passage']>;
  window?: NonNullable<SearchResult['window']>;
  line?: number;
  annotation?: string;
  snippet: string;
  score: number;
  scores: { bm25?: number; semantic?: number; hybrid?: number };
  hit?: { heading: number; start: number; end: number; offset: number };
  pdfQuery?: { input: string; expression: string; verbatim: boolean };
  vectorPage?: { input?: string; page: number; start: number; end: number };
  page?: number;
  previewAnchors?: Anchor[];
  primaryAnchorIndex?: number;
};

function exactPath(input: string, options: SearchOptions) {
  const path = options.within!.normalize('NFD');
  if (
    !extension(path) ||
    /[\\\0]/.test(path) ||
    path.split('/').some((s) => !s || s === '.' || s === '..') ||
    /^[a-z]:/i.test(path)
  )
    throw new Error(
      'Expected an exact vault-relative .md or .pdf path, or a supported publication path',
    );
  if (
    !input.trim() ||
    options.mode === 'title' ||
    options.related ||
    options.notePath !== undefined ||
    options.queries
  )
    throw new Error('Use within with one text query and hybrid, fulltext or semantic mode');
  if (isPdf(path) && options.pdf === false) throw new Error('PDF support required');
  if (isBook(path) && options.documents === false) throw new Error('Document support required');
  return path;
}

function sectionPlaces(
  path: string,
  query: string,
  expression: string,
  chunks: Passage[],
  granular: boolean,
) {
  const places = new Map<number, Place>();
  if (expression) {
    const pages = rankedPages(path, expression, -1);
    const phrase = query.trim().replaceAll('"', ' ');
    const preferred = phrase.includes(' ') ? rankedPages(path, '"' + phrase + '"', -1) : [];
    for (const page of [...preferred, ...pages])
      if (!places.has(page)) places.set(page, { page, lexical: 1 / (1 + places.size) });
  }
  const more: Place[] = [];
  for (const chunk of chunks) {
    if (!chunk.page || chunk.distance === null) continue;
    const page = chunk.page;
    const place = places.get(page) ?? { page };
    const semantic = Math.max(0, 1 - chunk.distance ** 2 / 2);
    if (!place.chunk || chunk.distance < place.chunk.distance!) {
      if (granular && place.chunk)
        more.push({ page, chunk: place.chunk, semantic: place.semantic });
      place.chunk = chunk;
      place.semantic = semantic;
      places.set(page, place);
    } else if (granular) more.push({ page, chunk, semantic });
  }
  return [...places.values(), ...more];
}

function notePlaces(path: string, expression: string, chunks: Passage[]) {
  const projection = markdownProjection(path);
  const text = projection.text;
  if (text === null) throw new Error('Note changed. Run ohs reindex.');
  const places: Place[] = [];
  let end = 0;
  // The lexical index covers short sections that may not have vectors.
  // Search paragraphs separately so a short note can have several targets.
  function add(start: number, stop: number, chunk?: Passage) {
    if (!expression) {
      match(start, stop, chunk);
      return;
    }
    let from = start;
    for (const boundary of text!.slice(start, stop).matchAll(/\r?\n\s*\r?\n/g)) {
      const until = start + boundary.index;
      match(from, until, chunk);
      from = until + boundary[0].length;
    }
    match(from, stop, chunk);
  }
  const semanticChunks = new Set<Passage>();
  function match(start: number, stop: number, chunk?: Passage) {
    const body = text!.slice(start, stop);
    if (!body.trim()) return;
    const score = chunk && !semanticChunks.has(chunk) ? chunk.distance : null;
    if (chunk) semanticChunks.add(chunk);
    const place: Place = { chunk };
    if (score != null) place.semantic = Math.max(0, 1 - score ** 2 / 2);
    if (expression && body.trim()) {
      const { snippet, offset } = renderMatch(
        { title: '', aliases: null },
        digest(body),
        body,
        expression,
        '\x01',
        '\x02',
        48,
        true,
      );
      if (offset >= 0) {
        place.lexical = new Set(
          snippet
            .split('\x01')
            .slice(1)
            .map((part) => part.split('\x02')[0]!.toLowerCase()),
        ).size;
        place.offset = start + offset;
        place.length = snippet.indexOf('\x02') - snippet.indexOf('\x01') - 1;
        place.text = snippet.replaceAll('\x01', '').replaceAll('\x02', '');
      }
    }
    if (place.semantic !== undefined || place.lexical) places.push(place);
  }
  for (const chunk of chunks) {
    if (chunk.start > end) add(end, chunk.start);
    add(chunk.start, chunk.end, chunk);
    end = Math.max(end, chunk.end);
  }
  if (text.length > end) add(end, text.length);
  const unique = new Set<number>();
  return places.filter((place) => {
    const offset = place.offset ?? place.chunk?.start;
    if (offset === undefined || unique.has(offset)) return false;
    unique.add(offset);
    return true;
  });
}

function rank(places: Place[], hybrid: boolean) {
  const scores = new Map<Place, number>();
  for (const signal of ['semantic', 'lexical'] as const) {
    const order = places
      .filter((p) => p[signal] !== undefined)
      .sort((a, b) => b[signal]! - a[signal]!);
    order.forEach((p, i) =>
      scores.set(
        p,
        (scores.get(p) ?? 0) +
          (hybrid ? 4 / (8 + i) : signal === 'semantic' ? p.semantic! : 1 / (1 + i)),
      ),
    );
  }
  return [...scores].sort((a, b) => b[1] - a[1]);
}

function noteHit(hit: Hit, place: Place, lineAt: (offset: number) => number, limit: number) {
  const fragment = place.chunk && readFragment(place.chunk);
  const passage =
    place.offset === undefined
      ? undefined
      : lexicalPassage(hit.path, place.offset, place.length!, limit);
  const line = passage?.line;
  hit.snippet = passage?.snippet ?? place.text ?? fragment?.text ?? '';
  const match = passage
    ? { matchText: passage.matchText, matchStart: passage.line.matchStart }
    : semanticMatch(hit.path, place.chunk?.start ?? 0, hit.snippet);
  const from = match.matchStart ?? line?.charStart ?? place.chunk?.char_start;
  if (from != null) hit.line = lineAt(from);
  hit.primaryAnchorIndex = 0;
  hit.previewAnchors = [
    {
      kind: place.lexical ? 'bm25' : 'semantic',
      headingPath: fragment?.heading ?? null,
      ...match,
      charStart: line?.charStart ?? place.chunk?.char_start ?? null,
      charEnd: line?.charEnd ?? place.chunk?.char_end ?? null,
    },
  ];
}

async function pageHit(hit: Hit, place: Place, expression: string, input: string) {
  if (place.lexical) hit.pdfQuery = { input, expression, verbatim: false };
  if (place.chunk)
    hit.vectorPage = { input, page: place.page!, start: place.chunk.start, end: place.chunk.end };
  await resolveEvidence(hit, true, place.page);
  if (isBook(hit.path) && !hit.passage) throw new Error('Document changed. Run ohs reindex.');
  if (!hit.page && !hit.passage) throw new Error('PDF changed. Run ohs reindex.');
}

async function literalText(path: string, page: number) {
  const row = page ? pdfPage(path, page) : undefined;
  const section = row ? await readSection(path, row) : undefined;
  const text = page ? section?.text : markdownProjection(path).text;
  if (text == null) throw new Error('Document changed. Run ohs reindex.');
  return { row, section: section?.section, text };
}

function literalPages(path: string, input: string, expression: string, fulltext: boolean) {
  // A token OR query can match hundreds of unrelated pages. Restrict exact
  // verification to consecutive terms and fall back to ranked terms below.
  const phrase = input.replaceAll('"', ' ').trim();
  const filter = /\s/u.test(phrase) ? '"' + phrase + '"*' : expression;
  const pages = rankedPages(path, filter, -1);
  if (fulltext) pages.sort((a, b) => a - b);
  return pages;
}

// Only materialize the requested batch, even in a document with millions
// of matches. Order by physical position, including repeats on one page.
async function literalBatch(
  identity: NonNullable<ReturnType<typeof readNoteIdentity>>,
  input: string,
  expression: string,
  options: SearchOptions,
) {
  const { path } = identity;
  const { offset = 0, threshold = 0, limit = 10, snippetLength = 300, mode = 'hybrid' } = options;
  const results: Hit[] = [];
  let count = 0;
  const sectioned = isSectioned(path);
  const pages = sectioned
    ? literalPages(path, input, expression, options.mode === 'fulltext')
    : [0];
  const lineAt = sectioned ? undefined : bodyLine(path);
  for (const page of pages) {
    const { row, section, text } = await literalText(path, page);
    for (const { start, end } of literals(text, input)) {
      const score = 1 / (1 + count);
      if (score < threshold) return results;
      if (count++ < offset) continue;
      const hit: Hit = {
        ...identity,
        score,
        snippet: '',
        scores: { bm25: score, hybrid: mode === 'hybrid' ? score : undefined },
      };
      if (row) {
        if (!section) hit.page = page;
        focusLiteral(hit, row, text, start, end, section);
      } else
        noteHit(
          hit,
          { offset: start, length: end - start, lexical: score },
          lineAt!,
          snippetLength,
        );
      results.push(hit);
      if (results.length === limit) return results;
    }
  }
  // Keep the existing ranked fallback for prefix/token queries.
  return count ? results : undefined;
}

export async function searchPassages(
  input: string,
  options: SearchOptions,
  filter: FilterPredicate,
  embed: (text: string) => Promise<Float32Array | null>,
) {
  const path = exactPath(input, options);
  const identity = readNoteIdentity(path);
  if (!identity)
    throw new Error('Document is not indexed. Check the exact path and run ohs reindex.');
  if (!acceptsDocument(path, filter)) return [];
  if (options.window) {
    if (!isBook(path)) throw new Error('Expected an indexed publication');
    const hit: Hit = {
      ...identity,
      ...(await windowText(path, options.window)),
      score: 1,
      scores: {},
    };
    return [hit];
  }
  const mode = options.mode ?? 'hybrid';
  const expression = mode === 'semantic' ? '' : lexicalQuery(input, mode === 'hybrid');
  if (expression && (options.occurrences || (mode === 'fulltext' && isBook(path)))) {
    const hits = await literalBatch(identity, input, expression, options);
    if (hits) return hits;
  }
  const vector = await withinVector(mode, input, embed);
  const chunks = vector || !isSectioned(path) ? documentChunks(path, vector) : [];
  const places = isSectioned(path)
    ? sectionPlaces(path, input, expression, chunks, isBook(path) || !!options.occurrences)
    : notePlaces(path, expression, chunks);
  const results: Hit[] = [];
  const lineAt = isSectioned(path) ? undefined : bodyLine(path);
  for (const [place, score] of rank(places, mode === 'hybrid').slice(options.offset ?? 0)) {
    if (score < (options.threshold ?? 0)) break;
    const hit: Hit = {
      ...identity,
      score,
      snippet: '',
      scores: {
        semantic: place.semantic,
        bm25: place.lexical,
        hybrid: mode === 'hybrid' ? score : undefined,
      },
    };
    if (place.page) await pageHit(hit, place, expression, input);
    else noteHit(hit, place, lineAt!, options.snippetLength ?? 300);
    if (hit.annotation) hit.score = Math.min(1, hit.score * 1.03);
    results.push(hit);
    if (results.length === (options.limit ?? 10)) break;
  }
  return results.sort((a, b) => b.score - a.score);
}

async function withinVector(
  mode: string,
  input: string,
  embed: (text: string) => Promise<Float32Array | null>,
) {
  let vector = null;
  if (mode !== 'fulltext' && hasVecTable()) {
    assertEmbeddingModelCompatible(activeModelName());
    vector = await embed(input);
  }
  if (!vector && mode === 'semantic')
    throw new Error('Semantic search unavailable. Check the model and run ohs reindex.');
  return vector;
}
