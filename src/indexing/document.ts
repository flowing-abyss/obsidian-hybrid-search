import { createHash } from 'node:crypto';
import {
  createChunkBoundaryIndex,
  estimateTokens,
  refineChunksToFit,
  type Chunk,
} from '../content/chunker.js';
import { projectionParts, sourceLocation, type DocumentSource } from '../content/document.js';
import {
  activeModelName,
  embedDetailed,
  getDocumentTokenPolicy,
  prepareEmbeddingInput,
} from '../inference/embedder.js';
import { config } from '../runtime/config.js';
import { getStoredEmbeddingDim, readIndexOwner, type PreparedIndexNote } from '../storage/db.js';
import { IndexLeaseLostError } from '../storage/index-ownership.js';
import { getReusableEmbeddings } from '../storage/index-queries.js';
import { previousPdfInputs } from '../storage/pdf-queries.js';
import {
  createDocumentTextProjector,
  embedChunksWithRecovery,
  type EmbeddedChunk,
} from './chunk-embedding.js';
import type { IndexRunContext } from './indexer.js';
// The input identity predates the new extractor. Identical provider, token
// policy and final embedding bytes remain reusable across extraction changes.
const pdfInputVersion = 'pdfium-3.0.1-tess-v1';

export function assertIndexRun(run: IndexRunContext): void {
  run.signal.throwIfAborted();
  const owner = readIndexOwner();
  if (owner.token !== run.lease.token || owner.expiresAt <= Date.now())
    throw new IndexLeaseLostError();
}

