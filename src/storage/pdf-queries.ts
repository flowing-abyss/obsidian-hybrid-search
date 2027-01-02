import { extension } from '../contracts/documents.js';
import { getDb, getStoredEmbeddingDim, hasVecTable } from './db.js';
import { hasPages } from './pdf-index.js';
import { prepareRead } from './read-statement.js';

export function hasIndexedPdf() {
  return hasPages(getDb());
}

export function pdfCoverage() {
  const db = getDb();
  if (!hasPages(db)) return {};
  const stats = db
    .prepare(
      "SELECT count(*) AS pages,count(DISTINCT note_id) AS documents,sum(ocr) AS ocr_pages,sum(unreadable) AS unreadable_pages FROM pdf_pages p JOIN notes n ON n.id=p.note_id WHERE lower(substr(n.path,-4))='.pdf'",
    )
    .get() as { pages: number; unreadable_pages: number };
  const partial = db
    .prepare(
      'SELECT n.path,count(*) AS pages FROM pdf_pages p JOIN notes n ON n.id=p.note_id WHERE p.unreadable<>0 GROUP BY n.path ORDER BY n.path LIMIT 50',
    )
    .all();
  const formats: Record<string, number> = {};
  const rows = db
    .prepare("SELECT n.path FROM notes n WHERE n.hash LIKE 'publication-%:%'")
    .iterate();
  for (const row of rows as Iterable<{ path: string }>) {
    const key = extension(row.path);
    if (key) formats[key] = (formats[key] ?? 0) + 1;
  }
  const documents: { documents?: Record<string, number>; pdf?: never } = Object.keys(formats).length
    ? { documents: formats }
    : {};
  return stats.pages
    ? {
        ...documents,
        pdf: { ...stats, ...(partial.length ? { partial, retry: 'ohs reindex --errors' } : {}) },
      }
    : documents;
}

export function previousPdfInputs(path: string) {
  const db = getDb();
  const inputs = new Map<string, Float32Array>();
  const dimension = getStoredEmbeddingDim();
  if (dimension !== null && hasPages(db) && hasVecTable()) {
    const rows = db
      .prepare(
        `SELECT i.digest,v.embedding FROM notes n JOIN chunks c ON c.note_id=n.id
     JOIN pdf_inputs i ON i.chunk_id=c.id JOIN vec_chunks v ON v.chunk_id=c.id
     WHERE n.path=? AND c.embedding_status='ok'`,
      )
      .iterate(path);
    for (const { digest, embedding } of rows as Iterable<{ digest: string; embedding: Buffer }>) {
      const copy = new Float32Array(Uint8Array.from(embedding).buffer);
      if (copy.length === dimension && copy.every(Number.isFinite)) inputs.set(digest, copy);
    }
  }
  return inputs;
}

export interface PageRow {
  marks?: string | null;
  recognized?: Buffer | null;
  page: number;
  hash: string;
  start: number;
  end: number;
  ocr: number;
  unreadable: number;
  parts: string | null;
  source: string;
  version: string;
  excerpt: string;
}

export function pdfPage(path: string, page: number) {
  const db = getDb();
  if (!hasPages(db)) return;
  const details = prepareRead(db, "SELECT 1 FROM sqlite_schema WHERE name='pdf_details'").get();
  const extra = details ? ' LEFT JOIN pdf_details d ON d.page_id=p.id' : '';
  return prepareRead<PageRow>(
    db,
    `SELECT p.*,n.hash AS source,n.hash || ':' || n.content_hash AS version,n.excerpt${details ? ',d.marks,d.recognized' : ''} FROM pdf_pages p JOIN notes n ON p.note_id=n.id${extra}
 WHERE n.path=? AND p.page=?`,
  ).get(path, page);
}

export function rankedPages(path: string, query: string, limit = 4) {
  const db = getDb();
  if (!hasPages(db)) return [];
  return prepareRead<{ page: number }>(
    db,
    `SELECT p.page FROM pdf_fts
 JOIN pdf_pages p ON p.id=pdf_fts.rowid JOIN notes n ON n.id=p.note_id
 WHERE pdf_fts MATCH ? AND n.path=? ORDER BY bm25(pdf_fts),p.page LIMIT ?`,
  )
    .all(query, path, limit)
    .map((r) => r.page);
}
