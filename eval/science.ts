// Run with tsx in a fresh process. Only the prepared vault and local E5 are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { matchesIndex, workerSource } from './bench/identity.js';
import {
  benchEnv,
  dbFile,
  E5,
  modelDigest,
  nodeEntry,
  readJson,
  save,
  sha,
  timing,
} from './bench/runtime.js';
import { watchSearchSql } from './bench/sql.js';
import { measure, type Query } from './science/metrics.js';

const [dir, out, split = 'work', ...modes] = process.argv.slice(2);
assert(
  dir && out && ['work', 'control'].includes(split),
  'tsx eval/science.ts DIR NEW_OUT [work|control] [--extend|--replay=RUN_JSON] [fulltext semantic hybrid]',
);
const replay = modes[0]?.startsWith('--replay=') ? modes.shift()!.slice(9) : undefined;
if (replay !== undefined) assert(replay.length > 0, 'Specify an index run record');
const extend = modes[0] === '--extend';
if (extend) modes.shift();
assert(
  modes.every((m) => ['fulltext', 'semantic', 'hybrid'].includes(m)),
  'Unknown mode',
);
const vault = path.resolve(dir, 'dataset');
const manifestPath = path.resolve(dir, 'manifest.json');
const manifest = readJson<{
  name: string;
  docs: number;
  files: string;
  queries: string;
  split?: string;
}>(manifestPath);
const pdf = manifest.name.startsWith('pdf-');
assert(
  /^(?:qasper|pdf|paired|sample)-(?:dev|test|train)$|^(?:candidates|extra|expanded|full)$/.test(
    manifest.name,
  ),
);
if (replay) assert(!extend, 'A frozen index cannot be extended');
if (extend)
  assert(
    ['extra', 'expanded', 'full'].includes(manifest.name),
    'Extend only a larger SciFact-Open vault',
  );
if (manifest.split) assert.equal(split, manifest.split === 'test' ? 'control' : 'work');
assert(lstatSync(vault).isDirectory());
const hash = createHash('sha256');
const files = readdirSync(vault)
  .filter((f) => !f.startsWith('.'))
  .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
assert.equal(files.length, manifest.docs);
for (const name of files) {
  const file = path.join(vault, name);
  assert(lstatSync(file).isFile() && name.endsWith(pdf ? '.pdf' : '.md'));
  hash.update(name + '\t' + sha(readFileSync(file)) + '\n');
}
assert.equal(hash.digest('hex'), manifest.files, 'Changed vault');
const queriesPath = path.resolve(dir, 'queries.json');
assert.equal(sha(readFileSync(queriesPath)), manifest.queries);
const queries = readJson<Query[]>(queriesPath).filter((q) => !q.split || q.split === split);
assert(queries.length);
assert(!existsSync(out), 'Choose a fresh result directory');
mkdirSync(out, { recursive: true });
process.env = benchEnv(vault, process.env, true);
globalThis.fetch = () => Promise.reject(new Error('Offline benchmark'));
const { implementation, indexer } = workerSource();
const modelHash = await modelDigest(E5, 'quantized');
assert(modelHash, 'Cache local E5 first');
const { getCpuSessionOptions } = await import('../src/inference/inference-settings.js');
const { activeModelName } = await import('../src/inference/embedder.js');
const { openDb, closeDb, getDbVersion } = await import('../src/storage/db.js');
const { bumpIndexVersion } = await import('../src/storage/index-state.js');
const { search } = await import('../src/search/searcher.js');
assert.equal(activeModelName(), 'local:' + E5);

function indexWorker(folder: string, action: 'ensure' | 'incremental') {
  const raw = execFileSync(
    process.execPath,
    [...nodeEntry('eval/bench-index.ts'), action, indexer, '--offline'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      env: benchEnv(folder, process.env, true),
    },
  );
  return JSON.parse(raw) as { generation: number; reused: boolean; docs: number };
}

function markdownIndex() {
  if (!extend) return indexWorker(vault, 'ensure');
  const base = path.resolve(vault, '../../candidates');
  const folder = path.join(base, 'dataset');
  const source = path.join(folder, dbFile);
  const target = path.join(vault, dbFile);
  assert(!existsSync(target) && !existsSync(target + '-wal'), 'Extend only a fresh target');
  const descriptor = path.join(base, 'manifest.json');
  const original = readJson<{ queries: string; name: string }>(descriptor);
  assert(original.name === 'candidates' && original.queries === manifest.queries);
  const { key } = readJson<{ key: string }>(path.join(base, 'index.json'));
  assert(
    modelHash && matchesIndex(workerSource(), key, sha(readFileSync(descriptor)), modelHash),
    'Source index incompatible',
  );
  assert(lstatSync(source).isFile());
  const prior = indexWorker(folder, 'ensure');
  assert(
    prior.reused && prior.docs === 12236 && !existsSync(source + '-wal'),
    'Use a closed matching candidate index',
  );
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  return indexWorker(vault, 'incremental');
}

