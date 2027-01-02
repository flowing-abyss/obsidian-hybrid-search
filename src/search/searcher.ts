import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { buildMatchTextFromMarkedSnippet, stripSnippetMarkers } from '../content/chunker.js';
import {
  extractMarkdownReferenceOccurrences,
  resolveMarkdownNoteLinks,
} from '../content/markdown-references.js';
import { extractMarkdownNote, wikilinkOccurrences } from '../content/note-extractor.js';
import { isPdf } from '../content/pdf.js';
import { normalizeNotePath } from '../content/text-normalization.js';
import { createWikiTargetResolver } from '../content/wikilinks.js';
import {
  extension,
  isBook,
  isSectioned,
  type DocumentExtension,
  type DocumentWindow,
  type PassageTarget,
} from '../contracts/documents.js';
import {
  buildFilterPredicate,
  hasFilterValue,
  type FilterPredicate,
} from '../contracts/filter-predicate.js';
import { activeModelName, embed } from '../inference/embedder.js';
import { reranker, type RerankCandidate } from '../inference/reranker.js';
import { config } from '../runtime/config.js';
import {
  assertEmbeddingModelCompatible,
  EmbeddingModelMismatchError,
  filterNotePathsByFrontmatter,
  filterNotePathsByTag,
  getBacklinksForPaths,
  getChunkEmbeddingSourceByPath,
  getDbVersion,
  getLinksForPaths,
  getMarkdownLinksForPaths,
  getNoteByPath,
  getOutgoingLinksForPaths,
  getStoredModel,
  getUrlsForPaths,
  hasVecTable,
  resolveNotePath,
} from '../storage/db.js';
import {
  readDependencies,
  takeLargeDocument,
  withDocumentReads,
} from '../storage/document-text.js';
import { getIndexVersion } from '../storage/index-state.js';
import { densePages } from '../storage/passages.js';
import { hasIndexedPdf } from '../storage/pdf-queries.js';
import {
  assertSearchStorageReady,
  createFuzzyTitleReader,
  createVectorReader,
  findExactAliasRows,
  listNoteIdentities,
  prepareBm25Rows,
  readFirstChunkTexts,
  readFragment,
  readNoteContent,
  readNoteIdentity,
  readSnippetChunk,
  readSnippetContents,
  readWikiContextNotes,
} from '../storage/search-queries.js';
import { createNoteSourceReader } from '../vault/note-source.js';
import { lexicalQuery } from './lexical-query.js';
import { lexicalPassage, semanticMatch } from './markdown-passage.js';
import { searchPassages } from './passages.js';
import { readPdf, resolveEvidence } from './pdf.js';
import { measureSearchStage, measureSearchStageSync } from './search-profile.js';

interface NoteReadResult {
  path: string;
  found: true;
  title: string;
  aliases: string[];
  tags: string[];
  content: string;
  links: string[];
  backlinks: string[];
  markdownLinks: string[];
  markdownBacklinks: string[];
  urls: string[];
}

interface NoteReadMiss {
  path: string;
  found: false;
  suggestions: string[];
}

export type ReadResult = NoteReadResult | NoteReadMiss;

export class AmbiguousNotePathError extends Error {
  constructor(
    public readonly input: string,
    public readonly candidates: string[],
  ) {
    super(`Ambiguous note path "${input}"`);
    this.name = 'AmbiguousNotePathError';
  }
}

export function isAmbiguousNotePathError(err: unknown): err is AmbiguousNotePathError {
  return err instanceof AmbiguousNotePathError;
}

interface MatchAnchor {
  kind: 'bm25' | 'semantic';
  headingPath: string | null;
  matchText: string; // first ~80 stripped chars of chunk body for DOM block lookup
  charStart: number | null; // null if chunk indexed before this migration
  charEnd: number | null;
  /** Specific UTF-16 point within the body-relative chunk, when known. */
  matchStart?: number;
}

export interface SearchResult {
  passage?: PassageTarget;
  window?: Omit<DocumentWindow, 'length'> & { total: number };
  line?: number;
  annotation?: string;
  page?: number;
  pages?: number[];
  path: string;
  title: string;
  tags: string[];
  aliases: string[];
  score: number;
  rank?: number; // 1-based position in the result set (populated by search())
  depth?: number; // only present in related mode (negative = backlink direction)
  snippet: string;
  matchedBy: string[];
  links: string[];
  backlinks: string[];
  markdownLinks: string[];
  markdownBacklinks: string[];
  urls: string[];
  scores: {
    semantic: number | null;
    bm25: number | null;
    fuzzy_title: number | null;
    hybrid: number | null;
  };
  previewAnchors?: MatchAnchor[];
  primaryAnchorIndex?: number;
}

function documentFilter(options: SearchOptions, mode?: 'filter-only') {
  const predicate = buildFilterPredicate(options, mode);
  const clauses = [];
  if (options.pdf === false && hasIndexedPdf()) clauses.push("lower(substr(n.path,-4)) <> '.pdf'");
  if (options.documents === false && hasIndexedPdf())
    clauses.push("(lower(substr(n.path,-3)) = '.md' OR lower(substr(n.path,-4)) = '.pdf')");
  if (options.ext) {
    clauses.push('lower(substr(n.path, -?)) = ?');
    predicate.params.push(options.ext.length + 1, '.' + options.ext);
  }
  if (!clauses.length) return predicate;
  const clause = clauses.join(' AND ');
  return {
    ...predicate,
    isEmpty: false,
    sql: predicate.sql ? predicate.sql + ' AND ' + clause : clause,
  };
}

export interface SearchOptions {
  /** Legacy IPC clients can only render Markdown. Filter before taking top K. */
  pdf?: boolean;
  within?: string;
  ext?: DocumentExtension;
  documents?: boolean;
  offset?: number;
  window?: DocumentWindow;
  occurrences?: boolean;
  mode?: 'hybrid' | 'semantic' | 'fulltext' | 'title';
  scope?: string | string[];
  limit?: number;
  threshold?: number;
  tag?: string | string[];
  frontmatter?: string | string[];
  related?: boolean;
  depth?: number;
  direction?: 'outgoing' | 'backlinks' | 'both';
  linkType?: 'wiki' | 'markdown' | 'all';
  snippetLength?: number;
  /** Explicit note path for similarity/related lookup — overrides the input heuristic */
  notePath?: string;
  rerank?: boolean;
  /**
   * Multi-query fan-out: run parallel searches for each query and merge via RRF.
   * Use when you have 2–4 reformulations of the same question.
   * Reranking (if enabled) is applied once after all results are merged.
   * When length ≤ 1, falls back to single-query behaviour.
   */
  queries?: string[];
  /** When true, populates previewAnchors on each result with chunk location data. */
  anchors?: boolean;
}

interface RawResult {
  passage?: PassageTarget;
  window?: Omit<DocumentWindow, 'length'> & { total: number };
  annotation?: string;
  page?: number;
  pages?: number[];
  vectorPage?: { input?: string; page: number; start: number; end: number };
  pdfQuery?: { input: string; expression: string; verbatim: boolean };
  loadVector?: (result: RawResult) => void;
  previewVector?: { load: (result: RawResult) => void; last: boolean };
  loadLexical?: (result: RawResult) => void;

  location?: import('../storage/search-queries.js').PageMatch;
  path: string;
  title: string;
  tags: string;
  parsedTags?: string[];
  aliases?: string | null;
  snippet: string;
  score: number;
  hit?: { heading: number; start: number; end: number; offset: number };
  chunkText?: string; // best chunk text for reranker input
  scores: {
    semantic?: number;
    bm25?: number;
    fuzzy_title?: number;
    hybrid?: number; // RRF score, set when mode='hybrid'
  };
  semanticAnchor?: MatchAnchor;
  bm25Anchor?: MatchAnchor;
}

export function matchesScopeFilter(notePath: string, scope: string | string[]): boolean {
  const scopes = (Array.isArray(scope) ? scope : [scope]).map(normalizeNotePath);
  const includes = scopes.filter((s) => !s.startsWith('-'));
  const excludes = scopes.filter((s) => s.startsWith('-')).map((s) => s.slice(1));
  // A scope prefix matches a path when the path is exactly the prefix or the
  // prefix is a parent directory (followed by '/'). This prevents 'notes' from
  // matching 'notes-old/foo.md'. Multiple excludes = AND logic (note must NOT
  // match ANY of the excludes).
  const scopeMatches = (path: string, prefix: string): boolean =>
    path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');
  if (excludes.some((ex) => scopeMatches(notePath, ex))) return false;
  // Multiple includes = OR logic (note must match ANY of the includes)
  if (includes.length === 0) return true;
  return includes.some((inc) => scopeMatches(notePath, inc));
}

function applyThreshold(results: RawResult[], threshold: number): RawResult[] {
  return results.filter((r) => r.score >= threshold);
}

