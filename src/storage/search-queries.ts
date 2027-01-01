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

// sqlite-vec caps the number of nearest chunks, not the number of documents.
const VEC_MAX_K = 4096;

type VectorHit = { chunk_id: number; distance: number; note_id: number; chunk_index: number };

type VectorMetadata = FragmentRow & {
  char_start: number | null;
  char_end: number | null;
  title: string;
  tags: string;
  aliases: string | null;
};

export function createVectorReader(
  queryEmbedding: Float32Array | readonly Float32Array[],
  modelName: string | null,
  limit: number,
  predicate?: FilterPredicate,
  excludeLinkedFrom?: string,
) {
  // sqlite-vec only pre-filters MATCH through a positive IN on its primary key.
  // Keep the predicate and all exclusions inside that one subquery.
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
      `n2.id NOT IN (
             SELECT n4.id FROM notes n4 WHERE n4.path = ?
             UNION
             SELECT n5.id FROM notes n5 JOIN links l ON l.to_path = n5.path WHERE l.from_path = ?)`,
    );
    extraParams.push(excludeLinkedFrom, excludeLinkedFrom);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  // Evaluate tag/link predicates once per note before walking its chunk index.
  const eligible = `FROM notes n2 CROSS JOIN chunks c2 ON c2.note_id = n2.id`;
  const restriction = where ? `AND vc.chunk_id IN (SELECT c2.id ${eligible} ${where})` : '';
  const db = getDb();

  // A full window with too few documents or a tie at the cutoff cannot certify
  // the top documents. Rank all eligible chunks in SQLite for that source only.
  function exact(query: Float32Array) {
    return db
      .prepare(
        `
      WITH distances AS MATERIALIZED (
        SELECT c2.id AS chunk_id, c2.note_id, c2.chunk_index,
               vec_distance_l2(vc.embedding, ?) AS distance
        ${eligible} JOIN vec_chunks vc ON vc.chunk_id = c2.id ${where}
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY note_id ORDER BY distance, chunk_index) AS rn
        FROM distances
      )
      SELECT chunk_id, distance, note_id, chunk_index FROM ranked WHERE rn = 1
      ORDER BY distance, chunk_index, note_id LIMIT ?
    `,
      )
      .all(query, ...extraParams, limit) as VectorHit[];
  }

  return db.transaction(() => {
    assertEmbeddingModelCompatible(modelName);
    const queries = queryEmbedding instanceof Float32Array ? [queryEmbedding] : queryEmbedding;
    const k = Math.min(limit * 5, VEC_MAX_K);
    // Share SQLite's eligible-id list across source vectors. Bound both the
    // number of bindings and the intermediate rows crossing into JS.
    const batchSize = Math.min(64, Math.floor(VEC_MAX_K / k));
    const winners = new Map<number, VectorHit>();
    let eligibleCount: number | undefined;
    for (let offset = 0; offset < queries.length; offset += batchSize) {
      const batch = queries.slice(offset, offset + batchSize);
      const values = batch.map((_, i) => `(${i}, ?)`).join(',');
      type Candidate = VectorHit & { i: number; hits: number; cutoff: number };
      const rows = db
        .prepare(
          `
        WITH input(i, q) AS (VALUES ${values}),
        ranked AS (
          SELECT input.i, vc.chunk_id, vc.distance, c.note_id, c.chunk_index,
                 count(*) OVER source AS hits, max(vc.distance) OVER source AS cutoff,
                 row_number() OVER (PARTITION BY input.i, c.note_id ORDER BY vc.distance, c.chunk_index) AS rn
          FROM input CROSS JOIN vec_chunks vc JOIN chunks c ON c.id = vc.chunk_id
          WHERE vc.embedding MATCH input.q AND k = ? ${restriction}
          WINDOW source AS (PARTITION BY input.i)
        ), docs AS (
          SELECT *, row_number() OVER (PARTITION BY i ORDER BY distance, chunk_index, note_id) AS position
          FROM ranked WHERE rn = 1
        )
        SELECT * FROM docs WHERE position <= ? ORDER BY i, position
      `,
        )
        .all(...batch, k, ...extraParams, limit) as Candidate[];
      const pools = batch.map((): Candidate[] => []);
      for (const row of rows) pools[row.i]!.push(row);
      for (const [i, pool] of pools.entries()) {
        const last = pool.at(-1);
        // A narrow filter can admit fewer documents than requested. Once
        // every eligible note is represented, only a boundary tie can matter.
        if (last?.hits === k && pool.length < limit) {
          eligibleCount ??= db
            .prepare(`SELECT count(*) FROM notes n2 ${where}`)
            .pluck()
            .get(...extraParams) as number;
        }
        const incomplete =
          last?.hits === k &&
          (pool.length < Math.min(limit, eligibleCount ?? limit) || last.distance === last.cutoff);
        const best = incomplete ? exact(batch[i]!) : pool;
        for (const hit of best) {
          const previous = winners.get(hit.note_id);
          if (!previous || hit.distance < previous.distance) winners.set(hit.note_id, hit);
        }
      }
    }

    const metadata = db.prepare(`
      SELECT c.start, c.end, c.heading_ranges, c.heading_path, c.char_start, c.char_end,
             n.path, n.title, n.tags, n.aliases
      FROM chunks c JOIN notes n ON n.id = c.note_id WHERE c.id = ?
    `);
    return [...winners.values()]
      .sort((a, b) => a.distance - b.distance)
      .slice(0, limit)
      .map(({ chunk_id, distance, note_id, chunk_index }) => ({
        chunk_id,
        distance,
        note_id,
        chunk_index,
        ...(metadata.get(chunk_id) as VectorMetadata),
      }));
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
