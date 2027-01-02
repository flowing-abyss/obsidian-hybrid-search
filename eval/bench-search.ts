// A fresh worker for every vault, language direction and mode.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { activeModelName } from '../src/inference/embedder.js';
import { DeviceStateStore, getDeviceSignature } from '../src/inference/reranker-device-state.js';
import { reranker } from '../src/inference/reranker.js';
import { config } from '../src/runtime/config.js';
import { SearchTimingCollector, withSearchProfiling } from '../src/search/search-profile.js';
import { search, type SearchResult } from '../src/search/searcher.js';
import { closeDb, getDbVersion, openDb } from '../src/storage/db.js';
import { bumpIndexVersion } from '../src/storage/index-state.js';
import { scoreQuery, summarize, type BenchQuery } from './bench/metrics.js';
import {
  E5,
  GTE,
  modelDigest,
  parseCatalog,
  readJson,
  requireVault,
  rssPreload,
  selectQueries,
  sha,
  timing,
} from './bench/runtime.js';

const [split, mode, language, revision] = process.argv.slice(2);
assert(split && ['quick', 'work', 'xquad', 'load'].includes(split));
assert(
  mode === 'title' ||
    mode === 'hybrid' ||
    mode === 'semantic' ||
    mode === 'fulltext' ||
    mode === 'rerank',
);
assert(language && revision);
const vault = config.vaultPath;
requireVault(vault);
const dir = path.dirname(vault);
const name = path.basename(dir);
assert.equal(name.startsWith('xquad-'), split === 'xquad');
if (process.argv.includes('--offline'))
  globalThis.fetch = () => Promise.reject(new Error('Offline benchmark'));
assert.equal(activeModelName(), 'local:' + E5);
assert.equal(reranker.modelName, GTE);
const catalog = parseCatalog(vault);
const index = readJson<{
  manifest: string;
  modelHash: string;
  key: string;
  generation: number;
  docs: number;
}>(path.join(dir, 'index.json'));
assert.equal(index.manifest, sha(readFileSync(path.join(dir, 'manifest.json'))));
assert.equal(index.docs, catalog.size);
const all = readJson<BenchQuery[]>(path.join(dir, 'golden-set.json'));
const queries = selectQueries(all, split, language);
const options = {
  mode: mode === 'rerank' ? 'hybrid' : mode,
  limit: 10,
  rerank: mode === 'rerank',
  anchors: process.argv.includes('--anchors'),
  snippetLength: 300,
} as const;

// In this process only, check the actual KNN rows and raw cross-encoder outputs.
// A profiled stage alone does not distinguish success from a graceful fallback.
const opened = performance.now();
const db = openDb();
const openMs = performance.now() - opened;
assert.equal(getDbVersion(), index.generation);
let vectorRows = 0;
let sqlError: unknown;
let logits: number[] = [];
const score = reranker.scoreAll.bind(reranker);
reranker.scoreAll = async (text, candidates) => {
  const scores = await score(text, candidates);
  if (scores.length === candidates.length) logits = scores;
  return scores;
};
interface Statement {
  source: string;
  all: (...params: unknown[]) => unknown[];
}
const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as Statement;
const select = proto.all;
proto.all = function (...params) {
  try {
    const rows = select.apply(this, params);
    if (this.source.includes('embedding MATCH')) vectorRows += rows.length;
    return rows;
  } catch (error) {
    sqlError = error;
    throw error;
  }
};

function checkRows(rows: SearchResult[]) {
  assert(Array.isArray(rows) && rows.length <= 10);
  assert.equal(new Set(rows.map((r) => r.path)).size, rows.length);
  return rows.map((r, i) => {
    const doc = catalog.get(r.path);
    assert(
      doc && r.rank === i + 1 && Number.isFinite(r.score) && typeof r.snippet === 'string',
      'Invalid hit ' + r.path,
    );
    return doc;
  });
}

async function timed(q: BenchQuery, repeat = false) {
  if (!repeat) bumpIndexVersion();
  vectorRows = 0;
  logits = [];
  sqlError = undefined;
  const profiler = new SearchTimingCollector();
  const start = performance.now();
  const hits = await withSearchProfiling(profiler, () => search(q.text, options));
  const ms = performance.now() - start;
  if (sqlError) throw new Error('SQL search failed for ' + q.id, { cause: sqlError });
  const stages = profiler.summary().map((s) => s.stage);
  if (repeat) assert.equal(stages.length, 0, 'Expected a result cache hit');
  else {
    assert(stages.includes('filterAndFormat'));
    if (options.mode === 'hybrid' || options.mode === 'semantic') {
      assert(
        stages.includes('embedQuery') && stages.includes('vectorSearch') && vectorRows > 0,
        'Missing model results for ' + q.id,
      );
    }
    if (options.rerank)
      assert(
        logits.length > 1 && logits.every(Number.isFinite) && logits.some((x) => x !== 0),
        'Reranker failed for ' + q.id,
      );
  }
  const docs = checkRows(hits);
  const sample = {
    id: q.id,
    lang: q.lang,
    ms,
    vectorRows,
    reranked: logits.length,
    returned: docs.length,
    snippets: hits.filter((h) => h.snippet).length,
    anchors: hits.reduce((n, h) => n + (h.previewAnchors?.length ?? 0), 0),
  };
  return { docs, sample, hits };
}