function toSearchResult(r: RawResult): SearchResult {
  const tags = getParsedTags(r);
  const aliases = parseAliases(r.aliases);
  const matchedBy: string[] = [];
  if (r.scores.semantic != null) matchedBy.push('semantic');
  if (r.scores.bm25 != null) matchedBy.push('bm25');
  if (r.scores.fuzzy_title != null) matchedBy.push('title');
  const {
    hit: _hit,
    chunkText: _chunkText,
    location: _location,
    vectorPage: _vectorPage,
    pdfQuery: _pdfQuery,
    ...rest
  } = r;
  return {
    ...rest,
    tags,
    aliases,
    matchedBy,
    links: [],
    backlinks: [],
    markdownLinks: [],
    markdownBacklinks: [],
    urls: [],
    scores: {
      semantic: r.scores.semantic ?? null,
      bm25: r.scores.bm25 ?? null,
      fuzzy_title: r.scores.fuzzy_title ?? null,
      hybrid: r.scores.hybrid ?? null,
    },
  };
}

function parseAliases(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return [];
  }
}

function getParsedTags(result: RawResult): string[] {
  if (result.parsedTags) return result.parsedTags;
  try {
    result.parsedTags = JSON.parse(result.tags || '[]') as string[];
  } catch {
    result.parsedTags = [];
  }
  return result.parsedTags;
}

// Sentinel markers bracketing the actual FTS match inside snippet() output. A snippet
// window spans several sentences, so the true match isn't necessarily on its first
// line — these let buildMatchTextFromMarkedSnippet find the right one. Stripped from
// every snippet before it's exposed on RawResult; control chars won't appear in notes.
const SNIPPET_MARK_START = '';
const SNIPPET_MARK_END = '';

// A fallback is useful for this response, but must not hide a recovered
// provider on the next keystroke. Reformulations share their request only.
const request = new AsyncLocalStorage<{ degraded: boolean }>();
function reportFallback(message: string) {
  const state = request.getStore();
  if (state) state.degraded = true;
  process.stderr.write(message + '\n');
}

function snippetHeading(heading: string | null | undefined, text: string) {
  if (!heading) return '';
  // FTS can start its window on the heading itself. Keep the selected
  // window untouched so offsets and the actual match stay aligned.
  const body = text.startsWith('...') ? text.slice(3) : text;
  if (body.startsWith(heading + '\n')) return '';
  return heading + '\n';
}

export function searchBm25(
  query: string,
  limit: number,
  snippetLength = 300,
  buildAnchors = false,
  predicate?: FilterPredicate,
  defer: boolean | 'hybrid' = false,
  phrase?: string,
): RawResult[] {
  const readRows = prepareBm25Rows(
    limit,
    snippetLength,
    SNIPPET_MARK_START,
    SNIPPET_MARK_END,
    predicate,
  );

  try {
    // Use OR so that documents are ranked by how many query terms they match (BM25
    // naturally scores full-match documents higher).  AND was filtering out
    // relevant documents whenever a single query word (e.g. "between", "organize")
    // was absent from the document—even if that document was the best conceptual
    // match for every other term in the query.
    const expression = phrase ?? lexicalQuery(query, defer === 'hybrid');
    const rows = readRows(expression);

    const results: RawResult[] = rows.map((row) => {
      const score = Math.abs(row.rank) / (1 + Math.abs(row.rank));
      return {
        path: row.path,
        title: row.title ?? '',
        tags: row.tags ?? '[]',
        aliases: row.aliases,
        snippet: '',
        score,
        scores: { bm25: score },
        loadLexical: (result) => {
          // A zero semantic score can still supply the last preview when
          // only an earlier reformulation matched the lexical index.
          if (isSectioned(row.path)) {
            result.pdfQuery = { input: query, expression, verbatim: phrase !== undefined };
            return;
          }
          const keepVector = result.scores.semantic || result.previewVector?.last;
          if ((!snippetLength || keepVector) && !buildAnchors) return;
          const { snippet, location, offset } = row.render();
          if (location) result.location = location;
          const clean = stripSnippetMarkers(snippet, SNIPPET_MARK_START, SNIPPET_MARK_END);
          // A title or alias hit has no marked body token. Keep its verified
          // opening preview as the navigation target.
          const data =
            offset >= 0 || (snippet && !snippet.includes(SNIPPET_MARK_START))
              ? snippetChunk(row.path, offset >= 0 ? offset : snippet.search(/\S/))
              : undefined;
          if (!keepVector || buildAnchors) {
            const heading = snippetLength ? snippetHeading(data?.headingPath, clean) : '';
            if (!keepVector) result.snippet = heading + clean;
            // Keep the full original input for the reranker. The display cap is
            // applied only after ranking and must not hide a late match.
            const end = snippet.indexOf(SNIPPET_MARK_END);
            if (end > 0)
              result.hit = {
                heading: heading.length,
                start: snippet.indexOf(SNIPPET_MARK_START),
                end: end - SNIPPET_MARK_START.length,
                offset,
              };
          }
          if (buildAnchors && data) {
            result.bm25Anchor = {
              kind: 'bm25',
              headingPath: data.headingPath,
              matchText: buildMatchTextFromMarkedSnippet(
                snippet.replace(/\.\.\./g, ''),
                SNIPPET_MARK_START,
                SNIPPET_MARK_END,
              ),
              charStart: data.charStart,
              charEnd: data.charEnd,
            };
          }
        },
      };
    });
    if (!defer) {
      for (const result of results) loadMatch(result);
    }
    return results;
  } catch {
    reportFallback('Full-text search failed. Check the FTS index and retry.');
    return [];
  }
}

// Ranking uses identities and scores only. Resolve source versions at the last
// point before a renderer or a reranker actually consumes the candidate text.
function loadMatch(result: RawResult, reranking = false) {
  // Across reformulations, display the last semantic match. The model
  // consumes the first contributing result's chunk, or the usual first
  // chunk fallback if that result was lexical only.
  if (result.previewVector) {
    if (reranking) result.loadVector?.(result);
    const firstText = result.chunkText;
    result.previewVector.load(result);
    result.chunkText = firstText;
  } else result.loadVector?.(result);
  result.loadLexical?.(result);
  delete result.previewVector;
  delete result.loadVector;
  delete result.loadLexical;
}

async function loadPdfMatches(results: RawResult[], preview = true) {
  for (const raw of results) {
    if (!isSectioned(raw.path)) continue;
    loadMatch(raw);
    try {
      await resolveEvidence(raw, preview);
    } catch (error) {
      reportFallback(
        (isBook(raw.path) ? 'Document' : 'PDF') +
          ' preview unavailable. Check the original file and reindex. ' +
          (error instanceof Error ? error.message : ''),
      );
    }
  }
}

function buildTrigramOrQuery(text: string): string {
  if (text.length < 3) return `"${text.replace(/"/g, '')}"`;
  const trigrams: string[] = [];
  for (let i = 0; i <= text.length - 3; i++) {
    trigrams.push(`"${text.slice(i, i + 3).replace(/"/g, '')}"`);
  }
  return trigrams.join(' OR ');
}

function getTrigrams(text: string): Set<string> {
  const trigrams = new Set<string>();
  if (text.length < 3) {
    trigrams.add(text.toLowerCase());
    return trigrams;
  }
  for (let i = 0; i <= text.length - 3; i++) {
    trigrams.add(text.slice(i, i + 3).toLowerCase());
  }
  return trigrams;
}

function calculateTrigramOverlap(query: string, title: string): number {
  const queryTrigrams = getTrigrams(query);
  if (queryTrigrams.size === 0) return 0;

  const titleTrigrams = getTrigrams(title);
  let matchCount = 0;
  for (const t of queryTrigrams) {
    if (titleTrigrams.has(t)) matchCount++;
  }

  return matchCount / queryTrigrams.size;
}

/**
 * Exact alias match using JS-level Unicode case-folding (NFD + toLowerCase).
 * Handles short aliases (< 3 chars) that the trigram FTS index can't tokenize,
 * and Cyrillic / non-ASCII aliases that SQLite's lower() doesn't fold correctly.
 */
function searchByAliasExact(
  query: string,
  limit: number,
  predicate?: FilterPredicate,
): RawResult[] {
  const rows = findExactAliasRows(query, limit, predicate);

  return rows.map((row) => ({
    path: row.path,
    title: row.title ?? '',
    tags: row.tags ?? '[]',
    aliases: row.aliases,
    snippet: '',
    score: 1.0,
    scores: { fuzzy_title: 1.0 },
  }));
}

/**
 * `predicate` is optional because readNotes() calls this for path-miss suggestions,
 * where the caller's filters must NOT apply.
 */
