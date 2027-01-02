import type { FSWatcher } from 'chokidar';
import { createHash } from 'node:crypto';
import { readdirSync, statSync, type Stats } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CONTENT_POLICY_IDENTITY } from '../content/content-ignore.js';
import {
  markdownDocument,
  markdownTargets,
  type DocumentSource,
  type DocumentTargets,
} from '../content/document.js';
import { resolveMarkdownNoteLinks } from '../content/markdown-references.js';
import { parseWikilinks } from '../content/note-extractor.js';
import { isPdf, pdfDocument, PdfExtractionError, pdfLimit, pdfVersion } from '../content/pdf.js';
import {
  bookLimit,
  bookVersion,
  DocumentExtractionError,
  publicationDocument,
} from '../content/publication.js';
import { normalizeNotePath } from '../content/text-normalization.js';
import { createWikiTargetResolver } from '../content/wikilinks.js';
import { extension, isBook, isSectioned } from '../contracts/documents.js';
import { activeModelName, useRemoteEmbeddings } from '../inference/embedder.js';
import { config } from '../runtime/config.js';
import type { ChunkPolicy } from '../storage/db.js';
import {
  cleanupIgnoredNotes,
  clearIndexFailures,
  commitIndexedNote,
  deleteNote,
  getNoteMeta,
  hasIndexFailure,
  IndexStorageError,
  readIndexOwner,
  recordIndexFailure,
  renewIndexLease,
  reopenDatabaseForRecovery,
  updateLastIndexed,
  withIndexMutation,
  type NoteReferences,
  type PreparedIndexNote,
} from '../storage/db.js';
import { IndexLeaseLostError } from '../storage/index-ownership.js';
import {
  getExistingNotePathSet,
  readWikiCatalogRows,
  storePopulateMissingLinks,
  storePopulateMissingMarkdownReferences,
  storeResolveAllLinks,
  storeResolveAllMarkdownReferences,
  updateNoteMtime,
} from '../storage/index-queries.js';
import { bumpIndexVersion } from '../storage/index-state.js';
import {
  createIgnorePolicy,
  createIgnorePolicyForFiles,
  type IgnorePolicy,
} from '../vault/ignore.js';
import { createNoteSourceReader, statNoteSource } from '../vault/note-source.js';
import { prepareChunkPolicy } from './chunk-policy.js';
import {
  ContentFilterBatchCancelledError,
  ContentFilterError,
  type ContentFilter,
} from './content-filter.js';
import { assertIndexRun, prepareDocument } from './document.js';
import { reportIndexProgress, type IndexRunContext as OwnerRunContext } from './index-owner.js';
import { createFileIndicator, terminalWidth } from './index-terminal.js';
import { retryIndexWrite } from './index-write.js';

export interface IndexRunContext extends OwnerRunContext {
  trackFile?: (file: string) => () => void;
  chunkPolicy?: ChunkPolicy;
  readonly contentFilter?: ContentFilter;
  readonly contentPolicySignature?: string;
  readonly reuseEmbeddings?: boolean;
}

export function contentPolicyForRun(run: IndexRunContext): string {
  return run.contentPolicySignature ?? run.contentFilter?.signature ?? CONTENT_POLICY_IDENTITY;
}

export interface IndexResult {
  indexed: number;
  skipped: number;
  errors: Array<{ path: string; error: string }>;
}

function recoverDatabaseForIndexing(run: IndexRunContext): void {
  reopenDatabaseForRecovery(run.lease);
  bumpIndexVersion();
}

async function runWithDatabaseRecovery<T>(
  run: IndexRunContext,
  label: string,
  operation: () => T | Promise<T>,
  recoverDatabase?: () => void,
): Promise<T> {
  assertIndexRun(run);
  try {
    return await retryIndexWrite(run, operation);
  } catch (error) {
    if (!(error instanceof IndexStorageError)) throw error;
    process.stderr.write(
      '[auto-heal] Reopening SQLite after a storage error during ' + label + '; retrying once.\n',
    );
    if (recoverDatabase) recoverDatabase();
    else recoverDatabaseForIndexing(run);
    assertIndexRun(run);
    return operation();
  }
}

interface IndexBatchResult extends IndexResult {
  storageError?: IndexStorageError;
}

async function indexBatch(
  run: IndexRunContext,
  files: readonly string[],
  contextLength: number,
  force: boolean,
): Promise<IndexBatchResult> {
  const result: IndexBatchResult = { indexed: 0, skipped: 0, errors: [] };
  const cancelled: string[] = [];
  let filterFailed = false;
  const policy = createIgnorePolicyForFiles(files.map(toPhysicalRelativePath));
  const outcomes = await Promise.allSettled(
    files.map(async (file) => {
      assertIndexRun(run);
      const status = await indexFile(run, file, contextLength, force, policy);
      if (status === 'indexed') result.indexed++;
      else if (status === 'skipped') result.skipped++;
      else if (status.cause instanceof ContentFilterBatchCancelledError) {
        cancelled.push(file);
        filterFailed = true;
      } else {
        result.errors.push({ path: file, error: status.error });
        if (status.cause instanceof ContentFilterError) filterFailed = true;
        if (status.cause instanceof IndexStorageError) result.storageError = status.cause;
      }
    }),
  );
  const failure = outcomes.find((outcome) => outcome.status === 'rejected');
  if (
    filterFailed ||
    (failure?.status === 'rejected' && failure.reason instanceof ContentFilterError)
  )
    await run.contentFilter?.close();
  if (failure?.status === 'rejected') throw failure.reason;
  if (cancelled.length) {
    if (cancelled.length === files.length)
      throw new Error('Content filtering could not start a preparation batch. Retry indexing.');
    // Unattempted siblings are not failed sources. A fresh worker processes only
    // those siblings after every request in the poisoned batch has settled.
    const retried = await indexBatch(run, cancelled, contextLength, force);
    result.indexed += retried.indexed;
    result.skipped += retried.skipped;
    result.errors.push(...retried.errors);
    result.storageError ??= retried.storageError;
  }
  return result;
}