function cli(q: BenchQuery, expected: SearchResult[]) {
  const start = performance.now();
  const p = spawnSync(
    process.execPath,
    [
      '--import',
      rssPreload,
      'dist/src/cli.js',
      'search',
      '--json',
      '--mode',
      'hybrid',
      '--limit',
      '10',
      '--snippet-length',
      '300',
      ...(options.anchors ? ['--anchors'] : []),
      '--',
      q.text,
    ],
    { encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
  );
  const ms = performance.now() - start;
  if (p.error) throw p.error;
  assert.equal(p.status, 0, p.stderr);
  assert(!/failed|error:/i.test(p.stderr), p.stderr);
  const rows = JSON.parse(p.stdout) as SearchResult[];
  checkRows(rows);
  const fields = ({ path, snippet, previewAnchors, primaryAnchorIndex }: SearchResult) => ({
    path,
    snippet,
    previewAnchors,
    primaryAnchorIndex,
  });
  assert.deepEqual(
    rows.map(fields),
    (JSON.parse(JSON.stringify(expected)) as SearchResult[]).map(fields),
  );
  const peakRssKiB = Number(/peakRssKiB=(\d+)/.exec(p.stderr)?.[1]);
  assert(peakRssKiB > 0);
  return { id: q.id, lang: q.lang, ms, peakRssKiB, returned: rows.length };
}
async function load() {
  assert.equal(mode, 'hybrid');
  // Round-robin across languages so the first hundred are not all Russian.
  const groups = Array.from(new Set(queries.map((q) => q.lang)), (lang) =>
    queries.filter((q) => q.lang === lang),
  );
  const sequence = Array.from(
    { length: 100 },
    (_, i) => groups[i % groups.length]![Math.floor(i / groups.length)]!,
  );
  const first = (await timed(sequence[0]!)).sample;
  const warmup = [];
  for (const q of sequence.slice(1, 6)) warmup.push((await timed(q)).sample);
  const warm = [],
    repeat = [],
    processes = [];
  for (const q of sequence) {
    const a = await timed(q),
      b = await timed(q, true);
    assert(isDeepStrictEqual(a.hits, b.hits), 'Unexpected cached response');
    warm.push(a.sample);
    repeat.push(b.sample);
    if (processes.length < Math.max(3, groups.length)) processes.push(cli(q, a.hits));
  }
  const report = (samples: { ms: number }[]) => ({ ...timing(samples.map((s) => s.ms)), samples });
  return {
    openMs,
    first,
    warmup,
    uncached: report(warm),
    repeat: report(repeat),
    cli: report(processes),
  };
}
const state = options.rerank ? new DeviceStateStore(getDeviceSignature(GTE, 256)) : undefined;
let device: 'cpu' | 'webgpu' | undefined;
async function quality() {
  const rows = [],
    samples = [];
  for (const q of queries) {
    const { docs, sample } = await timed(q);
    if (state) {
      const current = state.readDevice();
      assert(current, 'Missing reranker device');
      device ??= current;
      assert.equal(current, device, 'Reranker changed precision during run');
    }
    rows.push(scoreQuery(q, docs));
    samples.push(sample);
  }
  assert.equal(rows.length, queries.length);
  const summary = summarize(rows, name);
  return { rows, summary, samples };
}
try {
  const results = split === 'load' ? await load() : await quality();
  assert.equal(getDbVersion(), index.generation);
  const peakRssKiB = process.resourceUsage().maxRSS;
  const gteHash = device && (await modelDigest(GTE, device === 'cpu' ? 'int8' : 'fp16'));
  if (device) assert(gteHash, 'Missing reranker weights');
  console.log(
    JSON.stringify({
      config: {
        vault: name.startsWith('miracl-') ? 'miracl' : name,
        manifest: index.manifest,
        split,
        queries: queries.length,
        mode,
        queryLang: language,
        revision,
        limit: 10,
        anchors: options.anchors,
        snippetLength: options.snippetLength,
        model: E5,
        reranker: GTE,
        ...(device ? { device, gteHash } : {}),
        weights: index.modelHash,
        indexKey: index.key,
      },
      ...results,
      peakRssKiB,
    }),
  );
} finally {
  closeDb();
}
