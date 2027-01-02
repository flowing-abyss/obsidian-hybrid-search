import type Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { SourcePart } from '../content/content-ignore.js';
import { config } from '../runtime/config.js';
import { createNoteSourceReader } from '../vault/note-source.js';
import { prepareRead } from './read-statement.js';

type DB = Database.Database;
export function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function preview(content: string): string {
  const limit = Math.min(300, Math.floor(content.length / 2));
  return content.slice(0, content.codePointAt(limit - 1)! > 0xffff ? limit - 1 : limit);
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
  parts: string | null;
  hash: string;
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
const scope = new AsyncLocalStorage<Reads | undefined>();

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

export function restore(body: string, parts: string | null): string {
  if (!parts) return body;
  return (JSON.parse(parts) as SourcePart[])
    .map((part) => (typeof part === 'string' ? part : body.slice(part[0], part[1])))
    .join('');
}

const MAX_CACHED_UNITS = 1024 * 1024;

// Once every consumer of this result has run, only a possible opening
// preview remains. Keep its fingerprint for cache invalidation.
export function takeLargeDocument(path: string) {
  const reads = scope.getStore();
  const value = reads?.cache.get(path);
  if (!reads || !value?.text || value.text.length <= MAX_CACHED_UNITS) return;
  reads.cache.delete(path);
  return value.text;
}

// Coalesce a short burst of requests (e.g. search-as-you-type). No raw
// files, failed reads or custom sources survive their request. Drop the whole
// batch on the timer even when the process stays idle.
const burst = new Map<string, string>();
let units = 0;
let expiry: NodeJS.Timeout | undefined;
export function clearReadBurst() {
  if (expiry) clearTimeout(expiry);
  expiry = undefined;
  burst.clear();
  units = 0;
}
function remember(key: string, text: string, projected: boolean) {
  // Stop admitting entries at capacity. Flushing here would evict every
  // hot result on every keystroke for a working set just over the budget.
  if (text.length > MAX_CACHED_UNITS || burst.size >= 32 || units + text.length > 6 * 1024 * 1024)
    return;
  // A timer inherits AsyncLocalStorage, including the entire request cache.
  expiry ??= scope.run(undefined, () => setTimeout(clearReadBurst, 2000).unref());
  // A slice excluding frontmatter or hidden ranges can otherwise retain
  // its entire unfiltered backing string outside this request.
  burst.set(key, projected ? Buffer.from(text, 'utf16le').toString('utf16le') : text);
  units += text.length;
}

function verifiedText(reads: Reads, path: string, row: Snapshot) {
  if (reads.resolve) {
    const text = reads.resolve(path, row.hash);
    return text !== null && digest(text) === row.content_hash ? text : null;
  }
  const current = reads.files.read(path);
  if (current === null || digest(current) !== row.hash) return null;
  if (!row.body_start && !row.parts && row.hash === row.content_hash) return current;
  const text = restore(current.slice(row.body_start), row.parts);
  return digest(text) === row.content_hash ? text : null;
}
export function documentText(db: DB, path: string): Projection {
  const reads = scope.getStore();
  if (!reads) return withDocumentReads(() => documentText(db, path));
  const prior = reads.cache.get(path);
  if (prior) return prior;
  const row = prepareRead<Snapshot>(
    db,
    'SELECT hash,content_hash,body_start,parts,excerpt FROM notes WHERE path=?',
  ).get(path);
  if (!row) return { text: null, excerpt: '', hash: '', parts: null };
  let text: string | null = null;
  try {
    const fingerprint = reads.files.fingerprint(path);
    const key =
      !reads.resolve && fingerprint
        ? JSON.stringify([path, row.hash, row.content_hash, fingerprint])
        : null;
    text = key ? (burst.get(key) ?? null) : null;
    if (text === null) {
      text = verifiedText(reads, path, row);
      if (key && text !== null) remember(key, text, !!row.body_start || !!row.parts);
    }
    reads.dependencies.set(path, text === null ? '' : fingerprint);
  } catch {
    // The published hit is still valid, but no current bytes may be attributed to it.
    reads.dependencies.set(path, '');
  }
  const value = { text, excerpt: row.excerpt, hash: row.content_hash, parts: row.parts };
  reads.cache.set(path, value);
  return value;
}

// Short Markdown sections may be present in FTS but absent from chunks.
// Anchor the matching line, restricted to the visible span containing the
// token. A synthetic separator can never be a source position.
export function projectedLine({ text, parts }: Projection, offset: number) {
  if (text === null || offset < 0 || offset >= text.length) return;
  const start = text.lastIndexOf('\n', offset - 1) + 1;
  const next = text.indexOf('\n', offset);
  let end = next < 0 ? text.length : next;
  if (text[end - 1] === '\r') end--;
  const throughLine = text.slice(0, end);
  if (!parts) return { throughLine, charStart: start, charEnd: end, matchStart: offset };
  let at = 0;
  for (const part of JSON.parse(parts) as SourcePart[]) {
    const length = typeof part === 'string' ? part.length : part[1] - part[0];
    if (offset < at + length) {
      if (typeof part === 'string') return;
      return {
        throughLine,
        matchStart: part[0] + offset - at,
        charStart: part[0] + Math.max(0, start - at),
        charEnd: part[0] + Math.min(length, end - at),
      };
    }
    at += length;
  }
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
