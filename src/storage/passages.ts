import type { FilterPredicate } from '../contracts/filter-predicate.js';
import { config } from '../runtime/config.js';
import { createNoteSourceReader } from '../vault/note-source.js';
import { getDb } from './db.js';
import { digest, documentText, type FragmentRow } from './document-text.js';
import { prepareRead } from './read-statement.js';

export function acceptsDocument(path: string, filter: FilterPredicate) {
  return (
    filter.isEmpty ||
    !!prepareRead(getDb(), 'SELECT 1 FROM notes n WHERE n.path=? AND ' + filter.sql).get(
      path,
      ...filter.params,
    )
  );
}

export interface Passage extends FragmentRow {
  page: number | null;
  char_start: number | null;
  char_end: number | null;
  distance: number | null;
}

// Keep the primary-key lookups inside the selected note. A global KNN cutoff
// can lose every match in a small book, even with a large oversampling factor.
export function documentChunks(path: string, query: Float32Array | null) {
  const distance = query
    ? 'CASE WHEN vc.chunk_id IS NOT NULL THEN vec_distance_l2(vc.embedding,?) END'
    : 'NULL';
  const vec = query ? ' LEFT JOIN vec_chunks vc ON vc.chunk_id=c.id' : '';
  return prepareRead<Passage>(
    getDb(),
    'SELECT n.path,c.page,c.start,c.end,c.heading_ranges,c.heading_path,c.char_start,c.char_end, ' +
      distance +
      ' AS distance FROM notes n CROSS JOIN chunks c ON c.note_id=n.id' +
      vec +
      ' WHERE n.path=? ORDER BY c.chunk_index',
  ).all(...(query ? [query, path] : [path]));
}
export function markdownProjection(path: string) {
  return documentText(getDb(), path);
}
export function bodyLine(path: string) {
  const body = prepareRead<{ body_start: number; hash: string }>(
    getDb(),
    'SELECT body_start,hash FROM notes WHERE path=?',
  ).get(path);
  const raw = createNoteSourceReader(config.vaultPath).read(path);
  if (raw === null || !body || digest(raw) !== body.hash)
    throw new Error('Note changed. Run ohs reindex.');
  const lines = [0];
  for (let i = raw.indexOf('\n'); i >= 0; i = raw.indexOf('\n', i + 1)) lines.push(i + 1);
  return (offset: number) => {
    let lo = 0,
      hi = lines.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (lines[mid]! <= body.body_start + offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
}

export function densePages(path: string, query: Float32Array) {
  return prepareRead<{ page: number }>(
    getDb(),
    `
 SELECT c.page FROM notes n CROSS JOIN chunks c ON c.note_id=n.id
 CROSS JOIN vec_chunks vc ON vc.chunk_id=c.id
 WHERE n.path=? AND c.page IS NOT NULL
 GROUP BY c.page ORDER BY min(vec_distance_l2(vc.embedding,?)), c.page LIMIT 5`,
  )
    .all(path, query)
    .map((row) => row.page);
}
