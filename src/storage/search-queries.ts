import type { FilterPredicate } from '../contracts/filter-predicate.js';
import { assertEmbeddingModelCompatible, getDb } from './db.js';
import { documentText, fragmentText, type FragmentRow } from './document-text.js';
import { renderMatch } from './snippets.js';

export interface PageMatch {
  page: number;
  region?: readonly [number, number, number, number];
  fragment: string;
}
type FtsRow = {
  paged: number;
  path: string;
  title: string;
  tags: string;
  aliases: string | null;
  rank: number;
};

/**
 * The `AND <predicate>` fragment and the params to splice, or empty strings/arrays when
 * no filter is active.
 *
 * An inactive filter MUST contribute a byte-identical SQL string. Not for statement
 * reuse — better-sqlite3 has no SQL-text statement cache, every db.prepare() compiles
 * afresh — but because identical text is what keeps the unfiltered path's query plan and
 * its output stable, which is the property the frozen output capture pins. An
 * unconditional `AND 1` would hand SQLite a different statement to plan on every
 * unfiltered query in the codebase for no gain.
 */
function filterFragment(predicate: FilterPredicate | undefined): {
  clause: string;
  params: Array<string | number>;
} {
  if (predicate === undefined || predicate.isEmpty) return { clause: '', params: [] };
  return { clause: ` AND ${predicate.sql}`, params: predicate.params };
}

export function prepareBm25Rows(
  limit: number,
  snippetLength: number,
  markStart: string,
  markEnd: string,
  predicate?: FilterPredicate,
) {
  const db = getDb();
  const numTokens = Math.max(10, Math.ceil(snippetLength / 4));
  const filter = filterFragment(predicate);
  const stmt = db.prepare<Array<string | number>, FtsRow>(`
    SELECT n.path,n.title,n.tags,n.aliases,EXISTS(SELECT 1 FROM chunks c WHERE c.note_id=n.id AND c.page IS NOT NULL) AS paged,bm25(notes_fts_bm25,10.0,5.0,1.0) AS rank
    FROM notes_fts_bm25 JOIN notes n ON n.id=notes_fts_bm25.rowid
    WHERE notes_fts_bm25 MATCH ?${filter.clause}
    ORDER BY rank LIMIT ?
  `);
  return (ftsQuery: string) =>
    stmt.all(ftsQuery, ...filter.params, limit).map((row) => ({
      ...row,
      render: () => {
        const { text, hash } = documentText(db, row.path);
        if (text === null) return { snippet: '', location: undefined };
        const { snippet, offset } = renderMatch(
          row,
          hash,
          text,
          ftsQuery,
          markStart,
          markEnd,
          numTokens,
          row.paged === 1,
        );
        return { snippet, location: offset < 0 ? undefined : locatePage(row.path, text, offset) };
      },
    }));
}

function locatePage(path: string, text: string, offset: number): PageMatch | undefined {
  const row = getDb()
    .prepare(
      `SELECT c.page,c.region,c.start,c.end FROM chunks c JOIN notes n ON n.id=c.note_id
 WHERE n.path=? AND c.start<=? AND c.end>? AND c.page IS NOT NULL ORDER BY c.chunk_index LIMIT 1`,
    )
    .get(path, offset, offset) as
    { page: number; region: string | null; start: number; end: number } | undefined;
  if (!row) return;
  return {
    page: row.page,
    region: row.region ? (JSON.parse(row.region) as PageMatch['region']) : undefined,
    fragment: text.slice(row.start, row.end),
  };
}

export function findExactAliasRows(query: string, limit: number, predicate?: FilterPredicate) {
  const db = getDb();
  const queryNfd = query.normalize('NFD').toLowerCase();
  const filter = filterFragment(predicate);

  return db
    .prepare(
      `
      SELECT DISTINCT n.path, n.title, n.tags, n.aliases
      FROM note_aliases a
      JOIN notes n ON n.id = a.note_id
      WHERE a.alias_norm = ?${filter.clause}
      LIMIT ?
    `,
    )
    .all(queryNfd, ...filter.params, limit) as Array<{
    path: string;
    title: string;
    tags: string;
    aliases: string | null;
  }>;
}

export function createFuzzyTitleReader(
  ftsQuery: string,
  limit: number,
  predicate?: FilterPredicate,
) {
  const db = getDb();
  const filter = filterFragment(predicate);
  return () => {
    return db
      .prepare(
        `
      SELECT n.path, n.title, n.tags, n.aliases,
             bm25(notes_fts_fuzzy) AS rank
      FROM notes_fts_fuzzy
      JOIN notes n ON n.id = notes_fts_fuzzy.rowid
      WHERE notes_fts_fuzzy MATCH ?${filter.clause}
      ORDER BY rank
      LIMIT ?
    `,
      )
      .all(ftsQuery, ...filter.params, limit) as Array<{
      path: string;
      title: string;
      tags: string;
      aliases: string | null;
      rank: number;
    }>;
  };
}

