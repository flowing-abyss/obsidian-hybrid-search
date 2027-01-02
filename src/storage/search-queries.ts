import type { FilterPredicate } from '../contracts/filter-predicate.js';
import { assertEmbeddingModelCompatible, getDb } from './db.js';
import { documentText, fragmentText, projectedLine, type FragmentRow } from './document-text.js';
import { prepareRead } from './read-statement.js';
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
 * Omit inactive filters to preserve the unfiltered query plan.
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
  const stmt = prepareRead<FtsRow>(
    db,
    `
    SELECT n.path,n.title,n.tags,n.aliases,EXISTS(SELECT 1 FROM chunks c WHERE c.note_id=n.id AND c.page IS NOT NULL) AS paged,bm25(notes_fts_bm25,10.0,5.0,1.0) AS rank
    FROM notes_fts_bm25 JOIN notes n ON n.id=notes_fts_bm25.rowid
    WHERE notes_fts_bm25 MATCH ?${filter.clause}
    ORDER BY rank LIMIT ?
  `,
  );
  return (ftsQuery: string) =>
    stmt.all(ftsQuery, ...filter.params, limit).map((row) => ({
      ...row,
      render: () => {
        const { text, hash } = documentText(db, row.path);
        if (text === null) return { snippet: '', offset: -1, location: undefined };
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
        return {
          snippet,
          offset,
          location: !row.paged || offset < 0 ? undefined : locatePage(row.path, text, offset),
        };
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
  char_start: number | null;
  char_end: number | null;
}
// The selected token can fall anywhere in a window spanning several chunks.
// Use its projection offset, then return the chunk's original source ranges.
export function readSnippetChunk(path: string, offset: number) {
  const db = getDb();
  const row = prepareRead<ChunkRow>(
    db,
    `SELECT n.path,c.heading_path,c.heading_ranges,c.start,c.end,c.char_start,c.char_end
 FROM notes n JOIN chunks c ON c.note_id=n.id WHERE n.path=? AND c.start<=? AND c.end>?
 ORDER BY c.chunk_index LIMIT 1`,
  ).get(path, offset, offset);
  if (!row) return projectedLine(documentText(db, path), offset);
  const headingPath = row.heading_ranges
    ? (fragmentText(db, row)?.heading ?? null)
    : row.heading_path;
  return { headingPath, charStart: row.char_start, charEnd: row.char_end };
}

// sqlite-vec caps the number of nearest chunks, not the number of documents.
const VEC_MAX_K = 4096;

type VectorHit = { chunk_id: number; distance: number; note_id: number; chunk_index: number };

type VectorMetadata = FragmentRow & {
  page: number | null;
  region: string | null;
  char_start: number | null;
  char_end: number | null;
  title: string;
  tags: string;
  aliases: string | null;
};

// Rows are ordered by distance, chunk index and note ID. When vec0
// fills the window, unseen chunks can tie the last row, including a better
// chunk of a visible note. Only strictly closer minima are final.
function certified(rows: VectorHit[], k: number, limit: number) {
  const cutoff = rows.length === k ? rows[k - 1]!.distance : undefined;
  const seen = new Set<number>();
  const result = [];
  for (const row of rows) {
    if (row.distance === cutoff || result.length === limit) break;
    if (seen.has(row.note_id)) continue;
    seen.add(row.note_id);
    result.push(row);
  }
  return result;
}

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

  const db = getDb();

  function eligible(excluded: number[]) {
    const clauses = excluded.length
      ? [...conditions, `n2.id NOT IN (${excluded.map(() => '?').join(',')})`]
      : conditions;
    return {
      where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
      params: [...extraParams, ...excluded],
    };
  }

  function windows(batch: readonly Float32Array[], k: number, excluded: number[]) {
    const { where, params } = eligible(excluded);
    const restriction = where
      ? `AND vc.chunk_id IN (
      SELECT c2.id FROM notes n2 CROSS JOIN chunks c2 ON c2.note_id = n2.id ${where}
    )`
      : '';
    const values = batch.map((_, i) => `(${i}, ?)`).join(',');
    const rows = prepareRead<VectorHit & { i: number }>(
      db,
      `WITH input(i,q) AS (VALUES ${values})
      SELECT input.i, vc.chunk_id, vc.distance, c.note_id, c.chunk_index
      FROM input CROSS JOIN vec_chunks vc JOIN chunks c ON c.id=vc.chunk_id
      WHERE vc.embedding MATCH input.q AND k = ? ${restriction}
      ORDER BY input.i, vc.distance, c.chunk_index, c.note_id`,
    ).all(...batch, k, ...params);
    const pools = batch.map((): VectorHit[] => []);
    for (const row of rows) pools[row.i]!.push(row);
    return pools;
  }

  // Even a filtered MATCH reads every vector block. At 384 dimensions a
  // scalar lookup cost about 24x a sequential distance. Stop counting as
  // soon as another block scan looks cheaper. This only selects the plan.
  function retryWorthwhile(excluded: number[]) {
    if (!conditions.length) return true;
    const { where, params } = eligible(excluded);
    return (
      prepareRead(
        db,
        `
      SELECT 1 FROM notes n2 CROSS JOIN chunks c ON c.note_id=n2.id
      ${where} LIMIT 1 OFFSET (SELECT count(*) / 32 FROM chunks)`,
      ).get(...params) !== undefined
    );
  }

  // Resolve ties and saturated windows exactly. Retain one ranked chunk
  // per note instead of materializing and sorting all eligible distances.
  function exact(query: Float32Array, excluded: number[]) {
    const { where, params } = eligible(excluded);
    return prepareRead<VectorHit>(
      db,
      `
      WITH remaining AS MATERIALIZED (SELECT n2.id FROM notes n2 ${where})
      SELECT c.id AS chunk_id, vec_distance_l2(vc.embedding, ?) AS distance,
             c.note_id, c.chunk_index
      FROM remaining n2 CROSS JOIN chunks c ON c.id = (
        SELECT c2.id FROM chunks c2 CROSS JOIN vec_chunks v ON v.chunk_id=c2.id
        WHERE c2.note_id=n2.id
        ORDER BY vec_distance_l2(v.embedding, ?), c2.chunk_index LIMIT 1
      ) CROSS JOIN vec_chunks vc ON vc.chunk_id=c.id
      ORDER BY distance, c.chunk_index, n2.id LIMIT ?`,
    ).all(...params, query, query, limit - excluded.length);
  }

  return db.transaction(() => {
    assertEmbeddingModelCompatible(modelName);
    const queries = queryEmbedding instanceof Float32Array ? [queryEmbedding] : queryEmbedding;
    const k = Math.min(limit * 5, VEC_MAX_K);
    // Share SQLite's eligible-id list across source vectors and bound the
    // number of bindings and intermediate rows crossing into JS.
    const batchSize = Math.min(64, Math.floor(VEC_MAX_K / k));
    const winners = new Map<number, VectorHit>();
    const ordered = () =>
      [...winners.values()].sort((a, b) => a.distance - b.distance).slice(0, limit);
    let eligibleCount: number | undefined;

    function nearest(query: Float32Array, pool: VectorHit[]) {
      const best = certified(pool, k, limit);
      if (pool.length < k || best.length === limit) return best;
      const ids = best.map((hit) => hit.note_id);
      if (eligibleCount === undefined) {
        const { where, params } = eligible([]);
        eligibleCount = db
          .prepare(`SELECT count(*) FROM notes n2 ${where}`)
          .pluck()
          .get(...params) as number;
      }
      if (eligibleCount === best.length) return best;
      // A concentrated book can fill even the largest vec0 window. Retry
      // twice without certified documents, preserving all other predicates.
      for (
        let attempt = 0;
        attempt < 2 &&
        ids.length &&
        eligibleCount > limit &&
        limit < VEC_MAX_K &&
        retryWorthwhile(ids);
        attempt++
      ) {
        const retry = windows([query], k, ids)[0]!;
        const more = certified(retry, k, limit - best.length);
        best.push(...more);
        if (retry.length < k || best.length === limit) return best;
        if (!more.length) break;
        ids.push(...more.map((r) => r.note_id));
      }
      return best.concat(
        exact(
          query,
          best.map((hit) => hit.note_id),
        ),
      );
    }

    for (let offset = 0; offset < queries.length; offset += batchSize) {
      const batch = queries.slice(offset, offset + batchSize);
      for (const [i, pool] of windows(batch, k, []).entries()) {
        for (const hit of nearest(batch[i]!, pool)) {
          const previous = winners.get(hit.note_id);
          if (previous && previous.distance <= hit.distance) continue;
          // Stable sort breaks ties by winning source, then chunk and note.
          // An improved candidate belongs to this source, not its first one.
          winners.delete(hit.note_id);
          winners.set(hit.note_id, hit);
        }
      }
      // A discarded note already trails limit distinct notes. It can only
      // re-enter via a strictly better pair in a later batch.
      if (winners.size > 2 * limit) {
        const keep = ordered();
        winners.clear();
        for (const hit of keep) winners.set(hit.note_id, hit);
      }
    }

    const metadata = prepareRead(
      db,
      `
      SELECT c.start, c.end,c.page,c.region, c.heading_ranges, c.heading_path, c.char_start, c.char_end,
             n.path, n.title, n.tags, n.aliases
      FROM chunks c JOIN notes n ON n.id = c.note_id WHERE c.id = ?
    `,
    );
    return ordered().map(({ chunk_id, distance, note_id, chunk_index }) => ({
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

export function listNoteIdentities(predicate: FilterPredicate, limit: number) {
  const where = predicate.isEmpty ? '' : ` WHERE ${predicate.sql}`;
  // Make the previous rowid tie order explicit even when the scope index drives the scan.
  return prepareRead<{
    path: string;
    title: string | null;
    tags: string | null;
    aliases: string | null;
  }>(
    getDb(),
    `SELECT n.path, n.title, n.tags, n.aliases FROM notes n${where}
    ORDER BY n.title, n.id LIMIT ?`,
  ).iterate(...predicate.params, limit === 0 ? -1 : limit);
}

/** Preserve acquisition failure before callers enter their query fallback blocks. */
export function assertSearchStorageReady(): void {
  getDb();
}