export function searchFuzzyTitle(
  query: string,
  limit: number,
  predicate?: FilterPredicate,
  compact = false,
): RawResult[] {
  // Exact alias match first — handles short aliases (< 3 chars) and Cyrillic that
  // the trigram FTS can't tokenize, ensuring they always surface in title/hybrid mode.
  // It MUST get the same predicate: alias hits enter RRF at weight 2.0, and once the
  // post-filter is gone there is nothing downstream left to drop unfiltered ones.
  const aliasExact = searchByAliasExact(query, limit, predicate);
  const aliasExactPaths = new Set(aliasExact.map((r) => r.path));

  // A long OR of overlapping trigrams retrieves even incidental matches
  // on spaces and common suffixes. Still search the entire name as a
  // contiguous phrase, and keep the independent exact alias lookup.
  const expression =
    compact && query.length > 32 ? `"${query.replaceAll('"', '""')}"` : buildTrigramOrQuery(query);
  const readRows = createFuzzyTitleReader(expression, limit, predicate);

  try {
    const ftsRows = readRows();

    const trigramResults = ftsRows
      .map((row) => {
        const titleOverlap = calculateTrigramOverlap(query, row.title ?? '');
        // Only consider aliases with ≥3 chars — shorter strings produce no trigrams
        // in the FTS index and would always give overlap=0 anyway.
        const aliasOverlap = parseAliases(row.aliases)
          .filter((a) => a.length >= 3)
          .reduce((max, a) => Math.max(max, calculateTrigramOverlap(query, a)), 0);
        const overlap = Math.max(titleOverlap, aliasOverlap);
        const baseScore = Math.max(0, Math.abs(row.rank) / (1 + Math.abs(row.rank)));
        const adjustedScore = baseScore * overlap * overlap;

        return {
          path: row.path,
          title: row.title ?? '',
          tags: row.tags ?? '[]',
          aliases: row.aliases,
          snippet: '',
          score: adjustedScore,
          scores: {
            fuzzy_title: adjustedScore,
          },
        };
      })
      .filter((r) => r.score > 0 && !aliasExactPaths.has(r.path));

    // Alias exact matches at the front, trigram results appended (deduped)
    return [...aliasExact, ...trigramResults].slice(0, limit);
  } catch {
    reportFallback('Title search failed. Returning exact aliases only.');
    return [...aliasExact];
  }
}

/**
 * Embed a search query. Returns null if embedding failed (already retried internally).
 */
async function embedQuery(text: string): Promise<Float32Array | null> {
  return measureSearchStage('embedQuery', async () => {
    try {
      const [emb] = await embed([text], 'query');
      if (emb) return emb;
    } catch {
      // Provider exceptions may contain credentials or the original query.
    }
    reportFallback('Query embedding failed. Check the embedding model and retry.');
    return null;
  });
}

/**
 * Format a chunk snippet with optional heading breadcrumb.
 * Strips the leading heading line from chunk text to avoid repeating what's in headingPath.
 */