export function readNoteContent(notePath: string) {
  const { text } = documentText(getDb(), notePath);
  return text === null ? undefined : { content: text };
}

interface ChunkRow extends FragmentRow {
  chunk_index: number;
  char_start: number | null;
  char_end: number | null;
}
// Keys and offsets are UTF-16. SQLite substr() counts code points instead.
// Preserve the first heading match and the last unheaded match in source order.
export function readSnippetChunk(path: string, key: string) {
  const db = getDb();
  const { text } = documentText(db, path);
  const pos = text?.indexOf(key) ?? -1;
  if (pos < 0 || !text) return;
  const rows = db
    .prepare(
      `SELECT n.path,c.heading_path,c.heading_ranges,c.start,c.end,c.chunk_index,c.char_start,c.char_end
 FROM notes n JOIN chunks c ON c.note_id=n.id WHERE n.path=? AND c.end>=?
 ORDER BY c.chunk_index`,
    )
    .iterate(path, pos + key.length) as Iterable<ChunkRow>;
  let found;
  for (const row of rows) {
    if (!text.slice(row.start, row.end).includes(key)) continue;
    const headingPath = row.heading_ranges
      ? (fragmentText(db, row)?.heading ?? null)
      : row.heading_path;
    found = { headingPath, charStart: row.char_start, charEnd: row.char_end };
    if (headingPath) break;
  }
  return found;
}

/**
 * Hard ceiling sqlite-vec enforces on a KNN `k`. Exceeding it throws
 * "k value in knn query too large", which the catch below used to swallow into an
 * empty result — so any search with limit > 819 (k = limit * 5) silently returned
 * nothing, on every vault regardless of size. Clamp instead: k = 4096 already
 * over-fetches far past any sane result count, and the outer LIMIT does the trimming.
 */
const VEC_MAX_K = 4096;

export function createVectorReader(
  queryEmbedding: Float32Array,
  modelName: string | null,
  limit: number,
  predicate?: FilterPredicate,
  excludeLinkedFrom?: string,
) {
  // ── The vector arm's restriction form is the OPPOSITE of the FTS arms', and the
  // wrong one fails SILENTLY. sqlite-vec pre-filters a KNN ONLY when the restriction
  // is on its primary key as `vc.chunk_id IN (subquery)`. The correlated
  // `EXISTS (… WHERE nt.note_id = n.id …)` form — exactly what searchBm25 and
  // searchFuzzyTitle correctly use — compiles to a POST-filter here: k is taken first
  // and the restriction then throws the survivors away, so a narrow filter returns 0
  // rows instead of `limit`. Measured. Do NOT "harmonize" these two forms.
  // sqlite-vec applies a KNN restriction BEFORE taking k only when it is expressed
  // positively on the primary key, as `vc.chunk_id IN (subquery)`. `NOT IN` is NOT
  // recognized by that optimization: k is taken first and the exclusion then discards
  // the survivors, so a source note whose links fill the top-k returns nothing.
  // Measured. Everything therefore collapses into ONE positive `IN`, with the
  // exclusion carried inside it as a `NOT IN` over note ids — cheap there, because by
  // that point we are already inside a plain SQL subquery rather than the KNN itself.
  //
  // Do not "harmonize" this with the correlated EXISTS the FTS arms use: that form
  // compiles to a post-filter here and silently returns zero rows.
  const conditions: string[] = [];
  const extraParams: Array<string | number> = [];

  if (predicate !== undefined && !predicate.isEmpty) {
    // The predicate's clauses reference the alias `n`; inside this subquery the notes
    // table is aliased `n2` so it cannot shadow the outer join above.
    conditions.push(predicate.sql.replace(/\bn\./g, 'n2.'));
    extraParams.push(...predicate.params);
  }

  if (excludeLinkedFrom !== undefined) {
    // Driven from `links` rather than a correlated EXISTS: the correlated form forces
    // a full chunk scan and doubled the arm's cost (7.33 ms vs 4.94 ms on a 157-link
    // hub note). A bound parameter list is impossible — hub notes can have thousands
    // of links and such a list cannot be batched inside a single k-limited KNN.
    conditions.push(
      `c2.note_id NOT IN (
             SELECT n4.id FROM notes n4 WHERE n4.path = ?
             UNION
             SELECT n5.id FROM notes n5 JOIN links l ON l.to_path = n5.path WHERE l.from_path = ?)`,
    );
    extraParams.push(excludeLinkedFrom, excludeLinkedFrom);
  }

  const restrictions =
    conditions.length === 0
      ? []
      : [
          `vc.chunk_id IN (SELECT c2.id FROM chunks c2 JOIN notes n2 ON n2.id = c2.note_id WHERE ${conditions.join(' AND ')})`,
        ];

  const restrictionSql = restrictions.map((r) => `\n          AND ${r}`).join('');

  const db = getDb();
  return db.transaction(() => {
    assertEmbeddingModelCompatible(modelName);
    return (
      db
        .prepare(
          `
      WITH ranked AS (
        SELECT vc.chunk_id, vc.distance,
               c.note_id, c.chunk_index, c.start,c.end,c.heading_ranges,c.heading_path,
               c.char_start, c.char_end,
               n.path, n.title, n.tags, n.aliases,
               ROW_NUMBER() OVER (PARTITION BY c.note_id ORDER BY vc.distance, c.chunk_index) AS row_num
        FROM vec_chunks AS vc
        JOIN chunks c ON c.id = vc.chunk_id
        JOIN notes n ON n.id = c.note_id
        WHERE vc.embedding MATCH ?
          AND k = ?${restrictionSql}
      )
      SELECT chunk_id, distance, note_id, chunk_index,start,end,heading_ranges,heading_path,
             char_start, char_end, path, title, tags, aliases
      FROM ranked
      WHERE row_num = 1
      ORDER BY distance, chunk_index
      LIMIT ?
    `,
        )
        // `k` is validated by sqlite-vec BEFORE the pre-filter runs, so the VEC_MAX_K
        // clamp stays regardless of how narrow the restriction is.
        .all(queryEmbedding, Math.min(limit * 5, VEC_MAX_K), ...extraParams, limit) as Array<{
        chunk_id: number;
        distance: number;
        note_id: number;
        chunk_index: number;
        start: number;
        end: number;
        heading_ranges: string | null;
        heading_path: string | null;
        char_start: number | null;
        char_end: number | null;
        path: string;
        title: string;
        tags: string;
        aliases: string | null;
      }>
    );
  });
}

