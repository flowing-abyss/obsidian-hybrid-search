import { markdownTargets, type DocumentTargets } from '../content/document.js';
import {
  getDb,
  getStoredModel,
  hasVecTable,
  upsertLinks,
  upsertMarkdownLinks,
  upsertNoteUrls,
  WIKI_LINKS_KEY,
  withIndexMutation,
} from './db.js';
import { digest, documentText } from './document-text.js';
import type { IndexLease } from './index-ownership.js';

/** Policy-only reuse requires an exact prepared-input proof, not just equal source hashes. */
export function getReusableEmbeddings(request: {
  path: string;
  hash: string;
  title: string;
  content: string;
  embeddingContext: string;
  modelName: string;
  dimension: number;
  chunks: readonly { text: string; headingPath: string | null }[];
}): Float32Array[] | null {
  if (!hasVecTable() || getStoredModel() !== request.modelName) return null;
  const db = getDb();
  const note = db
    .prepare(
      'SELECT id FROM notes WHERE path=? AND hash=? AND title=? AND content_hash=? AND embedding_context=?',
    )
    .get(
      request.path,
      request.hash,
      request.title,
      digest(request.content),
      request.embeddingContext,
    ) as { id: number } | undefined;
  if (!note) return null;
  const rows = db
    .prepare(
      `SELECT c.start,c.end,c.heading_path,c.heading_ranges,c.embedding_status,v.embedding FROM chunks c
    LEFT JOIN vec_chunks v ON v.chunk_id=c.id WHERE c.note_id=? ORDER BY c.chunk_index`,
    )
    .all(note.id) as Array<{
    start: number;
    end: number;
    heading_ranges: string | null;
    heading_path: string | null;
    embedding_status: string;
    embedding: Buffer | null;
  }>;
  if (rows.length !== request.chunks.length) return null;
  const vectors: Float32Array[] = [];
  for (const [index, row] of rows.entries()) {
    const chunk = request.chunks[index]!;
    if (
      request.content.slice(row.start, row.end) !== chunk.text ||
      (row.heading_ranges
        ? (JSON.parse(row.heading_ranges) as [number, number][])
            .map(([a, b]) => request.content.slice(a, b))
            .join(' > ')
        : row.heading_path) !== chunk.headingPath ||
      row.embedding_status !== 'ok' ||
      !row.embedding ||
      row.embedding.byteLength !== request.dimension * 4
    )
      return null;
    const vector = new Float32Array(
      row.embedding.buffer.slice(
        row.embedding.byteOffset,
        row.embedding.byteOffset + row.embedding.byteLength,
      ),
    );
    if (!vector.every(Number.isFinite)) return null;
    vectors.push(vector);
  }
  return vectors;
}

function bumpGraphVersion(): void {
  getDb()
    .prepare(
      "INSERT OR REPLACE INTO settings(key, value) VALUES('db_version', CAST(COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'db_version'), 0) + 1 AS TEXT))",
    )
    .run();
}

export function getExistingNotePathSet(): Set<string> {
  const rows = getDb().prepare('SELECT path FROM notes').all() as { path: string }[];
  return new Set(rows.map((row) => row.path));
}

export function updateNoteMtime(
  lease: IndexLease,
  mtime: number,
  relPath: string,
  ctime?: number,
): void {
  return withIndexMutation(lease, () => {
    getDb()
      .prepare('UPDATE notes SET mtime = ?, source_ctime=? WHERE path = ?')
      .run(mtime, ctime ?? null, relPath);
  });
}

type ResolveMarkdown = (
  fromPath: string,
  targets: DocumentTargets,
  paths: Set<string>,
) => { links: string[]; urls: string[] };
type ResolveWiki = (targets: string[], fromPath: string) => string[];

// Resolve unchanged notes from just the destination catalog. A malformed link
// can span a whole file. For oversized lists, re-extract only a verified source.
function* referenceRows() {
  const db = getDb();
  const notes = db.prepare('SELECT path,targets FROM notes').all() as {
    path: string;
    targets: string | null;
  }[];
  for (const { path, targets } of notes) {
    if (targets !== null) {
      yield { path, targets: JSON.parse(targets) as DocumentTargets };
      continue;
    }
    const { text } = documentText(db, path);
    if (text === null) continue; // keep the last published edges until the source comes back
    const yaml = db
      .prepare('SELECT frontmatter FROM notes WHERE path=?')
      .pluck()
      .get(path) as string;
    yield { path, targets: markdownTargets(text, yaml) };
  }
}

export function storePopulateMissingMarkdownReferences(
  lease: IndexLease,
  resolve: ResolveMarkdown,
): void {
  storeResolveAllMarkdownReferences(lease, resolve, true);
}
export function storePopulateMissingLinks(lease: IndexLease, resolve: ResolveWiki): void {
  storeResolveAllLinks(lease, () => resolve, true);
}
export function storeResolveAllLinks(
  lease: IndexLease,
  create: () => ResolveWiki,
  onlyMissing = false,
): void {
  withIndexMutation(lease, () => {
    const db = getDb();
    if (onlyMissing && db.prepare('SELECT 1 FROM settings WHERE key=?').get(WIKI_LINKS_KEY)) return;
    const resolve = create();
    const stale = new Set(
      db.prepare('SELECT DISTINCT from_path FROM links').pluck().all() as string[],
    );
    let changed = false;
    for (const { path, targets } of referenceRows()) {
      if (!targets.wiki.length && !stale.has(path)) continue;
      changed = upsertLinks(lease, path, resolve(targets.wiki, path)) || changed;
    }
    if (changed) bumpGraphVersion();
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?, '1')").run(WIKI_LINKS_KEY);
  });
}
export function storeResolveAllMarkdownReferences(
  lease: IndexLease,
  resolve: ResolveMarkdown,
  onlyMissing = false,
): void {
  withIndexMutation(lease, () => {
    const db = getDb();
    if (onlyMissing && db.prepare("SELECT 1 FROM settings WHERE key='markdown_links_v1'").get())
      return;
    const paths = getExistingNotePathSet();
    const stale = new Set(
      db
        .prepare('SELECT from_path FROM markdown_links UNION SELECT from_path FROM note_urls')
        .pluck()
        .all() as string[],
    );
    let changed = false;
    for (const { path, targets } of referenceRows()) {
      if (!targets.local.length && !targets.urls.length && !stale.has(path)) continue;
      const refs = resolve(path, targets, paths);
      changed = upsertMarkdownLinks(lease, path, refs.links) || changed;
      changed = upsertNoteUrls(lease, path, refs.urls) || changed;
    }
    if (changed) bumpGraphVersion();
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('markdown_links_v1','1')").run();
  });
}

export function readWikiCatalogRows() {
  const db = getDb();
  // Load all paths, titles and aliases once — O(1) lookups instead of N queries
  return db.prepare('SELECT path, title, aliases FROM notes').all() as {
    path: string;
    title: string;
    aliases: string | null;
  }[];
}
