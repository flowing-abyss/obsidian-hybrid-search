import { createHash } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  parseContentIgnorePatterns,
  type ContentIgnorePattern,
} from '../content/content-ignore.js';
import { activeModelName, getEmbeddingDim, primeEmbeddingDim } from '../inference/embedder.js';
import { config } from '../runtime/config.js';
import {
  assertEmbeddingModelCompatible,
  cleanupLegacyPaths,
  clearIndexFailures,
  getActiveContentPolicySignature,
  getStoredEmbeddingDim,
  getStoredIgnorePatterns,
  getStoredModel,
  IndexInitializationBusyError,
  initVecTable,
  openDb,
  readIndexOwner,
  recordIndexFailure,
  repairIndexIntegrity,
  saveConfigMeta,
} from '../storage/db.js';
import { IndexLeaseLostError } from '../storage/index-ownership.js';
import { discardRebuilds } from '../storage/index-rebuild.js';
import { prepareChunkPolicy } from './chunk-policy.js';
import {
  ContentFilterError,
  createContentFilter,
  policySignature,
  type ContentFilter,
} from './content-filter.js';
import {
  createIndexCoordinator,
  reportIndexProgress,
  type IndexRunContext as OwnerRunContext,
} from './index-owner.js';
import {
  contentPolicyForRun,
  drainIndexingRun,
  indexFileWithRecovery,
  indexVaultSync,
  populateMissingLinks,
  startBackgroundIndexing,
  startWatcher,
  type IndexResult,
  type IndexRunContext,
  type WatcherHandle,
} from './indexer.js';
import { rebuildIndex } from './rebuild.js';

export async function openIndexDatabase(options?: { rebuild?: boolean }): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      openDb(options);
      return;
    } catch (error) {
      const busy =
        error instanceof IndexInitializationBusyError ||
        (!!error &&
          typeof error === 'object' &&
          'code' in error &&
          (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED'));
      if (!busy || attempt >= 3) throw error;
      await delay([50, 150, 450][attempt]);
    }
  }
}

function reportRunFailure(run: IndexRunContext, operation: string, error: unknown): void {
  if (run.signal.aborted || error instanceof IndexLeaseLostError) return;
  try {
    recordIndexFailure(
      run.lease,
      '',
      operation,
      `${activeModelName()}:${config.apiBaseUrl}:${contentPolicyForRun(run)}`,
      error,
    );
  } catch (failure) {
    if (!(failure instanceof IndexLeaseLostError))
      console.error('[indexer] could not record indexing failure:', failure);
  }
}

async function prepareOwner(run: IndexRunContext): Promise<number> {
  try {
    return await initializeOwner(run);
  } catch (error) {
    reportRunFailure(run, 'initialize', error);
    throw error;
  }
}

async function initializeOwner(run: IndexRunContext): Promise<number> {
  run.signal.throwIfAborted();
  const stored = getStoredModel();
  if (stored && stored !== activeModelName())
    throw new Error(
      `Embedding model mismatch. Restore the indexed model or use full reindex --force. Existing index preserved.`,
    );
  assertEmbeddingModelCompatible(activeModelName());
  const chunkPolicy = await prepareChunkPolicy(run);
  const dimension = getStoredEmbeddingDim() ?? (await getEmbeddingDim({ signal: run.signal }));
  run.signal.throwIfAborted();
  primeEmbeddingDim(dimension);
  initVecTable(run.lease, dimension);
  cleanupLegacyPaths(run.lease);
  discardRebuilds(run.lease);
  repairIndexIntegrity(run.lease);
  saveConfigMeta(run.lease, {
    vaultPath: config.vaultPath,
    apiBaseUrl: config.apiBaseUrl,
    apiModel: config.apiModel,
  });
  await populateMissingLinks(run);
  clearIndexFailures(run.lease, '', 'initialize');
  return chunkPolicy.chunkTokens;
}

export interface IndexService {
  start(): void;
  close(): Promise<void>;
  reindex(options?: { path?: string; force?: boolean }): Promise<IndexResult>;
  reindexFiles(
    paths: string[],
    onProgress?: (processed: number, total: number) => void,
    trackFile?: IndexRunContext['trackFile'],
  ): Promise<IndexResult>;
}