async function indexBatchWithRecovery(
  run: IndexRunContext,
  batch: readonly string[],
  contextLength: number,
  force: boolean,
  recoverDatabase?: () => void,
): Promise<IndexResult> {
  const result = await indexBatch(run, batch, contextLength, force);
  if (!result.storageError) return result;
  process.stderr.write(
    '[auto-heal] Reopening SQLite after an indexing storage error; retrying once.\n',
  );
  if (recoverDatabase) recoverDatabase();
  else recoverDatabaseForIndexing(run);
  assertIndexRun(run);
  const retry = await indexBatch(run, batch, contextLength, force);
  if (retry.storageError) throw retry.storageError;
  return retry;
}

export async function withIndexingDbLock<T>(operation: () => T | Promise<T>): Promise<T> {
  const run = _indexingDbLock.then(
    () => Promise.resolve(operation()),
    () => Promise.resolve(operation()),
  );
  _indexingDbLock = run.then(
    () => {},
    () => {},
  );
  return run;
}

function toPhysicalRelativePath(fullPath: string): string {
  return path.relative(config.vaultPath, fullPath).split(path.sep).join('/');
}

function toVaultRelativePath(fullPath: string): string {
  return normalizeNotePath(toPhysicalRelativePath(fullPath));
}

function resolveMarkdownReferencesForNote(
  fromPath: string,
  targets: DocumentTargets,
  existingPaths: Set<string>,
) {
  return {
    links: resolveMarkdownNoteLinks(fromPath, targets.local, existingPaths),
    urls: targets.urls,
  };
}

function supportedDocument(name: string) {
  return name.endsWith('.md') || isSectioned(name);
}

function* walkDir(dir: string, policy: Pick<IgnorePolicy, 'isIgnored'>): Generator<string> {
  let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[];
  try {
    entries = readdirSync(dir, {
      withFileTypes: true,
      encoding: 'utf-8',
    });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const rel = toVaultRelativePath(full);
      if (!policy.isIgnored(rel + '/')) {
        yield* walkDir(full, policy);
      }
    } else if (entry.isFile() && supportedDocument(entry.name)) {
      yield full;
    }
  }
}

export function scanVault(
  policy?: Pick<IgnorePolicy, 'isIgnored'>,
  run?: IndexRunContext,
): string[] {
  const files: string[] = [];
  try {
    const activePolicy = policy ?? createIgnorePolicy();
    for (const fullPath of walkDir(config.vaultPath, activePolicy)) {
      const rel = toVaultRelativePath(fullPath);
      if (!activePolicy.isIgnored(rel)) {
        files.push(fullPath);
      }
    }
    if (run) clearIndexFailures(run.lease, '', 'scan');
    return files;
  } catch (error) {
    if (run && !run.signal.aborted && !(error instanceof IndexLeaseLostError)) {
      try {
        recordIndexFailure(run.lease, '', 'scan', fileFingerprint(config.vaultPath, run), error);
      } catch (failure) {
        if (!(failure instanceof IndexLeaseLostError))
          console.error('[indexer] could not record scan failure:', failure);
      }
    }
    throw error;
  }
}

export type PreparedFile =
  | (Awaited<ReturnType<typeof preparePublication>> & {
      kind: 'prepared';
      fingerprint: { mtimeMs: number; ctimeMs: number; size: number };
    })
  | { kind: 'unchanged'; path: string; mtime: number; ctime: number; updateMtime: boolean }
  | { kind: 'ignored' }
  | { kind: 'missing'; path: string };

class SourcePreparationError extends Error {
  constructor(
    readonly fingerprint: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

async function readStableSource(fullPath: string, stat: Stats) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const pdf = isPdf(fullPath);
    if (isBook(fullPath) && stat.size > bookLimit)
      throw new DocumentExtractionError('Document exceeds 64 MiB.');
    if (pdf && stat.size > pdfLimit) throw new PdfExtractionError('PDF exceeds 192 MiB');
    const raw = isSectioned(fullPath)
      ? await createNoteSourceReader(config.vaultPath).binary(
          toPhysicalRelativePath(fullPath),
          pdf ? pdfLimit : bookLimit,
        )
      : await readFile(fullPath, 'utf-8');
    if (raw === null)
      throw new Error('Document changed during read. Retry after the edits settle.');
    const current = statNoteSource(config.vaultPath, fullPath);
    if (
      current.mtimeMs === stat.mtimeMs &&
      current.ctimeMs === stat.ctimeMs &&
      current.size === stat.size
    )
      return { stat, raw };
    stat = current;
  }
  throw new Error(
    'The file kept changing while reading; existing index preserved. Retry after the edits settle.',
  );
}

export async function prepareIndexFile(
  ...args: Parameters<typeof prepareIndexFileWithSource>
): Promise<PreparedFile> {
  try {
    return await prepareIndexFileWithSource(...args);
  } catch (error) {
    throw error instanceof SourcePreparationError ? error.cause : error;
  }
}

// Serialize the entire PDF preparation, including binary reads and model batches.
// The Markdown batch size is unrelated to the memory cost of a long book.
let pdfQueue = Promise.resolve();
function prepareIndexFileWithSource(...args: Parameters<typeof prepareSource>) {
  // A queued PDF may spend minutes waiting for another book. Only report it
  // once it owns the slot, through extraction and the last embedding batch.
  const prepare = () => {
    const [run, file] = args;
    if (!run.trackFile) return prepareSource(...args);
    const done = run.trackFile(toPhysicalRelativePath(file));
    return prepareSource(...args).finally(done);
  };
  if (!isSectioned(args[1])) return prepare();
  const job = pdfQueue.then(prepare);
  pdfQueue = job.then(
    () => {},
    () => {},
  );
  return job;
}

