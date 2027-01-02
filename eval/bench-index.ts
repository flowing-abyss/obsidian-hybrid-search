// Run one vault in its own process. SQLite, tokenizer and model state are process-local.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';

import path from 'node:path';
import { extractMarkdownNote } from '../src/content/note-extractor.js';
import { createIndexService } from '../src/indexing/index-service.js';
import { activeModelName } from '../src/inference/embedder.js';
import { config } from '../src/runtime/config.js';
import {
  closeDb,
  getDb,
  getDbVersion,
  getStoredChunkPolicy,
  getStoredEmbeddingDim,
  getStoredModel,
  openDb,
} from '../src/storage/db.js';
import { matchesIndex, workerSource } from './bench/identity.js';
import {
  dbFile,
  E5,
  indexFingerprint,
  modelDigest,
  readJson,
  requireVault,
  save,
  sha,
} from './bench/runtime.js';

const vault = config.vaultPath;
requireVault(vault);
const root = path.dirname(vault);
const dbPath = path.join(vault, dbFile);
const record = path.join(root, 'index.json');
const manifest = sha(readFileSync(path.join(root, 'manifest.json')));
const action = process.argv[2];
assert(['ensure', 'full', 'incremental', 'parse'].includes(action!));
assert.equal(activeModelName(), 'local:' + E5);
if (process.argv.includes('--offline'))
  globalThis.fetch = () => Promise.reject(new Error('Offline benchmark'));

function checkParser(file: string) {
  const raw = readFileSync(path.join(vault, file), 'utf8');
  const end = raw.indexOf('\n---\n');
  assert(raw.startsWith('---\ntitle: ') && end >= 11, file);
  const extracted = extractMarkdownNote(raw, file);
  assert.equal(extracted.title, JSON.parse(raw.slice(11, end)), file);
  assert.equal(extracted.content, raw.slice(end + 5), file);
  return extracted.title.length > 0;
}

const weights = () => modelDigest(E5, 'quantized');

function disk() {
  const bytes = (suffix: string) => statSync(dbPath + suffix, { throwIfNoEntry: false })?.size ?? 0;
  return { sqlite: bytes(''), wal: bytes('-wal') };
}

// Independent of SQLite row IDs, mtimes and the order in which the indexer read files.
function snapshot(files: string[]) {
  const db = getDb();
  const count = (table: string) =>
    db
      .prepare('SELECT count(*) FROM ' + table)
      .pluck()
      .get() as number;
  assert.equal(count('index_failures'), 0);
  assert.equal(count('index_repair_notes'), 0);
  assert.equal(getStoredModel(), activeModelName());
  assert.equal(getStoredEmbeddingDim(), 384);
  const docs = count('notes'),
    chunks = count('chunks'),
    vectors = count('vec_chunks');
  assert.equal(docs, files.length);
  assert.equal(count('notes_fts_bm25'), docs);
  assert.equal(vectors, chunks);
  assert(vectors > 0);
  const digest = createHash('sha256');
  let i = 0;
  for (const row of db
    .prepare('SELECT path,title,hash,content_hash,tags,aliases FROM notes ORDER BY path')
    .iterate() as Iterable<{ path: string; hash: string }>) {
    assert.equal(row.path, files[i++]);
    assert.equal(row.hash, sha(readFileSync(path.join(vault, row.path))), row.path);
    digest.update(JSON.stringify(row));
  }
  let found = 0;
  for (const raw of db
    .prepare(
      `SELECT n.path,c.chunk_index,c.start,c.end,c.char_start,c.char_end,c.heading_ranges,c.heading_path,c.source_spans,v.embedding
 FROM chunks c JOIN vec_chunks v ON c.id=v.chunk_id JOIN notes n ON n.id=c.note_id
 ORDER BY n.path,c.chunk_index`,
    )
    .iterate()) {
    const { embedding, ...chunk } = raw as { embedding: Buffer; path: string };
    assert.equal(embedding.length, 384 * 4);
    digest.update(JSON.stringify(chunk)).update(embedding);
    found++;
  }
  assert.equal(found, chunks);
  return { docs, chunks, vectors, policy: getStoredChunkPolicy(), digest: digest.digest('hex') };
}

function postings() {
  const db = getDb();
  const markers = db
    .prepare(
      "SELECT n.path FROM notes_fts_bm25 f JOIN notes n ON n.id=f.rowid WHERE notes_fts_bm25 MATCH 'ohsbenchrevision' ORDER BY n.path",
    )
    .pluck()
    .all();
  const hash = createHash('sha256');
  for (const name of ['bm25', 'fuzzy']) {
    db.exec(
      `CREATE VIRTUAL TABLE temp.vocab_` +
        name +
        ` USING fts5vocab(main,notes_fts_` +
        name +
        `,row)`,
    );
    for (const row of db
      .prepare('SELECT term,doc,cnt FROM vocab_' + name + ' ORDER BY term')
      .iterate())
      hash.update(JSON.stringify(row));
  }
  return { markers, terms: hash.digest('hex') };
}

async function run() {
  const files = readdirSync(vault)
    .filter((f) => f.endsWith('.md'))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  if (action === 'parse')
    return {
      documents: files.length,
      titled: files.filter(checkParser).length,
      peakRssKiB: process.resourceUsage().maxRSS,
    };
  const source = workerSource();
  const { indexer } = source;
  assert.equal(indexer, process.argv[3], 'Index implementation changed');
  const previous =
    action === 'ensure' && existsSync(record) && existsSync(dbPath)
      ? readJson<{ key: string; generation: number; digest: string }>(record)
      : undefined;
  const offline = process.argv.includes('--offline');
  const cachedWeights = previous || offline ? await weights() : null;
  if (offline) assert(cachedWeights, 'Incomplete offline E5 cache');
  const db = openDb();
  try {
    const reused = !!(
      previous &&
      cachedWeights &&
      matchesIndex(source, previous.key, manifest, cachedWeights) &&
      previous.generation === getDbVersion()
    );
    const start = performance.now();
    let changed;
    if (!reused) {
      const service = createIndexService();
      changed = await service
        .reindex({ force: action !== 'incremental' })
        .finally(() => service.close());
      assert.deepEqual(changed.errors, []);
      if (action !== 'incremental') assert.equal(changed.indexed, files.length);
    }
    const ms = performance.now() - start;
    const beforeCheckpoint = disk();
    const peakRssKiB = process.resourceUsage().maxRSS;
    const state = snapshot(files);
    if (reused) assert.equal(state.digest, previous.digest, 'Index content changed');
    const modelHash = reused ? cachedWeights : await weights();
    assert(modelHash, 'Incomplete E5 cache');
    const generation = getDbVersion();
    const key = indexFingerprint(manifest, modelHash, indexer);
    assert.equal((db.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[])[0]!.busy, 0);
    const result = {
      reused,
      ms,
      peakRssKiB,
      changed,
      beforeCheckpoint,
      ...disk(),
      ...state,
      ...(action === 'ensure' ? {} : postings()),
      modelHash,
      key,
      generation,
      manifest,
    };
    if (!reused) save(record, result);
    else if (previous.key !== key) save(record, { ...previous, key });
    return result;
  } finally {
    closeDb();
  }
}
console.log(JSON.stringify(await run()));