function formatChunkSnippet(
  headingPath: string | null,
  chunkText: string,
  isNonFirst: boolean,
): string {
  const continuationPrefix = isNonFirst ? '...' : '';
  if (!headingPath) return continuationPrefix + chunkText;
  // Strip the leading heading line (e.g. "## Section\n") from chunk text — it's already
  // shown in the breadcrumb above, so displaying it again is redundant.
  const body = chunkText.replace(/^#{1,6}\s+[^\n]*\n?/, '');
  return `${headingPath}\n${continuationPrefix}${body}`;
}

function capSnippet(text: string, limit: number, hit: RawResult['hit']): string {
  if (!limit) return '';
  if (hit && hit.heading + hit.end > limit) {
    const length = hit.end - hit.start;
    const keep = hit.heading + length <= limit ? hit.heading : 0;
    let from =
      hit.heading + Math.max(0, hit.start - Math.floor(Math.max(0, limit - keep - length) / 2));
    if (from && text.codePointAt(from - 1)! > 0xffff) from++;
    text = text.slice(0, keep) + text.slice(from);
  }
  return text.slice(0, text.codePointAt(limit - 1)! > 0xffff ? limit - 1 : limit);
}

// Run only after final ranking. The reranker still sees the original chunk
// and FTS snippet, independent of the client's requested display window.
function focusMarkdownPassage(result: RawResult, limit: number) {
  const { hit, semanticAnchor, bm25Anchor } = result;
  if (!hit || !bm25Anchor || hit.offset < 0) return;
  delete result.hit;
  const passage = lexicalPassage(result.path, hit.offset, hit.end - hit.start, limit);
  if (!passage) return;
  const { matchStart } = passage.line;
  if (bm25Anchor.charEnd != null && matchStart >= bm25Anchor.charEnd) {
    bm25Anchor.charStart = passage.line.charStart;
    bm25Anchor.charEnd = passage.line.charEnd;
  }
  bm25Anchor.matchStart = matchStart;
  bm25Anchor.matchText = passage.matchText || bm25Anchor.matchText;
  if (semanticAnchor) {
    if (
      semanticAnchor.charStart == null ||
      semanticAnchor.charEnd == null ||
      matchStart < semanticAnchor.charStart ||
      matchStart >= semanticAnchor.charEnd
    )
      return;
    semanticAnchor.matchStart = matchStart;
    semanticAnchor.matchText = bm25Anchor.matchText;
  }
  const heading = snippetHeading(
    (semanticAnchor ?? bm25Anchor).headingPath,
    passage.snippet.replaceAll('\r\n', '\n'),
  );
  result.snippet =
    heading.length + passage.snippet.length <= limit && heading.trim() !== passage.snippet
      ? heading + passage.snippet
      : passage.snippet;
}

function snippetChunk(path: string, offset: number) {
  const row = readSnippetChunk(path, offset);
  if (!row || 'headingPath' in row) return row;
  return {
    headingPath: getHeadingPathFromContent(row.throughLine),
    charStart: row.charStart,
    charEnd: row.charEnd,
  };
}

function getHeadingPathFromContent(before: string): string | null {
  const headingSlots: (string | null)[] = [null, null, null, null, null, null];
  // Follow splitBySections even for a section it skipped as too short.
  let insideCodeFence = false;
  for (const line of before.split('\n')) {
    if (/^(`{3,}|~{3,})/.test(line)) insideCodeFence = !insideCodeFence;
    const match = !insideCodeFence ? /^(#{1,6})\s+/.exec(line) : null;
    if (!match) continue;
    const level = match[1]!.length;
    headingSlots[level - 1] = line.trimEnd();
    for (let i = level; i < 6; i++) headingSlots[i] = null;
  }
  const chain = headingSlots.filter((heading): heading is string => heading !== null);
  return chain.length > 0 ? chain.join(' > ') : null;
}

/**
 * @param excludeLinkedFrom when set, omits that note and everything it links to —
 *   the "already known" set for a similarity lookup.
 */
const passageQueries = new WeakMap<RawResult, Float32Array>();
function searchVector(
  queryEmbedding: Float32Array | readonly Float32Array[],
  modelName: string | null,
  limit: number,
  predicate?: FilterPredicate,
  excludeLinkedFrom?: string,
  input?: string,
): RawResult[] {
  if (!hasVecTable()) return [];

  return measureSearchStageSync('vectorSearch', () => {
    const readRows = createVectorReader(
      queryEmbedding,
      modelName,
      limit,
      predicate,
      excludeLinkedFrom,
    );

    try {
      const rows = readRows();

      return rows.map((row) => {
        // cosine similarity from L2 for unit vectors: cos = 1 - L2² / 2
        const similarity = Math.max(0, 1 - (row.distance * row.distance) / 2);
        return {
          path: row.path,
          title: row.title ?? '',
          tags: row.tags ?? '[]',
          aliases: row.aliases,
          snippet: '',
          score: similarity,
          scores: { semantic: similarity },
          loadVector: (result: RawResult) => {
            if (row.page && isSectioned(row.path)) {
              if (queryEmbedding instanceof Float32Array)
                passageQueries.set(result, queryEmbedding);
              result.vectorPage = { input, page: row.page, start: row.start, end: row.end };
              return;
            }
            const fragment = readFragment(row);
            if (!fragment) return;
            result.snippet = formatChunkSnippet(
              fragment.heading,
              fragment.text,
              row.chunk_index > 0,
            );
            result.chunkText = fragment.text;
            result.semanticAnchor = {
              kind: 'semantic',
              headingPath: fragment.heading,
              ...semanticMatch(row.path, row.start, fragment.text),
              charStart: row.char_start ?? null,
              charEnd: row.char_end ?? null,
            };
          },
        };
      });
    } catch (error) {
      if (error instanceof EmbeddingModelMismatchError) throw error;
      // Never swallow silently: an empty vector result is indistinguishable from
      // "no semantic matches", which hid the k-ceiling bug above for a long time.
      reportFallback(
        `Vector search failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  });
}

function rrfFusion(lists: RawResult[][], k = 60, weights?: number[]): RawResult[] {
  const scores = new Map<string, { rrfScore: number; result: RawResult }>();

  for (const [listIndex, list] of lists.entries()) {
    const w = weights?.[listIndex] ?? 1;
    list.forEach((result, rank) => {
      const rrfScore = w / (k + rank + 1);
      const existing = scores.get(result.path);
      if (existing) {
        existing.rrfScore += rrfScore;
        if (result.scores.semantic !== undefined) {
          if (result.loadVector)
            existing.result.previewVector = { load: result.loadVector, last: true };
          existing.result.scores.semantic = result.scores.semantic;
        }
        if (result.scores.bm25 !== undefined) {
          if (existing.result.previewVector) existing.result.previewVector.last = false;
          existing.result.loadLexical = result.loadLexical;
          existing.result.scores.bm25 = result.scores.bm25;
        }
        if (result.scores.fuzzy_title !== undefined) {
          existing.result.scores.fuzzy_title = result.scores.fuzzy_title;
        }
      } else {
        scores.set(result.path, {
          rrfScore,
          result: { ...result, scores: { ...result.scores } },
        });
      }
    });
  }

  const activeLists = lists
    .map((l, i) => ({ list: l, weight: weights?.[i] ?? 1 }))
    .filter(({ list }) => list.length > 0);
  const maxPossibleScore =
    activeLists.length > 0 ? activeLists.reduce((sum, { weight }) => sum + weight, 0) / (k + 1) : 1;

  return Array.from(scores.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .map(({ rrfScore, result }) => ({
      ...result,
      score: Math.min(1, rrfScore / maxPossibleScore),
    }));
}

// Calibrate against the same window even when a client asks for more hits.
// A wide cosine range favors the semantic leaders. Bound the adjustment
// because different providers can have different similarity scales.
function lexicalWeight(vectors: RawResult[]) {
  if (vectors.length < 20) return 0.6;
  const spread = vectors[0]!.score - vectors[19]!.score;
  return Math.max(0.25, Math.min(0.6, 1 - 8 * spread));
}

// A short personal quote may rank behind books containing each word
// hundreds of times. Give a unique consecutive phrase its own vote.
function uniquePhrase(
  query: string,
  lexical: RawResult[],
  length: number,
  anchors: boolean,
  predicate?: FilterPredicate,
) {
  const words = query.normalize('NFC').match(/[\p{L}\p{N}]+/gu);
  if (!words || words.length > 32) return [];
  // One exact reference can be the only occurrence in a personal library.
  // Never apply the literal vote to a short or ambiguous prefix.
  if (
    words.length < 3 &&
    !(lexical.length === 1 && isSectioned(lexical[0]!.path) && words.join('').length >= 5)
  )
    return [];
  const phrase = '"' + words.join(' ') + '"';
  const rows = searchBm25(query, 2, length, anchors, predicate, 'hybrid', phrase);
  return rows.length === 1 ? rows : [];
}

function fuseHybrid(
  query: string,
  vectors: RawResult[],
  lexical: RawResult[],
  titles: RawResult[],
  compact: boolean,
  literal: RawResult[],
) {
  const name = query.trim().normalize('NFD').toLowerCase();
  const exact = new Map<string, RawResult>();
  const partial = [];
  for (const candidate of titles) {
    if (candidate.scores.fuzzy_title === 1) exact.set(candidate.path, candidate);
    else partial.push(candidate);
  }
  // The cross-encoder blend was calibrated on broad pools and a flatter
  // score distribution. Keep it for reranking and for lexical fallback.
  if (!compact)
    return rrfFusion([vectors, lexical, [...exact.values()], partial], 60, [1.5, 1.5, 2, 0.25]);

  // The trigram index cannot see two-character names. Check the retrieved
  // identities as well, without scanning the catalog or bypassing filters.
  for (const candidate of [...lexical, ...vectors, ...partial]) {
    if (name && candidate.title.normalize('NFD').toLowerCase() === name) {
      exact.set(candidate.path, { ...candidate, scores: { fuzzy_title: 1 } });
    }
  }
  // With k=60, incidental trigram agreement can overturn a joint #1.
  // Steeper decay keeps both top ranks meaningful in a 20-document pool.
  return rrfFusion(
    [
      vectors,
      lexical,
      [...exact.values()],
      partial.filter((r) => !exact.has(r.path)),
      exact.size ? [] : literal,
    ],
    2,
    [1, lexicalWeight(vectors), 2, 0.15, 1.5],
  );
}

// ─── Graph traversal ─────────────────────────────────────

/** Get the first maxChars characters of a note's content as a fallback snippet. */
function openingSnippet(content: string, title: string, maxChars: number) {
  return (
    capSnippet(content, maxChars, undefined).trim() || capSnippet(title, maxChars, undefined).trim()
  );
}

function getSnippetFallbacks(notePaths: string[], maxChars: number): Map<string, string> {
  if (notePaths.length === 0 || maxChars <= 0) return new Map();

  assertSearchStorageReady();
  const uniquePaths = Array.from(new Set(notePaths));
  const rows = readSnippetContents(uniquePaths, maxChars);

  return new Map(rows.map((row) => [row.path, openingSnippet(row.content, row.title, maxChars)]));
}

function getContextAroundMatch(
  noteContent: string,
  matchIndex: number,
  matchLength: number,
  windowSize: number,
): string {
  const contextBudget = Math.max(0, windowSize - matchLength);
  const beforeBudget = Math.floor(contextBudget / 2);
  const afterBudget = contextBudget - beforeBudget;
  const matchEnd = matchIndex + matchLength;
  // Count omission markers against the context budget, never against the link.
  const prefix = matchIndex > beforeBudget && beforeBudget >= 3 ? '...' : '';
  const suffix = matchEnd + afterBudget < noteContent.length && afterBudget >= 3 ? '...' : '';
  let start = Math.max(0, matchIndex - beforeBudget + prefix.length);
  let end = Math.min(noteContent.length, matchEnd + afterBudget - suffix.length);

  if (start > 0) {
    while (start < matchIndex && !/\s/.test(noteContent[start]!)) start++;
  }
  if (end < noteContent.length) {
    while (end > matchEnd && !/\s/.test(noteContent[end - 1]!)) end--;
  }

  return prefix + noteContent.slice(start, end).trim() + suffix;
}

function getMarkdownLinkContext(
  noteContent: string,
  sourcePath: string,
  linkedNotePath: string,
  windowSize = 300,
): string {
  const normalizedTarget = normalizeNotePath(linkedNotePath);
  const occurrences = extractMarkdownReferenceOccurrences(noteContent).localDestinations;
  for (const occurrence of occurrences) {
    const resolved = resolveMarkdownNoteLinks(
      sourcePath,
      [occurrence.destination],
      new Set([normalizedTarget]),
    );
    if (resolved.includes(normalizedTarget)) {
      return getContextAroundMatch(
        noteContent,
        occurrence.startOffset,
        occurrence.endOffset - occurrence.startOffset,
        windowSize,
      );
    }
  }

  return '';
}

function getCachedNoteContent(cache: Map<string, string>, notePath: string): string {
  const cached = cache.get(notePath);
  if (cached !== undefined) return cached;
  const note = readNoteContent(notePath);
  const content = note?.content ?? '';
  cache.set(notePath, content);
  return content;
}

// eslint-disable-next-line sonarjs/cognitive-complexity -- primary search aggregation pipeline, intentionally dense
function searchRelated(
  notePath: string,
  maxDepth: number,
  direction: 'outgoing' | 'backlinks' | 'both' = 'both',
  snippetLength = 300,
  linkType: 'wiki' | 'markdown' | 'all' = 'wiki',
): SearchResult[] {
  assertSearchStorageReady();
  const sourcePath = normalizeNotePath(notePath);
  const results: SearchResult[] = [];
  const resultIndexes = new Map<string, number>();
  const contentCache = new Map<string, string>();
  const wikiContexts = new Map<string, Map<string, string>>();

  function wikiContext(content: string, from: string, to: string): string {
    let contexts = wikiContexts.get(from);
    if (!contexts) {
      contexts = new Map();
      const resolve = createWikiTargetResolver(readWikiContextNotes(from));
      for (const { target, start, end } of wikilinkOccurrences(content)) {
        const match = resolve(target, from);
        if (match && !contexts.has(match)) {
          contexts.set(match, getContextAroundMatch(content, start, end - start, snippetLength));
        }
      }
      wikiContexts.set(from, contexts);
    }
    return contexts.get(to) ?? '';
  }

  const makeResult = (notePth: string, depth: number, snippet: string): SearchResult | null => {
    const note = readNoteIdentity(notePth);
    if (!note) return null;
    let tags: string[];
    try {
      tags = JSON.parse(note.tags || '[]') as string[];
    } catch {
      tags = [];
    }
    return {
      path: note.path,
      title: note.title ?? '',
      tags,
      aliases: parseAliases(note.aliases),
      score: 1 / (1 + Math.abs(depth)),
      depth,
      snippet,
      matchedBy: depth === 0 ? ['source'] : depth > 0 ? ['link'] : ['backlink'],
      links: [],
      backlinks: [],
      markdownLinks: [],
      markdownBacklinks: [],
      urls: [],
      scores: { semantic: null, bm25: null, fuzzy_title: null, hybrid: null },
    };
  };

  // Source note at depth 0
  const source = makeResult(sourcePath, 0, '');
  if (!source) return [];
  results.push(source);
  resultIndexes.set(sourcePath, 0);

  const addOrMergeResult = (
    notePth: string,
    depth: number,
    snippet: string,
    matchedBy: 'link' | 'backlink' | 'markdown_link' | 'markdown_backlink',
  ): boolean => {
    const existingIndex = resultIndexes.get(notePth);
    if (existingIndex !== undefined) {
      const existing = results[existingIndex]!;
      const existingAbs = Math.abs(existing.depth ?? 0);
      const nextAbs = Math.abs(depth);
      if (nextAbs < existingAbs) {
        const replacement = makeResult(notePth, depth, snippet);
        if (!replacement) return false;
        replacement.matchedBy = [matchedBy];
        results[existingIndex] = replacement;
        return false;
      }
      if (nextAbs === existingAbs && !existing.matchedBy.includes(matchedBy)) {
        existing.matchedBy.push(matchedBy);
      }
      return false;
    }

    const r = makeResult(notePth, depth, snippet);
    if (!r) return false;
    r.matchedBy = [matchedBy];
    resultIndexes.set(notePth, results.length);
    results.push(r);
    return true;
  };

  const getOutgoingEdges = (
    frontierPaths: string[],
  ): Map<string, Array<{ path: string; matchedBy: 'link' | 'markdown_link' }>> => {
    const edges = new Map<string, Array<{ path: string; matchedBy: 'link' | 'markdown_link' }>>();
    for (const frontierPath of frontierPaths) edges.set(frontierPath, []);
    if (linkType === 'wiki' || linkType === 'all') {
      const wikiLinks = getOutgoingLinksForPaths(frontierPaths);
      for (const frontierPath of frontierPaths) {
        for (const target of wikiLinks.get(frontierPath) ?? []) {
          edges.get(frontierPath)!.push({ path: target, matchedBy: 'link' });
        }
      }
    }
    if (linkType === 'markdown' || linkType === 'all') {
      const markdownLinks = getMarkdownLinksForPaths(frontierPaths).links;
      for (const frontierPath of frontierPaths) {
        for (const target of markdownLinks.get(frontierPath) ?? []) {
          edges.get(frontierPath)!.push({ path: target, matchedBy: 'markdown_link' });
        }
      }
    }
    return edges;
  };

  const getBacklinkEdges = (
    frontierPaths: string[],
  ): Map<string, Array<{ path: string; matchedBy: 'backlink' | 'markdown_backlink' }>> => {
    const edges = new Map<
      string,
      Array<{ path: string; matchedBy: 'backlink' | 'markdown_backlink' }>
    >();
    for (const frontierPath of frontierPaths) edges.set(frontierPath, []);
    if (linkType === 'wiki' || linkType === 'all') {
      const wikiBacklinks = getBacklinksForPaths(frontierPaths);
      for (const frontierPath of frontierPaths) {
        for (const source of wikiBacklinks.get(frontierPath) ?? []) {
          edges.get(frontierPath)!.push({ path: source, matchedBy: 'backlink' });
        }
      }
    }
    if (linkType === 'markdown' || linkType === 'all') {
      const markdownBacklinks = getMarkdownLinksForPaths(frontierPaths).backlinks;
      for (const frontierPath of frontierPaths) {
        for (const source of markdownBacklinks.get(frontierPath) ?? []) {
          edges.get(frontierPath)!.push({ path: source, matchedBy: 'markdown_backlink' });
        }
      }
    }
    return edges;
  };

  // Forward BFS — follow outgoing links (+depth)
  if (direction === 'outgoing' || direction === 'both') {
    const visitedFwd = new Set<string>([sourcePath]);
    let frontier = [sourcePath];
    for (let d = 1; d <= maxDepth; d++) {
      const next: string[] = [];
      const linksByParent = getOutgoingEdges(frontier);
      for (const parentPath of frontier) {
        for (const edge of linksByParent.get(parentPath) ?? []) {
          const parentContent = getCachedNoteContent(contentCache, parentPath);
          const snippet =
            edge.matchedBy === 'markdown_link'
              ? getMarkdownLinkContext(parentContent, parentPath, edge.path, snippetLength)
              : wikiContext(parentContent, parentPath, edge.path);
          addOrMergeResult(edge.path, d, snippet, edge.matchedBy);
          if (visitedFwd.has(edge.path)) continue;
          visitedFwd.add(edge.path);
          if (resultIndexes.has(edge.path)) next.push(edge.path);
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
  }

  // Backward BFS — follow backlinks (-depth)
  if (direction === 'backlinks' || direction === 'both') {
    const visitedBwd = new Set<string>([sourcePath]);
    let frontier = [sourcePath];
    for (let d = 1; d <= maxDepth; d++) {
      const next: string[] = [];
      const backlinksByParent = getBacklinkEdges(frontier);
      for (const parentPath of frontier) {
        for (const edge of backlinksByParent.get(parentPath) ?? []) {
          const fromContent = getCachedNoteContent(contentCache, edge.path);
          const snippet =
            edge.matchedBy === 'markdown_backlink'
              ? getMarkdownLinkContext(fromContent, edge.path, parentPath, snippetLength)
              : wikiContext(fromContent, edge.path, parentPath);
          addOrMergeResult(edge.path, -d, snippet, edge.matchedBy);
          if (visitedBwd.has(edge.path)) continue;
          visitedBwd.add(edge.path);
          if (resultIndexes.has(edge.path)) next.push(edge.path);
        }
      }
      frontier = next;
      if (frontier.length === 0) break;
    }
  }

  // Sort: -N ... -1, 0, +1 ... +N
  results.sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0));

  // Populate links/backlinks for all results
  const paths = results.map((r) => r.path);
  const { links, backlinks } = getLinksForPaths(paths);
  const markdown = getMarkdownLinksForPaths(paths);
  const urls = getUrlsForPaths(paths);
  for (const r of results) {
    r.links = links.get(r.path) ?? [];
    r.backlinks = backlinks.get(r.path) ?? [];
    r.markdownLinks = markdown.links.get(r.path) ?? [];
    r.markdownBacklinks = markdown.backlinks.get(r.path) ?? [];
    r.urls = urls.get(r.path) ?? [];
  }

  return results;
}

// ─── LRU cache ───────────────────────────────────────────
// Avoids redundant searches when the same query is repeated (common in MCP usage).
// Path-based lookups are cached by path:mtime so stale entries auto-invalidate.

class LRUCache<V> {
  private map = new Map<string, V>();
  constructor(private maxSize: number) {}

  get(key: string): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: string, val: V): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.maxSize) this.map.delete(this.map.keys().next().value!);
    this.map.set(key, val);
  }
}

// Limit what each of the 100 cache entries may retain from a catalog listing.
// This budget never limits the rows returned to the caller.
const MAX_CACHED_CATALOG_ROWS = 1000;
const searchCache = new LRUCache<{ results: SearchResult[]; sources: Map<string, string> }>(100);
function cachedResults(key: string) {
  const item = searchCache.get(key);
  if (!item) return;
  const reader = createNoteSourceReader(config.vaultPath);
  try {
    for (const [path, fingerprint] of item.sources)
      if (!fingerprint || reader.fingerprint(path) !== fingerprint) return;
  } catch {
    return;
  }
  return item.results;
}
// V8 slices and concatenations can pin the complete verified file long
// after the read burst expires. Copy just the strings kept in the result LRU.
function detached(value: string) {
  return Buffer.from(value, 'utf16le').toString('utf16le');
}

function cacheResults(key: string, results: SearchResult[]) {
  const sources = readDependencies();
  if (!sources || request.getStore()?.degraded) return;
  for (const result of results) {
    if (result.snippet) result.snippet = detached(result.snippet);
  }
  searchCache.set(key, { results, sources });
}

/** Ranked searches still need a finite retrieval pool for limit === 0. */
const UNLIMITED_RESULTS = 10000;

function cacheKey(input: string, options: SearchOptions): string {
  const scopeStr = Array.isArray(options.scope) ? options.scope.join(',') : (options.scope ?? '');
  const tagStr = Array.isArray(options.tag) ? options.tag.join(',') : (options.tag ?? '');
  const fmStr = Array.isArray(options.frontmatter)
    ? options.frontmatter.join(',')
    : (options.frontmatter ?? '');
  // Include reranker model so that changing RERANKER_MODEL invalidates the cache
  const rerankStr = options.rerank ? config.rerankerModel : '';
  const queriesStr = options.queries && options.queries.length > 1 ? options.queries.join('|') : '';
  const anchorsStr =
    (options.documents === false ? 'legacy' : '') +
    (options.ext ?? '') +
    (options.anchors ? 'a' : '') +
    (options.pdf === false ? 'm' : '');
  // Two-component version:
  //   getDbVersion() — shared via SQLite settings; any process that modifies the DB
  //                    bumps it, invalidating caches in all other processes.
  //   localVersion   — in-process counter; bumpIndexVersion() for test-suite isolation.
  return `v${getDbVersion()}_${getIndexVersion()}\0${activeModelName()}\0${getStoredModel()}\0${input}\0${options.mode ?? ''}\0${scopeStr}\0${options.limit ?? ''}\0${options.threshold ?? ''}\0${tagStr}\0${fmStr}\0${options.snippetLength ?? ''}\0${options.notePath ?? ''}\0${rerankStr}\0${queriesStr}\0${anchorsStr}`;
}

export async function search(input: string, options: SearchOptions = {}): Promise<SearchResult[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const version = getDbVersion();
    const generation = getIndexVersion();
    const results = await request.run({ degraded: false }, () =>
      withDocumentReads(() => runSearch(input, options)),
    );
    if (getDbVersion() === version && generation === getIndexVersion()) return results;
  }
  throw new Error('The index changed repeatedly during search. Retry the query.');
}
// eslint-disable-next-line sonarjs/cognitive-complexity -- primary search entry-point; complexity is inherent in the multi-mode, multi-filter pipeline
async function runSearch(input: string, options: SearchOptions): Promise<SearchResult[]> {
  const mode = options.mode ?? 'hybrid';
  const limit = options.limit ?? 10;
  const threshold = options.threshold ?? 0.0;
  const noLimit = limit === 0;
  const snippetLength = options.snippetLength ?? 300;

  if ((options.window || options.offset || options.occurrences) && options.within === undefined)
    throw new Error('An exact path is required for passage requests.');
  if (options.within !== undefined) {
    const hits = await searchPassages(input, options, documentFilter(options), embedQuery);
    const file = hits[0]?.path;
    if (
      file &&
      readDependencies()?.get(file) !== createNoteSourceReader(config.vaultPath).fingerprint(file)
    )
      throw new Error('Document changed. Run ohs reindex.');
    return hits.map((hit, index) => {
      const result = toSearchResult(hit);
      if (!hit.window) result.snippet = capSnippet(hit.snippet, snippetLength, hit.hit);
      result.rank = index + 1;
      return result;
    });
  }

  // Path-based lookup when --path is given explicitly, OR when related mode is
  // requested and the input looks like a note path (allows the shorthand
  // `search('note.md', { related: true })` used in tests and the MCP server).
  // We intentionally do NOT apply the heuristic for plain text queries: previously
  // `input.includes('/')` would silently redirect to searchSimilar and ignore --mode,
  // causing `ohs "some/path.md"` and `ohss "some/path.md"` to return identical results.
  const isPathLookup =
    options.notePath !== undefined ||
    (options.related === true &&
      (input.includes('/') || input.endsWith('.md') || isSectioned(input)));
  let resolvedPath = options.notePath ?? input;
  if (isPathLookup) {
    const resolution = resolveNotePath(resolvedPath);
    if (resolution?.type === 'ambiguous') {
      throw new AmbiguousNotePathError(resolvedPath, resolution.candidates);
    }
    if (resolution?.type === 'resolved') {
      resolvedPath = resolution.path;
    }
  }

  // Related mode: graph traversal, skip the normal search pipeline
  if (isPathLookup && options.related) {
    const maxDepth = options.depth ?? 1;
    const direction = options.direction ?? 'both';
    const linkType = options.linkType ?? 'wiki';
    const scopeStr = Array.isArray(options.scope) ? options.scope.join(',') : (options.scope ?? '');
    const tagStr = Array.isArray(options.tag) ? options.tag.join(',') : (options.tag ?? '');
    const fmStr = Array.isArray(options.frontmatter)
      ? options.frontmatter.join(',')
      : (options.frontmatter ?? '');
    const key = `related${options.documents === false ? 'legacy' : ''}${options.ext ?? ''}${options.pdf === false ? 'm' : ''}\0v${getDbVersion()}_${getIndexVersion()}\0${resolvedPath}\0${maxDepth}\0${direction}\0${linkType}\0${snippetLength}\0${scopeStr}\0${tagStr}\0${fmStr}`;
    const cached = cachedResults(key);
    if (cached) return cached;
    let related = searchRelated(resolvedPath, maxDepth, direction, snippetLength, linkType);
    if (options.ext) related = related.filter((r) => extension(r.path) === options.ext);
    if (options.documents === false) related = related.filter((r) => !isBook(r.path));
    if (options.pdf === false) related = related.filter((r) => !isPdf(r.path));
    // Apply scope, tag, and frontmatter filters (related bypasses the normal pipeline)
    if (hasFilterValue(options.scope)) {
      related = related.filter((r) => matchesScopeFilter(r.path, options.scope!));
    }
    if (hasFilterValue(options.tag)) {
      const allowedPaths = filterNotePathsByTag(
        related.map((result) => result.path),
        options.tag!,
      );
      related = related.filter((result) => allowedPaths.has(result.path));
    }
    if (hasFilterValue(options.frontmatter)) {
      const allowedPaths = filterNotePathsByFrontmatter(
        related.map((result) => result.path),
        options.frontmatter!,
      );
      related = related.filter((result) => allowedPaths.has(result.path));
    }
    const fallbackSnippets = getSnippetFallbacks(
      // Only a verified PDF page may supply a PDF excerpt. Keep link context from the referring note.
      related.filter((r) => !r.snippet && !isSectioned(r.path)).map((r) => r.path),
      snippetLength,
    );
    // A longer excerpt from the destination would hide the actual source link.
    for (const r of related) {
      if (!r.snippet) r.snippet = fallbackSnippets.get(r.path) ?? '';
      if (r.snippet.length > snippetLength) {
        const cutsPair = snippetLength > 0 && r.snippet.codePointAt(snippetLength - 1)! > 0xffff;
        r.snippet = r.snippet.slice(0, cutsPair ? snippetLength - 1 : snippetLength);
      }
    }
    related.forEach((r, i) => {
      r.rank = i + 1;
    });
    cacheResults(key, related);
    return related;
  }

  if (
    !input &&
    !isPathLookup &&
    [options.frontmatter, options.tag, options.scope, options.ext].some(hasFilterValue)
  ) {
    const predicate = documentFilter(options, 'filter-only');
    // Keep literal commas distinct from separators between multiple filter values.
    const key = JSON.stringify([
      'catalog',
      getDbVersion(),
      getIndexVersion(),
      limit,
      predicate.sql,
      predicate.params,
    ]);
    const cached = cachedResults(key);
    if (cached) return cached;

    const rows = listNoteIdentities(predicate, limit);
    const results = Array.from(rows, (row, i) => {
      const result = toSearchResult({
        path: row.path,
        title: row.title ?? '',
        tags: row.tags ?? '[]',
        aliases: row.aliases,
        snippet: '',
        score: 1,
        scores: { hybrid: 1 },
      });
      result.rank = i + 1;
      return result;
    });
    if (results.length <= MAX_CACHED_CATALOG_ROWS) cacheResults(key, results);
    return results;
  }

  // For path lookups, include mtime in cache key so stale entries auto-invalidate
  let key = cacheKey(resolvedPath, options);
  if (isPathLookup) {
    const note = getNoteByPath(normalizeNotePath(resolvedPath));
    if (note) key += `\0${note.mtime}`;
  }
  const cached = cachedResults(key);
  if (cached) {
    // A warm cache must still report an incompatible query provider. Rebuilds
    // invalidate by db_version; this also covers cached lexical-only fallback.
    try {
      if (!isPathLookup && (mode === 'semantic' || mode === 'hybrid'))
        assertEmbeddingModelCompatible(activeModelName());
      return cached;
    } catch (error) {
      if (mode !== 'hybrid' || !(error instanceof EmbeddingModelMismatchError)) throw error;
      // Recompute the lexical fallback below, where the failure is reported.
    }
  }

  let results: RawResult[];

  const retrievalLimit = noLimit ? UNLIMITED_RESULTS : limit;

  // Built ONCE and threaded into every retrieval arm, so the filter narrows the pool
  // the query itself scans instead of trimming an already-truncated result list. A
  // narrow filter used to return nothing at a small limit for exactly that reason.
  const predicate = documentFilter(options);

  if (isPathLookup) {
    results = await searchSimilar(resolvedPath, retrievalLimit, predicate);
  } else if (options.queries && options.queries.length > 1) {
    // Multi-query fan-out: run each query in parallel, merge via RRF, then rerank once.
    // Each sub-search uses a larger candidate pool so RRF has enough signal to rank correctly.
    const candidateLimit = Math.max(retrievalLimit * 2, 20);
    const perQueryResults = await Promise.all(
      options.queries.map((q) =>
        searchByQuery(
          q,
          mode,
          candidateLimit,
          snippetLength,
          options.rerank ? 'defer' : false,
          options.anchors ?? false,
          predicate,
        ),
      ),
    );
    results = measureSearchStageSync('rrfFusion', () => rrfFusion(perQueryResults, 60));
    // Populate scores.hybrid on merged results (mirrors single-query hybrid path)
    for (const r of results) {
      r.scores.hybrid = r.score;
    }
    // Rerank after full merge — only in hybrid mode
    if (options.rerank) {
      if (mode !== 'hybrid') {
        process.stderr.write('Reranking is only supported in hybrid mode. Ignoring --rerank.\n');
      } else {
        results = await measureSearchStage('rerank', () =>
          applyRerank(results, options.queries![0]!, candidateLimit),
        );
      }
    }
  } else {
    results = await searchByQuery(
      input,
      mode,
      retrievalLimit,
      snippetLength,
      options.rerank ?? false,
      options.anchors ?? false,
      predicate,
    );
  }

  let selected = applyThreshold(results, threshold);
  if (!noLimit) selected = selected.slice(0, limit);
  if (selected.some((r) => isSectioned(r.path))) await loadPdfMatches(selected, snippetLength > 0);
  // Preserve the best evidence and lexical alternatives. Limit exact
  // follow-up to the leading two documents, never the whole candidate pool.
  for (const hit of selected.slice(0, 2)) {
    const vector = passageQueries.get(hit);
    if (!vector || !hit.page || !snippetLength || !hit.vectorPage) continue;
    const pages = new Set([hit.page, ...(hit.pages ?? [])]);
    for (const page of densePages(hit.path, vector)) {
      pages.add(page);
      if (pages.size === 5) break;
    }
    if (pages.size > 1) hit.pages = [...pages].slice(1);
  }
  if (selected.some((hit) => hit.annotation)) {
    for (const hit of selected) if (hit.annotation) hit.score = Math.min(1, hit.score * 1.03);
    selected.sort((a, b) => b.score - a.score);
  }
  const { filteredResults, final } = measureSearchStageSync('filterAndFormat', () => {
    // Scope, tag and frontmatter are pushed into every retrieval arm as a SQL
    // predicate, so there is nothing left for them to trim here. applyThreshold
    // STAYS: it is a score cutoff, cannot be expressed as a predicate over `notes`,
    // and deleting it silently turns --threshold into a no-op. It must keep running
    // BEFORE the final slice, or a below-threshold result would consume a slot.
    const filteredResults = selected;

    const missing: string[] = [];
    for (const raw of filteredResults) {
      loadMatch(raw);
      if (isSectioned(raw.path)) continue;
      if (options.anchors) focusMarkdownPassage(raw, snippetLength);
      for (const anchor of [raw.semanticAnchor, raw.bm25Anchor]) {
        if (!anchor) continue;
        anchor.matchText = detached(anchor.matchText);
        if (anchor.headingPath) anchor.headingPath = detached(anchor.headingPath);
      }
      const needsOpening =
        !(options.anchors && (raw.semanticAnchor || raw.bm25Anchor)) &&
        raw.snippet.length < snippetLength &&
        (!raw.hit || raw.hit.offset + raw.hit.end - raw.hit.start <= snippetLength);
      const large = takeLargeDocument(raw.path);
      if (large !== undefined) {
        // Preserve the usual opening fallback without a second file read.
        // V8 can otherwise retain the whole source through a tiny substring.
        if (needsOpening) {
          const opening = openingSnippet(large, raw.title, snippetLength);
          if (opening.length > raw.snippet.length) raw.snippet = opening;
        }
        delete raw.chunkText;
        raw.snippet = detached(capSnippet(raw.snippet, snippetLength, raw.hit));
      } else if (needsOpening) missing.push(raw.path);
    }
    const paths = filteredResults.map((r) => r.path);
    const { links, backlinks } = getLinksForPaths(paths);
    const markdown = getMarkdownLinksForPaths(paths);
    const urls = getUrlsForPaths(paths);
    const fallbackSnippets = getSnippetFallbacks(missing, snippetLength);

    const final = filteredResults.map((r, i) => {
      const sr = toSearchResult(r);
      if (!sr.snippet || sr.snippet.length < snippetLength) {
        const fallback = fallbackSnippets.get(sr.path) ?? '';
        if (fallback.length > sr.snippet.length) sr.snippet = fallback;
      }
      if (sr.snippet.length > snippetLength)
        sr.snippet = capSnippet(sr.snippet, snippetLength, r.hit);
      return {
        ...sr,
        rank: i + 1,
        links: links.get(sr.path) ?? [],
        backlinks: backlinks.get(sr.path) ?? [],
        markdownLinks: markdown.links.get(sr.path) ?? [],
        markdownBacklinks: markdown.backlinks.get(sr.path) ?? [],
        urls: urls.get(sr.path) ?? [],
      };
    });

    return { filteredResults, final };
  });

  // Populate previewAnchors when requested (not for related mode — handled above)
  if (options.anchors) {
    for (let i = 0; i < final.length; i++) {
      const raw = filteredResults[i];
      if (!raw) continue;
      const anchors: MatchAnchor[] = [];
      if (raw.semanticAnchor) anchors.push(raw.semanticAnchor);
      if (raw.bm25Anchor) {
        // Deduplicate: skip BM25 anchor if it points to the same block as semantic
        if (!raw.semanticAnchor || raw.bm25Anchor.matchText !== raw.semanticAnchor.matchText) {
          anchors.push(raw.bm25Anchor);
        }
      }
      if (anchors.length > 0) {
        final[i]!.previewAnchors = anchors;
        final[i]!.primaryAnchorIndex = 0; // semantic (index 0) is always primary when present
      }
    }
  }

  // Another PDF or the reranker can take long enough for an earlier
  // source to change before the watcher publishes its next generation.
  const sources = readDependencies();
  if (sources?.size) {
    const reader = createNoteSourceReader(config.vaultPath);
    for (const result of final) {
      if (!result.page) continue;
      const fingerprint = sources.get(result.path);
      try {
        if (fingerprint && reader.fingerprint(result.path) === fingerprint) continue;
      } catch {
        // A removed directory or unsafe replacement also invalidates the page.
      }
      sources.set(result.path, '');
      delete result.annotation;
      delete result.page;
      delete result.pages;
      result.snippet = '';
    }
  }
  cacheResults(key, final);
  return final;
}