export function createIndexService(): IndexService {
  let watcher: WatcherHandle | undefined;
  let started = false;
  let startupIgnorePatterns: string | undefined;
  let closed = false;
  let unreapedFilter: ContentFilter | undefined;
  const raw = config.contentIgnorePatternsRaw;
  let patterns: readonly ContentIgnorePattern[] = [];
  let configurationError: Error | undefined;
  try {
    patterns = parseContentIgnorePatterns(raw);
  } catch (error) {
    configurationError =
      error instanceof Error
        ? error
        : new Error('Invalid content ignore configuration', { cause: error });
  }
  const desired = configurationError
    ? `invalid:${createHash('sha256')
        .update(raw ?? '')
        .digest('hex')}`
    : policySignature(patterns);

  async function withContentRun<T>(
    owner: OwnerRunContext,
    work: (run: IndexRunContext, fail: (operation: string, error: unknown) => void) => Promise<T>,
  ): Promise<T> {
    if (started) {
      // Only a new service on an idle index can apply its startup override.
      // A returning owner must use the rules published while it was waiting.
      const published = getStoredIgnorePatterns();
      if (published !== undefined && published !== startupIgnorePatterns)
        process.env.OBSIDIAN_IGNORE_PATTERNS = published;
      startupIgnorePatterns = undefined;
    }
    if (unreapedFilter) {
      await unreapedFilter.close();
      unreapedFilter = undefined;
    }
    let filter: ContentFilter | undefined;
    let clearedWorkerFailure = false;
    const controller = new AbortController();
    const abortFromOwner = () => controller.abort(owner.signal.reason);
    owner.signal.addEventListener('abort', abortFromOwner, { once: true });
    if (owner.signal.aborted) abortFromOwner();
    function fail(operation: string, error: unknown): void {
      reportRunFailure(run, operation, error);
      controller.abort(error);
    }
    const run: IndexRunContext = {
      ...owner,
      signal: controller.signal,
      contentPolicySignature: desired,
      get contentFilter() {
        if (!patterns.length) return undefined;
        if (!filter) {
          const child = createContentFilter(patterns);
          const current: ContentFilter = {
            signature: desired,
            async project(body, options) {
              try {
                const projection = await child.project(body, options);
                if (!clearedWorkerFailure) {
                  clearIndexFailures(run.lease, '', 'content-filter');
                  clearedWorkerFailure = true;
                }
                return projection;
              } catch (error) {
                if (error instanceof ContentFilterError && error.scope === 'worker') {
                  fail('content-filter', error);
                }
                throw error;
              }
            },
            async close() {
              await child.close();
              if (filter === current) filter = undefined;
            },
          };
          filter = current;
        }
        return filter;
      },
    };
    async function closeFilter(): Promise<void> {
      try {
        await filter?.close();
      } catch (error) {
        unreapedFilter = filter;
        fail('content-filter', error);
        throw error;
      }
    }
    try {
      if (configurationError) {
        reportRunFailure(run, 'content-policy', configurationError);
        throw configurationError;
      }
      return await work(run, fail);
    } finally {
      owner.signal.removeEventListener('abort', abortFromOwner);
      await closeFilter();
    }
  }

  async function prepareContentOwner(
    run: IndexRunContext,
    allowTransition: boolean,
  ): Promise<number> {
    let contextLength: number;
    try {
      contextLength = (await prepareChunkPolicy(run)).chunkTokens;
    } catch (error) {
      reportRunFailure(run, 'initialize', error);
      throw error;
    }
    if (getActiveContentPolicySignature() !== desired) {
      try {
        if (!allowTransition)
          throw new Error(
            'Content policy changed in another process. Search remains available; restart with matching settings or reindex to apply this configuration.',
          );
        const stored = getStoredModel();
        if (stored && stored !== activeModelName())
          throw new Error(
            'Embedding model mismatch. Restore the indexed model or use full reindex --force. Existing index preserved.',
          );
        assertEmbeddingModelCompatible(activeModelName());
        await rebuildIndex(run, contextLength, { reason: 'content-policy' });
      } catch (error) {
        reportRunFailure(run, 'content-policy', error);
        throw error;
      }
    }
    await prepareOwner(run);
    clearIndexFailures(run.lease, '', 'content-policy');
    return contextLength;
  }

  function report(error: unknown): void {
    console.error(
      '[indexer] indexing stopped; search remains available:',
      error instanceof Error ? error.message : String(error),
    );
  }
  const coordinator = createIndexCoordinator({
    async acquireBackground(owner) {
      await withContentRun(owner, async (run, fail) => {
        try {
          const contextLength = await prepareContentOwner(run, false);
          run.signal.throwIfAborted();
          const current = startWatcher(contextLength, run);
          watcher = current;
          void current.stopped.then((error) => {
            if (error) fail('watcher', error);
          });
          await current.ready;
          run.signal.throwIfAborted();
          clearIndexFailures(run.lease, '', 'watcher');
          await startBackgroundIndexing(run, contextLength);
          if (!run.signal.aborted)
            await new Promise<void>((resolve) =>
              run.signal.addEventListener('abort', () => resolve(), { once: true }),
            );
          run.signal.throwIfAborted();
        } finally {
          await drainIndexingRun(run);
        }
      });
    },
    async releaseBackground() {
      const previous = watcher;
      watcher = undefined;
      await previous?.close();
    },
    onError: report,
  });
  async function runExplicitIndex(
    work: (run: IndexRunContext) => Promise<IndexResult>,
  ): Promise<IndexResult> {
    const result = await coordinator.foreground((owner) => withContentRun(owner, work));
    if (started && !closed && result.errors.length === 0) coordinator.start();
    return result;
  }
  return {
    start() {
      if (closed) throw new Error('Indexing service is closed');
      if (started) return;
      started = true;
      const owner = readIndexOwner();
      if (!owner.token || owner.expiresAt <= Date.now())
        startupIgnorePatterns = getStoredIgnorePatterns();
      if (!configurationError && getActiveContentPolicySignature() !== desired) {
        // Only a newly started service can request an automatic policy change.
        // Followers that later acquire ownership must accept the published policy.
        void coordinator
          .foreground((owner) => withContentRun(owner, (run) => prepareContentOwner(run, true)))
          .then(() => {
            if (!closed) coordinator.start();
          })
          .catch((error: unknown) => {
            if (!closed) report(error);
          });
      } else coordinator.start();
    },
    async close() {
      closed = true;
      try {
        await coordinator.close();
      } finally {
        await unreapedFilter?.close();
        unreapedFilter = undefined;
      }
    },
    reindexFiles(paths, onProgress, trackFile) {
      return runExplicitIndex(async (run) => {
        const contextLength = await prepareContentOwner(run, true);
        run.trackFile = trackFile;
        const result: IndexResult = { indexed: 0, skipped: 0, errors: [] };
        reportIndexProgress(run, paths.length, 0);
        for (const [index, notePath] of paths.entries()) {
          const status = await indexFileWithRecovery(
            run,
            path.join(config.vaultPath, notePath),
            contextLength,
            true,
          );
          if (status === 'indexed') result.indexed++;
          else if (status === 'skipped') result.skipped++;
          else {
            result.errors.push({ path: notePath, error: status.error });
            if (status.cause instanceof ContentFilterError) await run.contentFilter?.close();
          }
          reportIndexProgress(run, paths.length, index + 1);
          onProgress?.(index + 1, paths.length);
        }
        await populateMissingLinks(run);
        return result;
      });
    },
    reindex(options = {}) {
      return runExplicitIndex(async (run) => {
        if (options.force && !options.path) {
          try {
            const policy = await prepareChunkPolicy(run, true);
            return await rebuildIndex(run, policy.chunkTokens);
          } catch (error) {
            reportRunFailure(run, 'rebuild', error);
            throw error;
          }
        }
        const contextLength = await prepareContentOwner(run, true);
        if (!options.path)
          return indexVaultSync(run, false, 'Indexing vault...', { requireClean: true });
        reportIndexProgress(run, 1, 0);
        const status = await indexFileWithRecovery(
          run,
          path.join(config.vaultPath, options.path),
          contextLength,
          options.force,
        );
        await populateMissingLinks(run);
        if (status === 'indexed') return { indexed: 1, skipped: 0, errors: [] };
        if (status === 'skipped') return { indexed: 0, skipped: 1, errors: [] };
        return { indexed: 0, skipped: 0, errors: [{ path: options.path, error: status.error }] };
      });
    },
  };
}