async function prepareSource(
  run: IndexRunContext,
  fullPath: string,
  contextLength: number,
  policy: Pick<IgnorePolicy, 'isIgnored'>,
  force = false,
): Promise<PreparedFile> {
  assertIndexRun(run);
  const relPath = toVaultRelativePath(fullPath);
  if (policy.isIgnored(relPath)) return { kind: 'ignored' };
  let stat: Stats;
  let raw: string | Buffer;
  let hash: string;
  try {
    stat = statNoteSource(config.vaultPath, fullPath);
    const existing = force ? undefined : getNoteMeta(relPath);
    const prefix = isPdf(fullPath) ? pdfVersion + ':' : isBook(fullPath) ? bookVersion + ':' : '';
    if (
      isBook(fullPath) &&
      useRemoteEmbeddings() &&
      process.env.OBSIDIAN_DOCUMENTS_REMOTE !== 'true'
    )
      throw new DocumentExtractionError(
        'Documents require local embeddings or explicit consent via OBSIDIAN_DOCUMENTS_REMOTE=true.',
      );
    if (isPdf(fullPath) && useRemoteEmbeddings() && process.env.OBSIDIAN_PDF_REMOTE !== 'true')
      throw new Error(
        'PDF requires local embeddings or consent to the configured provider via OBSIDIAN_PDF_REMOTE=true',
      );
    if (
      existing &&
      (!prefix || existing.hash?.startsWith(prefix)) &&
      existing.mtime === stat.mtimeMs &&
      existing.source_ctime === stat.ctimeMs
    ) {
      return {
        kind: 'unchanged',
        path: relPath,
        mtime: stat.mtimeMs,
        ctime: stat.ctimeMs,
        updateMtime: false,
      };
    }
    ({ stat, raw } = await readStableSource(fullPath, stat));
    hash = prefix + createHash('sha256').update(raw).digest('hex');
    if (existing && existing.hash === hash) {
      return {
        kind: 'unchanged',
        path: relPath,
        mtime: stat.mtimeMs,
        ctime: stat.ctimeMs,
        updateMtime: true,
      };
    }
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { kind: 'missing', path: relPath };
    }
    throw error;
  }
  // A later edit must not be suppressed by a failure from this source snapshot.
  const fingerprint = sourceFingerprint(run, stat, fullPath);
  try {
    const preparation =
      force && isSectioned(fullPath) && run.reuseEmbeddings === undefined
        ? { ...run, reuseEmbeddings: false }
        : run;
    return await prepareIndexSource(preparation, fullPath, contextLength, stat, raw, hash);
  } catch (error) {
    throw new SourcePreparationError(fingerprint, error);
  }
}

async function prepareIndexSource(
  run: IndexRunContext,
  fullPath: string,
  contextLength: number,
  stat: Stats,
  raw: string | Buffer,
  hash: string,
): Promise<Extract<PreparedFile, { kind: 'prepared' }>> {
  const relPath = toVaultRelativePath(fullPath);
  const filter = run.contentFilter;
  const publication = await preparePublication(
    run,
    {
      path: relPath,
      version: hash,
      mtime: stat.mtimeMs,
      extract: (signal) =>
        typeof raw === 'string'
          ? markdownDocument(
              raw,
              path.basename(fullPath, '.md'),
              contextLength,
              filter ? (body) => filter.project(body, { signal }) : undefined,
            )
          : isBook(fullPath)
            ? publicationDocument(
                raw,
                extension(fullPath)!,
                path.parse(fullPath).name,
                signal,
                filter ? (text) => filter.project(text, { signal }) : undefined,
              )
            : pdfDocument(
                raw,
                path.parse(fullPath).name,
                signal,
                filter ? (text) => filter.project(text, { signal }) : undefined,
              ),
    },
    contextLength,
  );
  publication.note.sourceCtime = stat.ctimeMs;
  return {
    kind: 'prepared',
    fingerprint: { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size },
    ...publication,
  };
}

/** Prepare outside the write transaction. Keep provenance paired with the accepted leaves. */
export async function preparePublication(
  run: IndexRunContext,
  source: DocumentSource,
  contextLength: number,
) {
  const modelName = activeModelName();
  const contentPolicySignature = contentPolicyForRun(run);
  const chunkPolicy = run.chunkPolicy;
  const note = await prepareDocument(run, source, contextLength);
  return {
    note,
    modelName,
    contentPolicySignature,
    chunkPolicy,
    frontmatterRaw: note.frontmatterRaw ?? '',
  };
}

export function publishDocument(
  run: IndexRunContext,
  prepared: Awaited<ReturnType<typeof preparePublication>>,
): void {
  assertIndexRun(run);
  const { note, modelName, contentPolicySignature, chunkPolicy } = prepared;
  commitIndexedNote(
    run.lease,
    note,
    { modelName, contentPolicySignature, chunkPolicy },
    resolvePreparedReferences(note, prepared.frontmatterRaw),
  );
}

export function createPreparedReferenceResolver(rows: ReturnType<typeof readWikiCatalogRows>) {
  const wiki = createWikilinkResolver(rows);
  let paths: Set<string> | undefined;
  return (note: Pick<PreparedIndexNote, 'path' | 'targets'>): NoteReferences => {
    const targets = note.targets;
    if (!targets) throw new Error('Missing document reference targets');
    const links = wiki(targets.wiki, note.path);
    if (!targets.local.length) return { links, markdownLinks: [], urls: targets.urls };
    paths ??= new Set(rows.map((row) => row.path));
    return {
      links,
      markdownLinks: resolveMarkdownNoteLinks(note.path, targets.local, paths),
      urls: targets.urls,
    };
  };
}

function resolvePreparedReferences(
  note: PreparedIndexNote,
  frontmatterRaw: string,
): NoteReferences {
  const targets = note.targets ?? markdownTargets(note.content, frontmatterRaw);
  if (!targets.wiki.length) {
    if (!targets.local.length) return { links: [], markdownLinks: [], urls: targets.urls };
    const paths = getExistingNotePathSet();
    paths.add(note.path);
    return {
      links: [],
      markdownLinks: resolveMarkdownNoteLinks(note.path, targets.local, paths),
      urls: targets.urls,
    };
  }
  const rows = readWikiCatalogRows();
  const replacement = {
    path: note.path,
    title: note.title,
    aliases: JSON.stringify(note.aliases ?? []),
  };
  const index = rows.findIndex((row) => row.path === note.path);
  if (index < 0) rows.push(replacement);
  else rows[index] = replacement;
  return createPreparedReferenceResolver(rows)({ ...note, targets });
}

function confirmUnchanged(
  run: IndexRunContext,
  prepared: Extract<PreparedFile, { kind: 'unchanged' }>,
) {
  if (prepared.updateMtime)
    updateNoteMtime(run.lease, prepared.mtime, prepared.path, prepared.ctime);
  if (isSectioned(prepared.path) && hasIndexFailure(prepared.path, 'index'))
    clearIndexFailures(run.lease, prepared.path, 'index');
}