/**
 * For candidates that don't yet have chunkText (BM25/fuzzy results),
 * fetch the first chunk text from the DB. Mutates candidates in place.
 * better-sqlite3 is synchronous — no async needed.
 */
function fetchMissingChunkTexts(candidates: RawResult[]): void {
  const missingPaths = Array.from(
    new Set(
      candidates
        .filter((candidate) => !candidate.chunkText && !isSectioned(candidate.path))
        .map((candidate) => candidate.path),
    ),
  );
  if (missingPaths.length === 0) return;

  assertSearchStorageReady();
  const rows = readFirstChunkTexts(missingPaths);

  const chunkTexts = new Map(rows.map((row) => [row.path, row.text]));
  for (const candidate of candidates) {
    if (candidate.chunkText) continue;
    const chunkText = chunkTexts.get(candidate.path);
    if (chunkText) candidate.chunkText = chunkText;
  }
}

/**
 * Apply cross-encoder re-ranking to a candidate list.
 * `query` is used as the reranker prompt (use primary query for multi-query).
 * Mutates nothing — returns a new sorted array.
 */
async function applyRerank(
  results: RawResult[],
  query: string,
  candidateLimit: number,
): Promise<RawResult[]> {
  if (results.length <= 1) return results;
  try {
    const candidates = results.slice(0, candidateLimit);
    for (const candidate of candidates) loadMatch(candidate, true);
    if (candidates.some((r) => isSectioned(r.path))) await loadPdfMatches(candidates);
    fetchMissingChunkTexts(candidates); // sync — better-sqlite3 has no async API
    const rerankScores = await reranker.scoreAll(
      query,
      candidates.map((c): RerankCandidate => ({
        title: c.title,
        chunkText: c.chunkText,
        snippet: c.snippet,
      })),
      { requireScores: true },
    );
    // Position-aware blending: mix normalized hybrid score with sigmoid(logit).
    // Pre-rerank hybrid position determines how much we trust retrieval vs reranker:
    //   ranks  0-9  → 75% hybrid + 25% reranker  (high retrieval confidence)
    //   ranks 10-19 → 60% hybrid + 40% reranker
    //   ranks 20+   → 40% hybrid + 60% reranker  (low retrieval confidence)
    // Hybrid scores are min-max normalized within the candidate batch so both
    // signals live in [0, 1] before blending.
    const withLogits = candidates.map((c, i) => ({
      c,
      logit: rerankScores[i] ?? 0,
      origRank: i,
    }));

    const hybridScores = withLogits.map(({ c }) => c.scores.hybrid ?? c.score);
    const minH = Math.min(...hybridScores);
    const maxH = Math.max(...hybridScores);
    const rangeH = maxH - minH || 1; // guard against single-candidate edge case

    const blended = withLogits.map(({ c, logit, origRank }) => {
      const normHybrid = ((c.scores.hybrid ?? c.score) - minH) / rangeH;
      const sigmaScore = 1 / (1 + Math.exp(-logit));
      const w = origRank < 10 ? 0.75 : origRank < 20 ? 0.6 : 0.4;
      return { c, score: w * normHybrid + (1 - w) * sigmaScore };
    });

    blended.sort((a, b) => b.score - a.score);
    return blended.map(({ c, score }) => ({ ...c, score }));
  } catch (err) {
    reportFallback(
      `Reranking failed: ${err instanceof Error ? err.message : String(err)}. Returning original order.`,
    );
    return results;
  }
}

