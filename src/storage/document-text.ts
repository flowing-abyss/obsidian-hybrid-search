import type Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { SourcePart } from '../content/content-ignore.js';
import { config } from '../runtime/config.js';
import { createNoteSourceReader } from '../vault/note-source.js';

type DB = Database.Database;
export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function preview(content: string): string {
  const limit = Math.min(300, Math.floor(content.length / 2));
  return content.slice(0, content.codePointAt(limit - 1)! > 0xffff ? limit - 1 : limit).trim();
}

// Only the synchronous write may expose its projection to the two FTS triggers.
// A metadata-only UPDATE (mtime) never needs to retrieve the previous body.
const inputs = new WeakMap<DB, string>();
export function installProjectionInput(db: DB): void {
  db.function('ohs_projection', () => {
    const text = inputs.get(db);
    if (text === undefined) throw new Error('Document update requires a prepared projection');
    return text;
  });
}
export function withProjection<T>(db: DB, text: string, write: () => T): T {
  inputs.set(db, text);
  try {
    return write();
  } finally {
    inputs.delete(db);
  }
}

interface Snapshot {
  hash: string;
  content_hash: string;
  body_start: number;
  parts: string | null;
  excerpt: string;
}
interface Projection {
  text: string | null;
  excerpt: string;
}
export type ProjectionReader = (path: string, version: string) => string | null;
interface Reads {
  cache: Map<string, Projection>;
  resolve?: ProjectionReader;
  files: ReturnType<typeof createNoteSourceReader>;
  dependencies: Map<string, string>;
}
const scope = new AsyncLocalStorage<Reads>();

export function withDocumentReads<T>(operation: () => T, resolve?: ProjectionReader): T {
  return scope.run(
    {
      cache: new Map(),
      resolve,
      files: createNoteSourceReader(config.vaultPath),
      dependencies: new Map(),
    },
    operation,
  );
}

export function readDependencies() {
  return scope.getStore()?.dependencies;
}

function restore(body: string, parts: string | null): string {
  if (!parts) return body;
  return (JSON.parse(parts) as SourcePart[])
    .map((part) => (typeof part === 'string' ? part : body.slice(part[0], part[1])))
    .join('');
}

function verifiedText(reads: Reads, path: string, row: Snapshot) {
  if (reads.resolve) return reads.resolve(path, row.hash);
  const current = reads.files.read(path);
  if (current === null || digest(current) !== row.hash) return null;
  return restore(current.slice(row.body_start), row.parts);
}
export function documentText(db: DB, path: string): Projection {
  const reads = scope.getStore();
  if (!reads) return withDocumentReads(() => documentText(db, path));
  const prior = reads.cache.get(path);
  if (prior) return prior;
  const row = db
    .prepare('SELECT hash,content_hash,body_start,parts,excerpt FROM notes WHERE path=?')
    .get(path) as Snapshot | undefined;
  if (!row) return { text: null, excerpt: '' };
  let text: string | null = null;
  try {
    const fingerprint = reads.files.fingerprint(path);
    const candidate = verifiedText(reads, path, row);
    if (candidate !== null && digest(candidate) === row.content_hash) text = candidate;
    reads.dependencies.set(path, text === null ? '' : fingerprint);
  } catch {
    // The published hit is still valid, but no current bytes may be attributed to it.
    reads.dependencies.set(path, '');
  }
  const value = { text, excerpt: row.excerpt };
  reads.cache.set(path, value);
  return value;
}

export interface FragmentRow {
  path: string;
  start: number;
  end: number;
  heading_path: string | null;
  heading_ranges: string | null;
}

export function fragmentText(db: DB, row: FragmentRow) {
  const { text } = documentText(db, row.path);
  if (text === null) return null;
  const heading = row.heading_ranges
    ? (JSON.parse(row.heading_ranges) as [number, number][])
        .map(([a, b]) => text.slice(a, b))
        .join(' > ')
    : row.heading_path;
  return { text: text.slice(row.start, row.end), heading };
}