export async function indexFile(
  run: IndexRunContext,
  fullPath: string,
  contextLength?: number,
  force = false,
  policy?: Pick<IgnorePolicy, 'isIgnored'>,
): Promise<'indexed' | 'skipped' | { error: string; cause?: unknown }> {
  let attemptedFingerprint = fileFingerprint(fullPath, run);
  try {
    if (isSectioned(fullPath)) {
      // Retry keys are NFD. On case-sensitive filesystems the physical file
      // may have a different Unicode spelling, including in parent folders.
      fullPath =
        createNoteSourceReader(config.vaultPath).physicalPath(toPhysicalRelativePath(fullPath)) ??
        fullPath;
    }
    const chunkPolicy = await prepareChunkPolicy(run, false, contextLength);
    const preparationPolicy =
      policy ?? createIgnorePolicyForFiles([toPhysicalRelativePath(fullPath)]);
    for (let attempt = 0; attempt < 2; attempt++) {
      attemptedFingerprint = fileFingerprint(fullPath, run);
      const prepared = await prepareIndexFileWithSource(
        run,
        fullPath,
        chunkPolicy.chunkTokens,
        preparationPolicy,
        force,
      );
      assertIndexRun(run);
      if (prepared.kind === 'ignored') return 'skipped';
      if (prepared.kind === 'missing') {
        const removed = await retryIndexWrite(run, () =>
          withIndexMutation(run.lease, () => {
            try {
              statNoteSource(config.vaultPath, fullPath);
              return false;
            } catch (error) {
              if (
                !error ||
                typeof error !== 'object' ||
                !('code' in error) ||
                error.code !== 'ENOENT'
              )
                throw error;
            }
            deleteNote(run.lease, prepared.path);
            return true;
          }),
        );
        if (!removed) continue;
        bumpIndexVersion();
        throw new Error(`ENOENT: note no longer exists, ${prepared.path}`);
      }
      if (prepared.kind === 'unchanged') {
        confirmUnchanged(run, prepared);
        return 'skipped';
      }
      attemptedFingerprint = sourceFingerprint(run, prepared.fingerprint, fullPath);
      const published = await retryIndexWrite(run, () =>
        withIndexMutation(run.lease, () => {
          // Recheck only after SQLite admits this attempt. A busy wait may have
          // allowed another process or editor to replace/delete the source.
          let current: Stats;
          try {
            current = statNoteSource(config.vaultPath, fullPath);
          } catch (error) {
            if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
              deleteNote(run.lease, prepared.note.path);
              return 'skipped' as const;
            }
            throw error;
          }
          if (
            current.mtimeMs !== prepared.fingerprint.mtimeMs ||
            current.ctimeMs !== prepared.fingerprint.ctimeMs ||
            current.size !== prepared.fingerprint.size
          )
            return 'changed' as const;
          if (
            createIgnorePolicyForFiles([toPhysicalRelativePath(fullPath)]).isIgnored(
              prepared.note.path,
            )
          ) {
            deleteNote(run.lease, prepared.note.path, true);
            return 'skipped' as const;
          }
          publishDocument(run, prepared);
          return 'indexed' as const;
        }),
      );
      if (published === 'changed') continue;
      bumpIndexVersion();
      return published;
    }
    throw new Error(
      'The file kept changing during indexing; it will be retried after the next change.',
    );
  } catch (failure) {
    let error = failure;
    if (failure instanceof SourcePreparationError) {
      attemptedFingerprint = failure.fingerprint;
      error = failure.cause;
    }
    if (run.signal.aborted || error instanceof IndexLeaseLostError) throw error;
    if (error instanceof ContentFilterBatchCancelledError)
      return { error: error.message, cause: error };
    if (error instanceof ContentFilterError && error.scope === 'worker') {
      recordIndexFailure(run.lease, '', 'content-filter', attemptedFingerprint, error);
      throw error;
    }
    recordFileFailure(run, fullPath, attemptedFingerprint, error);
    if (process.env.LOG_LEVEL === 'debug')
      console.error('[indexer] error indexing', fullPath, error);
    return { error: error instanceof Error ? error.message : String(error), cause: error };
  }
}

function recordFileFailure(
  run: IndexRunContext,
  fullPath: string,
  fingerprint: string,
  error: unknown,
): void {
  try {
    recordIndexFailure(run.lease, toVaultRelativePath(fullPath), 'index', fingerprint, error);
  } catch (failure) {
    if (failure instanceof IndexLeaseLostError) throw failure;
    console.error('[indexer] could not record indexing failure:', failure);
  }
}

export async function indexFileWithRecovery(
  run: IndexRunContext,
  fullPath: string,
  contextLength: number,
  force = false,
  recoverDatabase?: () => void,
): Promise<'indexed' | 'skipped' | { error: string; cause?: unknown }> {
  const result = await indexFile(run, fullPath, contextLength, force);
  if (typeof result !== 'object' || !(result.cause instanceof IndexStorageError)) return result;
  process.stderr.write(
    '[auto-heal] Reopening SQLite after a file indexing storage error; retrying once.\n',
  );
  if (recoverDatabase) recoverDatabase();
  else recoverDatabaseForIndexing(run);
  assertIndexRun(run);
  const retry = await indexFile(run, fullPath, contextLength, force);
  if (typeof retry === 'object' && retry.cause instanceof IndexStorageError) throw retry.cause;
  return retry;
}

// Catalog edits can change the destination of a link in an untouched source.
export async function populateMissingLinks(run: IndexRunContext): Promise<void> {
  await runWithDatabaseRecovery(run, 'wiki link repair', () =>
    storePopulateMissingLinks(run.lease, createWikilinkResolver()),
  );
  await populateMissingMarkdownReferences(run);
}

/**
 * Populate resolved Markdown file links and external URLs after migration or a PDF catalog change
 * using the stored unresolved targets.
 */
// eslint-disable-next-line @typescript-eslint/require-await
export async function populateMissingMarkdownReferences(run: IndexRunContext): Promise<void> {
  storePopulateMissingMarkdownReferences(run.lease, resolveMarkdownReferencesForNote);
}

/**
 * Re-resolve wikilinks for ALL indexed notes unconditionally.
 * Called after every full vault reindex so that notes whose targets
 * didn't exist at index time get their links backfilled.
 */
// eslint-disable-next-line @typescript-eslint/require-await
async function resolveAllLinks(run: IndexRunContext): Promise<void> {
  storeResolveAllLinks(run.lease, createWikilinkResolver);
}

