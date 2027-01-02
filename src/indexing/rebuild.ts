import path from 'node:path';
import { DocumentExtractionError } from '../content/publication.js';
import { normalizeNotePath } from '../content/text-normalization.js';
import { activeModelName, getEmbeddingDim, primeEmbeddingDim } from '../inference/embedder.js';
import { config } from '../runtime/config.js';
import {
  getStoredEmbeddingDim,
  recordIndexFailure,
  saveIgnoreSettings,
  withIndexMutation,
} from '../storage/db.js';
import { IndexLeaseLostError } from '../storage/index-ownership.js';
import {
  beginRebuild,
  discardRebuilds,
  publishRebuild,
  readRebuildNotes,
  removeRebuildNote,
  setRebuildReferences,
  stageRebuildNote,
} from '../storage/index-rebuild.js';
import { bumpIndexVersion } from '../storage/index-state.js';
import { createIgnorePolicy } from '../vault/ignore.js';
import { statNoteSource } from '../vault/note-source.js';
import { reportIndexProgress } from './index-owner.js';
import { retryIndexWrite } from './index-write.js';
import {
  contentPolicyForRun,
  createIndexProgress,
  createPreparedReferenceResolver,
  prepareIndexFile,
  scanVault,
  sourceFingerprint,
  type IndexResult,
  type IndexRunContext,
} from './indexer.js';

type FailedDocuments = Map<string, { fingerprint: string; error: DocumentExtractionError }>;

function reportUnreadable(unreadable: FailedDocuments) {
  const errors = Array.from(unreadable, ([file, { error }]) => ({
    path: file,
    error: error.message,
  }));
  if (errors.length) {
    for (const entry of errors) process.stderr.write(`  ${entry.path}: ${entry.error}\n`);
    process.stderr.write(
      'Document coverage is partial. Check ohs status and retry with ohs reindex --errors.\n',
    );
  }
  return errors;
}

function recordUnreadable(run: IndexRunContext, unreadable: FailedDocuments) {
  for (const [file, failed] of unreadable)
    recordIndexFailure(run.lease, file, 'index', failed.fingerprint, failed.error);
}