export function readFragment(row: FragmentRow) {
  return fragmentText(getDb(), row);
}

export function readSnippetContents(uniquePaths: string[], maxChars: number) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT path,title,excerpt FROM notes WHERE path IN (${uniquePaths.map(() => '?').join(',')})`,
    )
    .all(...uniquePaths) as { path: string; title: string; excerpt: string }[];
  return rows.map((row) => {
    if (row.excerpt.length >= maxChars) return { ...row, content: row.excerpt };
    const value = documentText(db, row.path);
    return { ...row, content: value.text ?? value.excerpt };
  });
}

export function readFirstChunkTexts(missingPaths: string[]) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT n.path,c.start,c.end,c.heading_path,c.heading_ranges
 FROM notes n JOIN chunks c ON c.id=(SELECT id FROM chunks WHERE note_id=n.id ORDER BY chunk_index LIMIT 1)
 WHERE n.path IN (${missingPaths.map(() => '?').join(',')})`,
    )
    .all(...missingPaths) as FragmentRow[];
  return rows.flatMap((row) => {
    const match = fragmentText(db, row);
    return match ? [{ path: row.path, text: match.text }] : [];
  });
}

// An indexed occurrence can only lead to a stored edge or to the source itself.
// Include the source so a self link cannot supply another note's excerpt.
export function readWikiContextNotes(source: string) {
  return getDb()
    .prepare(
      `SELECT path, title, aliases FROM notes
       WHERE path IN (SELECT to_path FROM links WHERE from_path = ? UNION ALL SELECT ?)
       ORDER BY id`,
    )
    .all(source, source) as { path: string; title: string; aliases: string | null }[];
}

export function readNoteIdentity(notePth: string) {
  const db = getDb();
  return db.prepare('SELECT path, title, tags, aliases FROM notes WHERE path = ?').get(notePth) as
    { path: string; title: string; tags: string; aliases: string | null } | undefined;
}

export function listNoteIdentities(FETCH_ALL: number) {
  const db = getDb();
  return db
    .prepare('SELECT path, title, tags, aliases FROM notes ORDER BY title ASC LIMIT ?')
    .all(FETCH_ALL) as Array<{
    path: string;
    title: string;
    tags: string;
    aliases: string | null;
  }>;
}

/** Preserve acquisition failure before callers enter their query fallback blocks. */
export function assertSearchStorageReady(): void {
  getDb();
}