// eslint-disable-next-line @typescript-eslint/require-await
async function resolveAllMarkdownReferences(run: IndexRunContext): Promise<void> {
  storeResolveAllMarkdownReferences(run.lease, resolveMarkdownReferencesForNote);
}

/**
 * Remove notes that no longer belong in the index:
 * - notes matching updated ignore patterns
 * - notes whose files were deleted from disk
 * Called on server startup and during full reindex.
 */
export function cleanupStaleNotes(
  run: IndexRunContext,
  fsPaths?: Set<string>,
  policy = createIgnorePolicy(),
): void {
  try {
    run.signal.throwIfAborted();
    let deleted = cleanupIgnoredNotes(run.lease, config.ignorePatterns, policy.signature(), (p) =>
      policy.isIgnored(p),
    ).length;
    if (fsPaths)
      for (const notePath of getExistingNotePathSet()) {
        if (!fsPaths.has(notePath)) {
          deleteNote(run.lease, notePath);
          deleted++;
        }
      }
    if (deleted > 0) bumpIndexVersion();
    clearIndexFailures(run.lease, '', 'cleanup');
  } catch (error) {
    if (run.signal.aborted || error instanceof IndexLeaseLostError) throw error;
    try {
      recordIndexFailure(run.lease, '', 'cleanup', JSON.stringify(config.ignorePatterns), error);
    } catch (failure) {
      if (failure instanceof IndexLeaseLostError) throw failure;
      console.error('[indexer] could not record cleanup failure:', failure);
    }
    throw error;
  }
}