/** Build away from active rows, then publish the complete compatible snapshot. */
export async function rebuildIndex(
  run: IndexRunContext,
  contextLength: number,
  options: { reason?: 'force' | 'content-policy' } = {},
): Promise<IndexResult> {
  const previousDimension = getStoredEmbeddingDim();
  let staged = false;
  let progress: ReturnType<typeof createIndexProgress> | undefined;
  try {
    const policyOnly = options.reason === 'content-policy';
    const dimension =
      policyOnly && previousDimension !== null
        ? previousDimension
        : await getEmbeddingDim({ refresh: true, signal: run.signal });
    primeEmbeddingDim(dimension);
    const preparationRun: IndexRunContext = {
      ...run,
      get contentFilter() {
        return run.contentFilter;
      },
      reuseEmbeddings: policyOnly,
    };
    const id = beginRebuild(run.lease, {
      modelName: activeModelName(),
      embeddingDim: dimension,
      contentPolicySignature: contentPolicyForRun(run),
      chunkPolicy: run.chunkPolicy,
      metadata: {
        vaultPath: config.vaultPath,
        apiBaseUrl: config.apiBaseUrl,
        apiModel: config.apiModel,
      },
    });
    staged = true;
    for (let pass = 0; pass < 3; pass++) {
      run.signal.throwIfAborted();
      const files = scanVault(undefined, run);
      reportIndexProgress(run, files.length, 0);
      progress = createIndexProgress(
        files.length,
        pass === 0 ? 'Reindexing vault...' : 'Checking changed notes...',
      );
      preparationRun.trackFile = progress.trackFile;
      const policy = createIgnorePolicy();
      const prior = new Map(readRebuildNotes(id).map((row) => [row.note.path, row]));
      const present = new Set<string>();
      const unreadable: FailedDocuments = new Map();
      for (let i = 0; i < files.length; i += config.batchSize) {
        const outcomes = await Promise.allSettled(
          files.slice(i, i + config.batchSize).map(async (file) => {
            run.signal.throwIfAborted();
            const relative = normalizeNotePath(
              path.relative(config.vaultPath, file).split(path.sep).join('/'),
            );
            present.add(relative);
            const existing = prior.get(relative);
            let current;
            try {
              current = statNoteSource(config.vaultPath, file);
            } catch {
              return;
            }
            if (
              existing &&
              existing.mtime === current.mtimeMs &&
              existing.note.sourceCtime === current.ctimeMs &&
              existing.size === current.size
            )
              return;
            const prepared = await prepareIndexFile(
              preparationRun,
              file,
              contextLength,
              policy,
              true,
            ).catch((error: unknown) => {
              run.signal.throwIfAborted();
              if (!(error instanceof DocumentExtractionError)) throw error;
              // Never publish an older staged edition for a failed replacement.
              unreadable.set(relative, {
                error,
                fingerprint: sourceFingerprint(run, current, file),
              });
              removeRebuildNote(run.lease, id, relative);
              return null;
            });
            if (!prepared) return;
            if (prepared.kind === 'prepared')
              stageRebuildNote(
                run.lease,
                id,
                prepared.note,
                prepared.frontmatterRaw,
                prepared.fingerprint,
                prepared.contentPolicySignature,
              );
            else if (prepared.kind === 'missing') removeRebuildNote(run.lease, id, prepared.path);
          }),
        );
        const failure = outcomes.find((outcome) => outcome.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
        const processed = Math.min(i + config.batchSize, files.length);
        reportIndexProgress(run, files.length, processed);
        progress.update(processed);
      }
      progress.finish();
      progress = undefined;
      for (const relative of prior.keys())
        if (!present.has(relative)) removeRebuildNote(run.lease, id, relative);
      const rows = readRebuildNotes(id);
      const byPath = new Map(rows.map((row) => [row.note.path, row]));
      const catalog = rows.map(({ note }) => ({
        path: note.path,
        title: note.title,
        aliases: JSON.stringify(note.aliases ?? []),
      }));
      const resolveReferences = createPreparedReferenceResolver(catalog);
      for (const row of rows)
        setRebuildReferences(run.lease, id, row.note.path, resolveReferences(row.note));
      const published = await retryIndexWrite(run, () =>
        withIndexMutation(run.lease, () => {
          const finalPolicy = createIgnorePolicy();
          const finalFiles = scanVault(finalPolicy, run);
          const stable =
            finalFiles.length === rows.length + unreadable.size &&
            finalFiles.every((file) => {
              const relative = normalizeNotePath(
                path.relative(config.vaultPath, file).split(path.sep).join('/'),
              );
              const row = byPath.get(relative);
              try {
                const stat = statNoteSource(config.vaultPath, file);
                const failed = unreadable.get(relative);
                if (failed) return failed.fingerprint === sourceFingerprint(run, stat, file);
                return (
                  row &&
                  row.mtime === stat.mtimeMs &&
                  row.note.sourceCtime === stat.ctimeMs &&
                  row.size === stat.size
                );
              } catch (error) {
                if (
                  error &&
                  typeof error === 'object' &&
                  'code' in error &&
                  error.code === 'ENOENT'
                )
                  return false;
                throw error;
              }
            });
          if (!stable) return false;
          publishRebuild(run.lease, id);
          saveIgnoreSettings(run.lease, config.ignorePatterns, finalPolicy.signature());
          recordUnreadable(run, unreadable);
          return true;
        }),
      );
      if (!published) continue;
      staged = false;
      bumpIndexVersion();
      process.stderr.write(`Done. ${rows.length} notes indexed.\n`);
      const errors = reportUnreadable(unreadable);
      return { indexed: rows.length, skipped: 0, errors };
    }
    throw new Error(
      'The vault kept changing during reindex; existing index preserved. Retry after the edits settle.',
    );
  } finally {
    progress?.finish();
    if (staged && !run.signal.aborted) {
      // A stale owner's cleanup is fenced just like publication.
      try {
        discardRebuilds(run.lease);
      } catch (error) {
        if (!(error instanceof IndexLeaseLostError))
          console.error('[indexer] could not clean abandoned rebuild:', error);
      }
    }
    if (!run.signal.aborted) {
      const active = getStoredEmbeddingDim() ?? previousDimension;
      if (active !== null) primeEmbeddingDim(active);
    }
  }
}