async function searchByQuery(
  query: string,
  mode: string,
  limit: number,
  snippetLength: number,
  rerank: boolean | 'defer' = false,
  buildAnchors = false,
  predicate?: FilterPredicate,
): Promise<RawResult[]> {
  if (rerank === true && mode !== 'hybrid') {
    process.stderr.write('Reranking is only supported in hybrid mode. Ignoring --rerank.\n');
    rerank = false;
  }

  if (mode === 'fulltext') {
    return measureSearchStageSync('bm25', () =>
      searchBm25(query, limit, snippetLength, buildAnchors, predicate, true),
    );
  }

  if (mode === 'title') {
    // Fetch a larger candidate pool from FTS (BM25 order ≠ adjustedScore order),
    // then re-sort by adjustedScore and slice. Without this, notes ranked low by
    // BM25 but with high trigram overlap (e.g. exact title match) would be silently
    // dropped before scoring. Only done for title mode — hybrid uses rrfFusion which
    // depends on the original BM25 ordering from searchFuzzyTitle.
    const candidates = measureSearchStageSync('fuzzyTitle', () =>
      searchFuzzyTitle(query, Math.max(limit * 5, 50), predicate),
    );
    return candidates.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  if (mode === 'semantic') {
    const modelName = activeModelName();
    assertEmbeddingModelCompatible(modelName);
    const f32 = await embedQuery(query);
    // If embedding permanently failed after retries, return empty rather than
    // polluting results with uniform zero-vector scores.
    if (!f32) return [];
    return searchVector(f32, modelName, limit, predicate, undefined, query);
  }

  // hybrid: RRF fusion of all three
  // embedQuery() retries on transient failures; on permanent failure it returns null
  // and vectorResults becomes [], so RRF degrades to BM25 + fuzzy (still useful).
  //
  // Use a minimum candidate pool for sub-queries so RRF has enough signal to rank
  // correctly even when limit=1. Without this, each sub-query returns only its own
  // #1 result and a strong consensus candidate can disappear altogether.
  // The caller (search()) already slices to `limit` after filtering.
  const candidateLimit = Math.max(limit, 20);
  const modelName = activeModelName();
  let vectorResults: RawResult[] = [];
  try {
    assertEmbeddingModelCompatible(modelName);
    const f32 = await embedQuery(query);
    if (f32)
      vectorResults = searchVector(f32, modelName, candidateLimit, predicate, undefined, query);
  } catch (error) {
    if (!(error instanceof EmbeddingModelMismatchError)) throw error;
    reportFallback(`Vector search failed: ${error.message}`);
  }
  const compact = !rerank && vectorResults.length > 0;
  const bm25Results = measureSearchStageSync('bm25', () =>
    searchBm25(
      query,
      candidateLimit,
      snippetLength,
      buildAnchors,
      predicate,
      compact ? 'hybrid' : true,
    ),
  );
  const fuzzyResults = measureSearchStageSync('fuzzyTitle', () =>
    searchFuzzyTitle(query, candidateLimit, predicate, compact),
  );
  const literal =
    compact && bm25Results.length && hasIndexedPdf()
      ? uniquePhrase(query, bm25Results, snippetLength, buildAnchors, predicate)
      : [];
  let results = measureSearchStageSync('rrfFusion', () =>
    fuseHybrid(query, vectorResults, bm25Results, fuzzyResults, compact, literal),
  );

  // Populate scores.hybrid for hybrid mode — always, regardless of rerank flag
  for (const r of results) {
    r.scores.hybrid = r.score;
  }

  if (rerank === true) {
    results = await measureSearchStage('rerank', () => applyRerank(results, query, candidateLimit));
  }

  return results;
}

/**
 * Source vectors for a similarity lookup.
 *
 * Prefers the chunk embeddings stored at index time — re-embedding would truncate
 * long notes (the local model caps at 512 tokens). Falls back to re-embedding the
 * whole note only when it was indexed without embeddings, e.g. the API was down.
 *
 * The "already known" set (the note itself plus everything it links to) is NOT
 * resolved here: it is pushed into the KNN as a SQL restriction, so it narrows the
 * pool the query scans instead of eating into an already-truncated top-N.
 */
async function getSimilaritySource(normalizedPath: string): Promise<{
  embeddings: Float32Array[];
  modelName: string | null;
} | null> {
  const note = getNoteByPath(normalizedPath);
  if (!note) return null;

  const stored = getChunkEmbeddingSourceByPath(normalizedPath);
  if (stored.embeddings.length > 0) return stored;

  const modelName = activeModelName();
  const current = readNoteContent(normalizedPath);
  if (!current) return null;
  const f32 = await embedQuery(`${note.title}\n\n${current.content}`);
  if (!f32) return null;
  return { embeddings: [f32], modelName };
}

/**
 * KNN similarity to a note, with the tag/scope/frontmatter filter and the
 * self+outgoing-link exclusion both applied INSIDE the KNN.
 *
 * There is no `limit + 1` over-fetch: it existed only to absorb self-exclusion after
 * the fact, and the exclusion is now part of the query.
 */
async function searchSimilar(
  notePath: string,
  limit: number,
  predicate?: FilterPredicate,
): Promise<RawResult[]> {
  // macOS stores filenames as NFD; normalize to match DB paths
  const normalizedPath = normalizeNotePath(notePath);
  const source = await getSimilaritySource(normalizedPath);
  if (!source) return [];

  return searchVector(source.embeddings, source.modelName, limit, predicate, normalizedPath);
}

function extractOriginalBody(raw: string, notePath: string): string {
  try {
    return extractMarkdownNote(raw, path.basename(notePath, '.md')).content;
  } catch (error) {
    throw new Error(`Cannot read note ${notePath}: invalid Markdown frontmatter`, {
      // eslint-disable-next-line preserve-caught-error -- The original YAML cause contains note text.
      cause: { name: error instanceof Error ? error.name : 'ParseError' },
    });
  }
}

/**
 * Fetch current source bodies and indexed metadata by vault-relative path.
 * On path/source miss: returns found:false with top-3 fuzzy title suggestions.
 * Results are returned in the same order as the input paths array.
 */
export function readNotes(
  paths: string[],
  options: { snippetLength?: number; related?: boolean } = {},
): ReadResult[] {
  const { snippetLength, related = true } = options;
  const results: ReadResult[] = [];
  const sourceReader = createNoteSourceReader(config.vaultPath);

  for (const inputPath of paths) {
    const normalizedPath = normalizeNotePath(inputPath);
    const note = getNoteByPath(normalizedPath);
    const sourceContent = note ? sourceReader.read(note.path) : null;

    if (!note || sourceContent === null) {
      const basename = path.basename(inputPath, '.md');
      const suggestions = searchFuzzyTitle(basename, 3)
        .map((r) => r.path)
        .filter((suggestion) => suggestion !== normalizedPath);
      results.push({ path: inputPath, found: false, suggestions });
      continue;
    }

    let tags: string[];
    try {
      tags = JSON.parse(note.tags || '[]') as string[];
    } catch {
      tags = [];
    }

    const aliases = parseAliases(note.aliases);
    let content = extractOriginalBody(sourceContent, note.path);
    if (snippetLength !== undefined && content.length > snippetLength) {
      content = content.slice(0, snippetLength);
    }

    let links: string[] = [];
    let backlinks: string[] = [];
    let markdownLinks: string[] = [];
    let markdownBacklinks: string[] = [];

    if (related) {
      const linkMap = getLinksForPaths([normalizedPath]);
      links = linkMap.links.get(normalizedPath) ?? [];
      backlinks = linkMap.backlinks.get(normalizedPath) ?? [];
      const markdownMap = getMarkdownLinksForPaths([normalizedPath]);
      markdownLinks = markdownMap.links.get(normalizedPath) ?? [];
      markdownBacklinks = markdownMap.backlinks.get(normalizedPath) ?? [];
    }
    const urls = getUrlsForPaths([normalizedPath]).get(normalizedPath) ?? [];

    results.push({
      path: note.path,
      found: true,
      title: note.title ?? '',
      aliases,
      tags,
      content,
      links,
      backlinks,
      markdownLinks,
      markdownBacklinks,
      urls,
    });
  }

  return results;
}

/** Keep the synchronous Markdown reader compatible. PDF reads are explicit,
 * page-bounded and may have to start a local OCR process. */
export async function readDocuments(
  paths: string[],
  options: { page?: number; snippetLength?: number; related?: boolean } = {},
) {
  if (!paths.some(isPdf)) return readNotes(paths, options);
  const results: (ReadResult & { page?: number })[] = [];
  for (const input of paths) {
    const path = normalizeNotePath(input);
    const note = isPdf(path) ? getNoteByPath(path) : undefined;
    if (!note) {
      results.push(...readNotes([input], options));
      continue;
    }
    const page = options.page ?? 1;
    const content = await readPdf(path, page);
    const links = options.related === false ? undefined : getLinksForPaths([path]);
    const markdown = options.related === false ? undefined : getMarkdownLinksForPaths([path]);
    results.push({
      found: true,
      path,
      page,
      title: note.title,
      aliases: parseAliases(note.aliases),
      tags: [],
      content: capSnippet(content, Math.min(options.snippetLength ?? 2000, 16000), undefined),
      links: links?.links.get(path) ?? [],
      backlinks: links?.backlinks.get(path) ?? [],
      markdownLinks: markdown?.links.get(path) ?? [],
      markdownBacklinks: markdown?.backlinks.get(path) ?? [],
      urls: [],
    });
  }
  return results;
}
