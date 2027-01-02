import { pdfVersion } from '../content/pdf.js';
import { getChunkPolicyStatus } from '../indexing/chunk-policy.js';
import { getIndexingStatus } from '../indexing/indexer.js';
import { activeModelName, useRemoteEmbeddings } from '../inference/embedder.js';
import { config } from '../runtime/config.js';
import { getIndexFailures, getStats } from '../storage/db.js';
import { pdfCoverage } from '../storage/pdf-queries.js';

export interface StatusPayloadOptions {
  contextLength: number;
  version: string;
}

/**
 * The status report shared by the `status` command, the stdio IPC action and the
 * mcp tool, so every consumer sees the same field names.
 */
export function buildStatusPayload({
  contextLength,
  version,
}: StatusPayloadOptions): Record<string, unknown> {
  const stats = getStats();
  const indexingStatus = getIndexingStatus();

  return {
    ...pdfCoverage(),
    document_search: pdfVersion,
    total: stats.total,
    indexed: stats.indexed,
    // Notes with no body to embed — empty or frontmatter-only. They are still
    // indexed for title, tag and fulltext search, so this is not a failure.
    notes_without_chunks: stats.withoutChunks,
    pending: indexingStatus.queued,
    indexing: {
      running: indexingStatus.isRunning,
      processed: indexingStatus.processed,
      total: indexingStatus.total,
      // A watcher removes a batch from its queue before extracting the PDFs.
      remaining: Math.max(indexingStatus.queued, indexingStatus.total - indexingStatus.processed),
      ...(stats.failedChunks || stats.failedIndexing ? { retry: 'ohs reindex --errors' } : {}),
    },
    chunks: stats.chunks,
    // Chunks the embedding provider rejected. Unlike the above, this is a failure.
    failed_chunks: stats.failedChunks,
    failed_indexing: stats.failedIndexing,
    indexing_errors: getIndexFailures(),
    links: stats.links,
    last_indexed: stats.lastIndexed,
    db_size_mb:
      stats.dbSizeBytes !== null ? Math.round((stats.dbSizeBytes / 1024 / 1024) * 10) / 10 : null,
    // Null in local mode: config.apiBaseUrl always holds the OpenAI default, so
    // reporting it unconditionally names an endpoint nothing is talking to.
    api_base_url: useRemoteEmbeddings() ? config.apiBaseUrl : null,
    // The model the index was built with.
    model: stats.embeddingModel,
    // The model this process would embed with now. The two differ whenever the
    // environment drifted from the index — the case that silently breaks search.
    active_model: activeModelName(),
    embedding_dim: stats.embeddingDim,
    context_length: contextLength,
    chunk_tokens: getChunkPolicyStatus(contextLength).chunkTokens,
    version,
    ignore_patterns: config.ignorePatterns,
    respect_gitignore: config.respectGitignore,
    include_patterns: config.includePatterns,
  };
}