function scanAndCleanup(run: IndexRunContext): { files: string[]; policy: IgnorePolicy } {
  let operation = 'scan';
  try {
    return withIndexMutation(run.lease, () => {
      // A retry must scan after admission instead of deleting against an old
      // directory snapshot. No asynchronous work runs under this write lock.
      const policy = createIgnorePolicy();
      const files = scanVault(policy);
      operation = 'cleanup';
      cleanupStaleNotes(run, new Set(files.map(toVaultRelativePath)), policy);
      clearIndexFailures(run.lease, '', 'scan');
      return { files, policy };
    });
  } catch (error) {
    const busy =
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED');
    if (!busy && !run.signal.aborted && !(error instanceof IndexLeaseLostError)) {
      try {
        recordIndexFailure(run.lease, '', operation, fileFingerprint(config.vaultPath, run), error);
      } catch (failure) {
        if (!(failure instanceof IndexLeaseLostError))
          console.error('[indexer] could not record reconciliation failure:', failure);
      }
    }
    throw error;
  }
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

const PROGRESS_BAR_WIDTH = 20;
// Number of completed batches to wait before showing ETA (lets the rate stabilise)
const ETA_WARMUP_BATCHES = 3;

export function renderProgressLine(processed: number, total: number, etaStr: string): string {
  const pct = total > 0 ? processed / total : 1;
  const pctLabel = `${Math.round(pct * 100)}%`.padStart(4);
  const width = terminalWidth();
  const counts = `${pctLabel} (${processed}/${total} notes)`;
  const label = counts.length + etaStr.length + 10 <= width ? counts + etaStr : counts;
  const size = Math.min(PROGRESS_BAR_WIDTH, width - label.length - 4);
  if (size < 3) return (counts.length <= width ? counts : pctLabel.trim()).slice(0, width);
  const filled = Math.round(pct * size);
  const bar = '█'.repeat(filled) + '░'.repeat(size - filled);
  return `  ${bar}  ${label}`;
}

export function createIndexProgress(total: number, header: string) {
  const isTTY = process.stderr.isTTY === true;
  const indicator = isTTY ? createFileIndicator() : undefined;
  const logEvery = Math.max(config.batchSize, Math.floor(total / 10));
  let completedBatches = 0;
  process.stderr.write(`${header}\n`);
  if (isTTY) process.stderr.write(renderProgressLine(0, total, ''));
  const startTime = Date.now();

  return {
    trackFile: indicator?.trackFile,
    update(this: void, processed: number): void {
      completedBatches++;
      const elapsedSec = (Date.now() - startTime) / 1000;
      const rate = elapsedSec > 0 ? processed / elapsedSec : 0;
      const remainingSec =
        completedBatches >= ETA_WARMUP_BATCHES && rate > 0 && processed < total
          ? (total - processed) / rate
          : 0;
      const etaStr = remainingSec > 5 ? ` — ${formatDuration(remainingSec)} remaining` : '';

      if (isTTY) {
        process.stderr.write(`\r\x1b[2K${renderProgressLine(processed, total, etaStr)}`);
      } else if (processed % logEvery < config.batchSize || processed >= total) {
        const pct = total > 0 ? Math.round((processed / total) * 100) : 100;
        process.stderr.write(`${processed}/${total} (${pct}%)${etaStr}\n`);
      }
    },
    finish(): void {
      indicator?.finish();
    },
  };
}

export async function indexVaultSync(
  run: IndexRunContext,
  force = false,
  header = 'Indexing vault...',
  options: { requireClean?: boolean; recoverDatabase?: () => void } = {},
): Promise<IndexResult> {
  const { chunkTokens: contextLength } = await prepareChunkPolicy(run);
  const { files } = await runWithDatabaseRecovery(
    run,
    'stale-note cleanup',
    () => scanAndCleanup(run),
    options.recoverDatabase,
  );
  reportIndexProgress(run, files.length, 0);

  const result: IndexResult = { indexed: 0, skipped: 0, errors: [] };

  if (files.length === 0) {
    await runWithDatabaseRecovery(
      run,
      'link resolution',
      () => resolveAllLinks(run),
      options.recoverDatabase,
    );
    await runWithDatabaseRecovery(
      run,
      'markdown reference resolution',
      () => resolveAllMarkdownReferences(run),
      options.recoverDatabase,
    );
    await runWithDatabaseRecovery(
      run,
      'freshness update',
      () => updateLastIndexed(run.lease),
      options.recoverDatabase,
    );
    return result;
  }

  const progress = createIndexProgress(files.length, header);
  const startTime = Date.now();

  run.trackFile = progress.trackFile;
  try {
    for (let i = 0; i < files.length; i += config.batchSize) {
      const batch = files.slice(i, i + config.batchSize);
      const batchResult = await indexBatchWithRecovery(
        run,
        batch,
        contextLength,
        force,
        options.recoverDatabase,
      );
      result.indexed += batchResult.indexed;
      result.skipped += batchResult.skipped;
      result.errors.push(...batchResult.errors);

      const processed = Math.min(i + config.batchSize, files.length);
      reportIndexProgress(run, files.length, processed);
      progress.update(processed);
    }
  } finally {
    run.trackFile = undefined;
    progress.finish();
  }
  const elapsed = formatDuration((Date.now() - startTime) / 1000);
  const summaryParts = [`${result.indexed} indexed`, `${result.skipped} skipped`];
  if (result.errors.length > 0) {
    summaryParts.push(`${result.errors.length} error${result.errors.length > 1 ? 's' : ''}`);
  }
  process.stderr.write(`Done in ${elapsed} — ${summaryParts.join(', ')}\n`);
  for (const e of result.errors) {
    process.stderr.write(`  ${e.path}: ${e.error}\n`);
  }
  if (options.requireClean === true && result.errors.length > 0) {
    if (result.errors.every(({ path: file }) => isSectioned(file)))
      throw new Error(
        'Document coverage is partial. Other files remain searchable. Check ohs status and retry with ohs reindex --errors.',
      );
    throw new Error(
      `Full-vault reindex failed with ${result.errors.length} error${
        result.errors.length > 1 ? 's' : ''
      }; index freshness was not updated.`,
    );
  }

  await runWithDatabaseRecovery(
    run,
    'link resolution',
    () => resolveAllLinks(run),
    options.recoverDatabase,
  );
  await runWithDatabaseRecovery(
    run,
    'markdown reference resolution',
    () => resolveAllMarkdownReferences(run),
    options.recoverDatabase,
  );
  if (result.errors.length === 0)
    await runWithDatabaseRecovery(
      run,
      'freshness update',
      () => updateLastIndexed(run.lease),
      options.recoverDatabase,
    );
  return result;
}

function fileFingerprint(fullPath: string, run: IndexRunContext): string {
  let stat: Stats | undefined;
  try {
    stat = statSync(fullPath);
  } catch {
    /* Missing paths retry when created. */
  }
  return sourceFingerprint(run, stat, fullPath);
}

export function sourceFingerprint(
  run: IndexRunContext,
  stat: Pick<Stats, 'mtimeMs' | 'ctimeMs' | 'size'> | undefined,
  fullPath: string,
): string {
  const pdf = isPdf(fullPath)
    ? pdfVersion + ':' + String(process.env.OBSIDIAN_PDF_REMOTE === 'true') + ':'
    : '';
  const fingerprint = stat ? `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}` : 'missing';
  return (
    (isBook(fullPath)
      ? bookVersion + ':' + String(process.env.OBSIDIAN_DOCUMENTS_REMOTE === 'true') + ':'
      : pdf) +
    `${activeModelName()}:${config.apiBaseUrl}:${contentPolicyForRun(run)}:${fingerprint}`
  );
}

interface IndexQueue {
  token: string;
  paths: Set<string>;
  total: number;
  processed: number;
  running: boolean;
  work?: Promise<void>;
}
let currentQueue: IndexQueue | undefined;
let _indexingDbLock: Promise<void> = Promise.resolve();

/** @internal Reset module-level queue state for test isolation. */
export function resetIndexingState(): void {
  currentQueue = undefined;
  _indexingDbLock = Promise.resolve();
}

function queueFor(run: IndexRunContext): IndexQueue {
  assertIndexRun(run);
  if (currentQueue?.token !== run.lease.token) {
    currentQueue = {
      token: run.lease.token,
      paths: new Set(),
      total: 0,
      processed: 0,
      running: false,
    };
  }
  return currentQueue;
}

function enqueue(run: IndexRunContext, files: readonly string[]): void {
  const queue = queueFor(run);
  for (const file of files) {
    // Keep the filesystem spelling; only database-relative keys use NFD.
    const normalized = path.normalize(file);
    if (!queue.paths.has(normalized)) {
      queue.paths.add(normalized);
      queue.total++;
    }
  }
}

export function getIndexingStatus(): {
  queued: number;
  total: number;
  processed: number;
  isRunning: boolean;
} {
  const owner = readIndexOwner();
  return {
    queued: owner.queued,
    total: owner.total,
    processed: owner.processed,
    isRunning: owner.isRunning && owner.token !== null && owner.expiresAt > Date.now(),
  };
}

function publishProgress(run: IndexRunContext, queue: IndexQueue): void {
  if (
    !renewIndexLease(run.lease, {
      queued: queue.paths.size,
      total: queue.total,
      processed: queue.processed,
      isRunning: queue.running,
    })
  )
    throw new IndexLeaseLostError();
}

async function processQueue(run: IndexRunContext, contextLength: number): Promise<void> {
  const queue = queueFor(run);
  if (queue.work) return queue.work;
  queue.running = true;
  publishProgress(run, queue);
  const work = (async () => {
    let failed = 0;
    try {
      while (queue.paths.size > 0) {
        assertIndexRun(run);
        const batch = Array.from(queue.paths).slice(0, config.batchSize);
        for (const file of batch) queue.paths.delete(file);
        publishProgress(run, queue);
        const retryable = batch.filter(
          (file) =>
            !hasIndexFailure(toVaultRelativePath(file), 'index', fileFingerprint(file, run)),
        );
        const result = await indexBatchWithRecovery(run, retryable, contextLength, false);
        failed += batch.length - retryable.length;
        for (const error of result.errors) {
          process.stderr.write(`[indexer] ${error.path}: ${error.error}\n`);
          failed++;
        }
        queue.processed += batch.length;
        publishProgress(run, queue);
      }
      await populateMissingLinks(run);
      const suffix = failed ? ` — ${failed} errors` : '';
      process.stderr.write(`Indexing complete${suffix}\n`);
      if (failed === 0)
        await runWithDatabaseRecovery(run, 'background freshness update', () =>
          updateLastIndexed(run.lease),
        );
    } finally {
      queue.running = false;
      queue.work = undefined;
      if (!run.signal.aborted) {
        try {
          publishProgress(run, queue);
        } catch (error) {
          if (!(error instanceof IndexLeaseLostError))
            console.error('[indexer] could not save progress:', error);
        }
      }
    }
  })();
  queue.work = work;
  return work;
}

export async function drainIndexingRun(run: IndexRunContext): Promise<void> {
  if (currentQueue?.token === run.lease.token) await currentQueue.work?.catch(() => undefined);
}

export async function startBackgroundIndexing(
  run: IndexRunContext,
  contextLength: number,
): Promise<void> {
  const { files } = await runWithDatabaseRecovery(run, 'background stale-note cleanup', () =>
    scanAndCleanup(run),
  );
  enqueue(run, files);
  await processQueue(run, contextLength);
}

export interface WatcherHandle {
  /** Startup has settled, including cancellation or an error reported on stderr. */
  ready: Promise<void>;
  /** A fatal observation error, or undefined on normal close. Never rejects. */
  stopped: Promise<Error | undefined>;
  /** Stop observation and pending debounce timers; queued indexing has its own lifecycle. */
  close(): Promise<void>;
}

export function startWatcher(contextLength: number, run: IndexRunContext): WatcherHandle {
  const fileDelays = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingUnlinks = new Set<string>();
  const watchers: FSWatcher[] = [];
  const pendingReady = new Set<FSWatcher>();
  let linkTimer: ReturnType<typeof setTimeout> | undefined;
  let policyTimer: ReturnType<typeof setTimeout> | undefined;
  let policyRefreshPending = false;
  let closed = false;
  let settleReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    settleReady = resolve;
  });
  let settleStopped!: (error?: Error) => void;
  const stopped = new Promise<Error | undefined>((resolve) => {
    settleStopped = resolve;
  });
  function fail(error: unknown): void {
    if (closed || run.signal.aborted) return;
    settleStopped(
      error instanceof Error ? error : new Error('Filesystem watcher failed', { cause: error }),
    );
    settleReady();
  }
  let closing: Promise<void> | undefined;
  let lastErrorLog = -Infinity;
  const ownWatcher = (watcher: FSWatcher) => {
    watchers.push(watcher);
    pendingReady.add(watcher);
    watcher.on('ready', () => {
      pendingReady.delete(watcher);
      if (pendingReady.size === 0) settleReady();
    });
    watcher.on('error', (err: unknown) => {
      const now = Date.now();
      if (!closed && now - lastErrorLog >= 30_000) {
        lastErrorLog = now;
        console.warn('[watcher] filesystem watch error; index updates may be incomplete:', err);
      }
      fail(err);
    });
    return watcher;
  };
  const initialization = import('chokidar')
    .then(({ watch }) => {
      if (closed || run.signal.aborted) return;
      let watcherPolicy = createIgnorePolicy();
      const watcher = ownWatcher(
        watch(config.vaultPath, {
          backend: 'auto',
          ignored: (filePath: string, stats?: Stats) => {
            const base = path.basename(filePath);
            if (base === '.gitignore') return !config.respectGitignore;
            const rel = toVaultRelativePath(filePath);
            if (rel === '') return false;
            try {
              if ((stats ?? statSync(filePath)).isDirectory()) {
                return watcherPolicy.isIgnored(rel + '/');
              }
            } catch {
              // A vanished path can be a directory. Chokidar checks ancestors
              // when reconciling deletions, so applying the file extension filter
              // here would hide unlink events for all of its former children.
              return watcherPolicy.isIgnored(rel) && watcherPolicy.isIgnored(rel + '/');
            }
            if (!supportedDocument(base)) return true;
            return watcherPolicy.isIgnored(rel);
          },
          persistent: true,
          ignoreInitial: true,
        }),
      );
      let controlWatcher: FSWatcher | undefined;
      let controlFiles: readonly string[] = [];
      let controlKeys = new Set<string>();
      let ancestorKeys = new Set<string>();
      const controlKey = (file: string) => path.resolve(file);
      const updateControlTargets = (policyFiles: readonly string[]) => {
        // A deleted gitfile removes the context. Keep only that known locator
        // so recreating it restores the repository without discovering new roots.
        const nextFiles =
          policyFiles.length > 0
            ? policyFiles
            : controlFiles.filter((file) => path.basename(file) === '.git');
        const previousKeys = controlKeys;
        controlKeys = new Set(nextFiles.map(controlKey));
        ancestorKeys = new Set();
        for (const file of nextFiles) {
          for (let parent = path.dirname(file); ; parent = path.dirname(parent)) {
            ancestorKeys.add(controlKey(parent));
            if (parent === path.dirname(parent)) break;
          }
        }
        if (controlWatcher) {
          const added = nextFiles.filter((file) => !previousKeys.has(controlKey(file)));
          const removed = controlFiles.filter((file) => !controlKeys.has(controlKey(file)));
          if (added.length > 0) controlWatcher.add(added);
          if (removed.length > 0) controlWatcher.unwatch(removed);
        } else if (nextFiles.length > 0) {
          controlWatcher = ownWatcher(
            watch([...nextFiles], {
              // Native missing-file watches can miss the first creation on macOS.
              // Poll only these metadata files; the vault tree keeps its native backend.
              backend: 'polling',
              pollingInterval: 1000,
              persistent: true,
              ignoreInitial: true,
              ignored: (file: string) =>
                !controlKeys.has(controlKey(file)) && !ancestorKeys.has(controlKey(file)),
            }),
          );
          const changed = (file: string) => {
            if (controlKeys.has(controlKey(file))) schedulePolicyRefresh();
          };
          controlWatcher.on('add', changed);
          controlWatcher.on('change', changed);
          controlWatcher.on('unlink', changed);
        }
        controlFiles = nextFiles;
      };

      const handleFileChange = (filePath: string) => {
        const existing = fileDelays.get(filePath);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
          fileDelays.delete(filePath);
          if (closed || run.signal.aborted) return;
          void Promise.resolve()
            .then(() => {
              if (closed || run.signal.aborted) return;
              enqueue(run, [filePath]);
              return processQueue(run, contextLength);
            })
            .catch((err) => {
              if (!run.signal.aborted && !(err instanceof IndexLeaseLostError))
                console.warn('[watcher] queue processing error:', err);
            });
        }, config.debounce);
        fileDelays.set(filePath, timer);
      };

      const refreshPolicy = async () => {
        const { files, policy } = await runWithDatabaseRecovery(
          run,
          'watcher ignore policy cleanup',
          () => scanAndCleanup(run),
        );
        if (closed || run.signal.aborted) return;
        watcherPolicy = policy;
        updateControlTargets(policy.controlWatchFiles);
        watcher.add(config.vaultPath);
        enqueue(run, files);
        void processQueue(run, contextLength).catch((err) => {
          if (!run.signal.aborted && !(err instanceof IndexLeaseLostError))
            console.warn('[watcher] queue processing error:', err);
        });
      };
      const schedulePolicyRefresh = () => {
        if (closed || run.signal.aborted || policyRefreshPending || !config.respectGitignore)
          return;
        if (policyTimer) clearTimeout(policyTimer);
        policyTimer = setTimeout(() => {
          policyTimer = undefined;
          if (closed || run.signal.aborted) return;
          policyRefreshPending = true;
          void withIndexingDbLock(async () => {
            policyRefreshPending = false;
            if (closed || run.signal.aborted) return;
            await refreshPolicy();
          }).catch((err) => {
            if (!closed && !run.signal.aborted && !(err instanceof IndexLeaseLostError))
              console.warn('[watcher] ignore policy refresh error:', err);
          });
        }, config.debounce);
      };
      updateControlTargets(watcherPolicy.controlWatchFiles);

      const safeHandleFileChange = (filePath: string) => {
        if (closed || run.signal.aborted) return;
        try {
          if (path.basename(filePath) === '.gitignore') {
            schedulePolicyRefresh();
            return;
          }
          if (!supportedDocument(filePath)) return;
          handleFileChange(filePath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[watcher] file change error for ${filePath}: ${msg}`);
        }
      };

      // Coalesce subtree removals and let atomic saves settle before choosing a fallback.
      const scheduleLinkRepair = () => {
        if (linkTimer) clearTimeout(linkTimer);
        linkTimer = setTimeout(() => {
          void withIndexingDbLock(async () => {
            if (!closed && !run.signal.aborted) await populateMissingLinks(run);
          }).catch((error) => {
            if (!closed && !run.signal.aborted && !(error instanceof IndexLeaseLostError))
              console.warn('[watcher] link repair error:', error);
          });
        }, config.debounce);
      };

      const safeHandleUnlink = (filePath: string) => {
        if (closed || run.signal.aborted || pendingUnlinks.has(filePath)) return;
        pendingUnlinks.add(filePath);
        void withIndexingDbLock(async () => {
          try {
            if (closed || run.signal.aborted) return;
            if (path.basename(filePath) === '.gitignore') {
              schedulePolicyRefresh();
              return;
            }
            if (!supportedDocument(filePath)) return;
            const rel = toVaultRelativePath(filePath);
            if (hasIndexFailure(rel, 'delete', fileFingerprint(filePath, run))) return;
            const existing = fileDelays.get(filePath);
            if (existing) {
              clearTimeout(existing);
              fileDelays.delete(filePath);
            }
            const deleted = await runWithDatabaseRecovery(run, 'watcher unlink', () =>
              withIndexMutation(run.lease, () => {
                try {
                  statSync(filePath);
                  return false;
                } catch (error) {
                  if (!(
                    error &&
                    typeof error === 'object' &&
                    'code' in error &&
                    error.code === 'ENOENT'
                  ))
                    throw error;
                }
                deleteNote(run.lease, rel);
                bumpIndexVersion();
                return true;
              }),
            );
            if (closed || run.signal.aborted) return;
            if (deleted) scheduleLinkRepair();
            else handleFileChange(filePath);
          } catch (err) {
            if (run.signal.aborted || err instanceof IndexLeaseLostError) return;
            const msg = err instanceof Error ? err.message : String(err);
            try {
              recordIndexFailure(
                run.lease,
                toVaultRelativePath(filePath),
                'delete',
                fileFingerprint(filePath, run),
                err,
              );
            } catch (failure) {
              if (!(failure instanceof IndexLeaseLostError))
                console.error('[watcher] could not record delete failure:', failure);
            }
            console.warn(`[watcher] unlink error for ${filePath}: ${msg}`);
          } finally {
            pendingUnlinks.delete(filePath);
          }
        });
      };

      watcher.on('add', safeHandleFileChange);
      watcher.on('change', safeHandleFileChange);
      watcher.on('unlink', safeHandleUnlink);
    })
    .catch((err) => {
      if (!closed && !run.signal.aborted) console.warn('[watcher] chokidar load error:', err);
      fail(err);
    });
  const handle: WatcherHandle = {
    ready,
    stopped,
    close() {
      run.signal.removeEventListener('abort', onAbort);
      closed = true;
      settleReady();
      settleStopped();
      for (const timer of fileDelays.values()) clearTimeout(timer);
      fileDelays.clear();
      if (linkTimer) clearTimeout(linkTimer);
      if (policyTimer) clearTimeout(policyTimer);
      closing ??= initialization.then(async () => {
        const results = await Promise.allSettled(
          watchers.map((watcher) => Promise.resolve().then(() => watcher.close())),
        );
        const errors = results
          .filter((result) => result.status === 'rejected')
          .map((result) => result.reason as unknown);
        if (errors.length > 0)
          throw new AggregateError(errors, 'Failed to close filesystem watchers');
      });
      return closing;
    },
  };
  const onAbort = () => {
    // The owner awaits close again during cleanup; attach a rejection handler now
    // so an early close failure cannot become an unhandled rejection.
    void handle.close().catch(() => undefined);
  };
  run.signal.addEventListener('abort', onAbort, { once: true });
  if (run.signal.aborted) onAbort();
  return handle;
}

function createWikilinkResolver(
  rows?: ReturnType<typeof readWikiCatalogRows>,
): (raw: string[], fromPath: string) => string[] {
  let resolve: ReturnType<typeof createWikiTargetResolver> | undefined;
  return (raw, fromPath) => {
    if (raw.length === 0) return [];
    resolve ??= createWikiTargetResolver(rows ?? readWikiCatalogRows());
    const links = new Set<string>();
    for (const target of raw) {
      const match = resolve(target, fromPath);
      if (match && match !== fromPath) links.add(match);
    }
    return [...links];
  };
}

export function resolveWikilinks(content: string, fromPath: string): string[] {
  return createWikilinkResolver()(parseWikilinks(content), fromPath);
}