async function sqliteDigest(file: string) {
  const hasher = createHash('sha256');
  for await (const chunk of createReadStream(file)) hasher.update(chunk as Buffer);
  return hasher.digest('hex');
}

async function frozenIndex(file: string) {
  const prior = readJson<{
    modelHash: string;
    manifest: string;
    implementation: string;
    index: {
      digest: string;
      sqliteDigest?: string;
      generation: number;
      vectors: number;
      docs: number;
      sqlite: number;
    };
  }>(file);
  const target = path.join(vault, dbFile);
  assert.equal(prior.modelHash, modelHash);
  assert.equal(prior.manifest, sha(readFileSync(manifestPath)));
  assert.equal(prior.index.docs, files.length);
  assert(
    !statSync(target + '-wal', { throwIfNoEntry: false })?.size,
    'Close and checkpoint the source index',
  );
  // bench-index hashes the logical Markdown rows separately from the SQLite file.
  const expected = pdf ? prior.index.digest : prior.index.sqliteDigest;
  assert.equal(expected, await sqliteDigest(target), 'SQLite index changed');
  return { ...prior.index, reused: true, from: prior.implementation };
}

async function pdfIndex() {
  const { createIndexService } = await import('../src/indexing/index-service.js');
  const db = openDb();
  const service = createIndexService();
  const start = performance.now();
  const changed = await service.reindex({ force: true }).finally(() => service.close());
  const ms = performance.now() - start;
  assert.deepEqual(changed.errors, []);
  assert.equal(changed.indexed, files.length);
  const vectors = db.prepare('SELECT count(*) FROM vec_chunks').pluck().get() as number;
  assert(vectors > 0 && vectors === db.prepare('SELECT count(*) FROM chunks').pluck().get());
  db.pragma('wal_checkpoint(TRUNCATE)');
  return {
    generation: getDbVersion(),
    vectors,
    docs: files.length,
    ms,
    sqlite: statSync(path.join(vault, dbFile)).size,
    digest: await sqliteDigest(path.join(vault, dbFile)),
  };
}

try {
  const index = replay
    ? await frozenIndex(replay)
    : pdf
      ? await pdfIndex()
      : {
          ...markdownIndex(),
          sqliteDigest: await sqliteDigest(path.join(vault, dbFile)),
        };
  const sql = watchSearchSql(openDb());
  assert.equal(index.generation, getDbVersion());
  const metadata = {
    manifest: sha(readFileSync(manifestPath)),
    modelHash,
    implementation,
    index,
    split,
    engine: process.version,
    cpu: cpus()[0]?.model,
    threads: getCpuSessionOptions()?.intraOpNumThreads ?? 'auto',
  };
  save(path.join(out, 'run.json'), metadata);
  for (const mode of modes.length ? modes : ['fulltext', 'semantic', 'hybrid']) {
    assert(mode === 'fulltext' || mode === 'semantic' || mode === 'hybrid');
    const rows = [];
    for (const q of queries) {
      const scope = q.task === 'paper' ? q.path : undefined;
      bumpIndexVersion();
      sql.reset();
      const start = performance.now();
      const hits = await search(q.text, {
        scope,
        mode,
        limit: 10,
        anchors: true,
        snippetLength: 300,
      });
      const ms = performance.now() - start;
      sql.check(q.id);
      if (mode !== 'fulltext') assert(sql.vectorRows > 0, 'Missing E5 rows ' + q.id);
      if (scope) assert(hits.every((hit) => hit.path === scope));
      const metrics = measure(q, hits);
      const results = hits.map((hit) => {
        const { path, score, primaryAnchorIndex, previewAnchors } = hit;
        const { page, pages } = hit as { page?: number; pages?: number[] };
        return {
          page,
          pages,
          path,
          score,
          primaryAnchorIndex,
          previewAnchors: previewAnchors?.map((a) => ({
            kind: a.kind,
            charStart: a.charStart,
            charEnd: a.charEnd,
          })),
        };
      });
      rows.push({ id: q.id, group: q.group, task: q.task, lang: q.lang, metrics, results, ms });
    }
    assert.equal(index.generation, getDbVersion());
    assert.equal(workerSource().implementation, implementation, 'Engine changed during run');
    const latency = timing(rows.map((r) => r.ms));
    save(path.join(out, mode + '.json'), {
      ...metadata,
      mode,
      rows,
      latency,
      peakRssKiB: process.resourceUsage().maxRSS,
    });
    console.log(mode, latency.n, latency.p50);
  }
} finally {
  closeDb();
}