/** The source chooses extraction and segmentation, the index owns model budgets and retries. */
export async function prepareDocument(
  run: IndexRunContext,
  source: DocumentSource,
  contextLength: number,
): Promise<PreparedIndexNote> {
  assertIndexRun(run);
  const { path: relPath, version: hash, mtime } = source;
  const modelName = activeModelName();
  const doc = await source.extract(run.signal);
  run.signal.throwIfAborted();
  const { title, text: content } = doc;
  const semanticChunks = doc.segments
    .map(({ start, end, headings }) => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        end > content.length ||
        end < start
      )
        throw new Error('Invalid segment in extracted document');
      return {
        charStart: start,
        charEnd: end,
        text: content.slice(start, end),
        headingChain: headings ?? [],
      };
    })
    .filter((chunk) => chunk.text.trim().length > 0);
  let embeddedChunks: EmbeddedChunk[] = [];
  const pdfHashes = new WeakMap<Chunk, string>();
  let embeddingContext: string | null = null;
  if (semanticChunks.length > 0) {
    assertIndexRun(run);
    const boundaryIndex = createChunkBoundaryIndex(content);
    // Semantic splitting may retain a long fallback when all sections/windows
    // are too short. Enforce the body budget independently of the model limit.
    const bodyChunks = refineChunksToFit(
      content,
      semanticChunks,
      contextLength,
      estimateTokens,
      config.chunkOverlap,
      boundaryIndex,
    );
    if (bodyChunks.some((chunk) => estimateTokens(chunk.text) > contextLength)) {
      throw new Error(
        `Chunk size ${contextLength} is too small for this note. Increase OBSIDIAN_CHUNK_TOKENS and run ohs reindex --force.`,
      );
    }
    const tokenPolicy = await getDocumentTokenPolicy(run.chunkPolicy?.contextLength);
    const project = createDocumentTextProjector(title, tokenPolicy);
    const chunks = refineChunksToFit(
      content,
      bodyChunks,
      tokenPolicy.limit,
      (body, headingChain) => tokenPolicy.count(project(body, headingChain)),
      config.chunkOverlap,
      boundaryIndex,
    );
    const inputHashes = new WeakMap<Chunk, string>();
    const pdfKey = (input: string) =>
      createHash('sha256')
        .update(
          JSON.stringify([
            pdfInputVersion,
            modelName,
            config.apiBaseUrl,
            tokenPolicy.limit,
            prepareEmbeddingInput(input, 'document'),
          ]),
        )
        .digest('hex');
    const prior = doc.pdf && run.reuseEmbeddings !== false ? previousPdfInputs(relPath) : undefined;
    const rememberInput = (chunk: Chunk, input: string): void => {
      if (doc.pdf) pdfHashes.set(chunk, pdfKey(input));
      inputHashes.set(
        chunk,
        createHash('sha256')
          .update(JSON.stringify(prepareEmbeddingInput(input, 'document')))
          .digest('hex'),
      );
    };
    const inputContext = (prepared: readonly Chunk[]): string => {
      const digest = createHash('sha256').update(
        JSON.stringify([
          'document-input-sha256-v2',
          modelName,
          config.apiBaseUrl,
          tokenPolicy.limit,
        ]),
      );
      for (const chunk of prepared) {
        const fingerprint = inputHashes.get(chunk);
        if (fingerprint === undefined) throw new Error('Prepared embedding input is missing');
        digest.update(fingerprint);
      }
      return digest.digest('hex');
    };
    const dimension = run.reuseEmbeddings ? getStoredEmbeddingDim() : null;
    const preparedInputs =
      run.reuseEmbeddings && dimension !== null
        ? chunks.map((chunk) => {
            const input = project(chunk.text, chunk.headingChain);
            rememberInput(chunk, input);
            return input;
          })
        : undefined;
    const candidateContext = preparedInputs ? inputContext(chunks) : null;
    const reusable =
      candidateContext !== null && dimension !== null
        ? getReusableEmbeddings({
            path: relPath,
            hash,
            title,
            content,
            modelName,
            dimension,
            embeddingContext: candidateContext,
            chunks: chunks.map((chunk) => ({
              text: chunk.text,
              headingPath: chunk.headingChain.length ? chunk.headingChain.join(' > ') : null,
            })),
          })
        : null;
    embeddedChunks = reusable
      ? chunks.map((chunk, index) => ({ chunk, embedding: reusable[index]! }))
      : await embedChunksWithRecovery({
          source: content,
          chunks,
          preparedInputs,
          boundaryIndex,
          project,
          onPreparedInput: rememberInput,
          embed: (texts) => {
            assertIndexRun(run);
            if (prior?.size) {
              const known = texts.map((text) => prior.get(pdfKey(text)));
              const pending = texts.filter((_, i) => !known[i]);
              const fresh = pending.length
                ? embedDetailed(pending, 'document', { signal: run.signal })
                : Promise.resolve([]);
              return fresh.then((rows) => {
                let at = 0;
                return known.map((embedding) =>
                  embedding ? { ok: true as const, embedding } : rows[at++]!,
                );
              });
            }
            return embedDetailed(texts, 'document', { signal: run.signal });
          },
        });
    // Recovery keeps each accepted leaf object, but may replace and reorder the
    // initial chunks. Only an identical accepted sequence can use its earlier proof.
    embeddingContext =
      candidateContext !== null &&
      embeddedChunks.length === chunks.length &&
      embeddedChunks.every(({ chunk }, index) => chunk === chunks[index])
        ? candidateContext
        : inputContext(embeddedChunks.map(({ chunk }) => chunk));
  }
  assertIndexRun(run);
  const positions = new Map<string, number>();
  function headingRanges(chain: string[]): [number, number][] | undefined {
    if (!chain.some((heading) => heading.length > 128)) return;
    return chain.map((heading) => {
      const start = positions.get(heading) ?? content.indexOf(heading);
      if (start < 0) throw new Error('Heading is outside the projection');
      positions.set(heading, start);
      return [start, start + heading.length];
    });
  }
  return {
    path: relPath,
    pdf: doc.pdf,
    title,
    content,
    mtime,
    hash,
    embeddingContext,
    tags: doc.tags ?? [],
    aliases: doc.aliases,
    frontmatter: doc.frontmatter,
    frontmatterRaw: doc.frontmatterRaw,
    targets: doc.targets ?? { wiki: [], local: [], urls: [] },
    bodyStart: doc.bodyStart,
    parts: projectionParts(doc.projection),
    chunks: embeddedChunks.map(({ chunk, embedding }) => ({
      text: chunk.text,
      embedding,
      pdfInput: pdfHashes.get(chunk),
      headingPath: chunk.headingChain.length > 0 ? chunk.headingChain.join(' > ') : null,
      headingRanges: headingRanges(chunk.headingChain),
      start: chunk.charStart,
      end: chunk.charEnd,
      ...sourceLocation(doc, chunk.charStart, chunk.charEnd),
    })),
  };
}
