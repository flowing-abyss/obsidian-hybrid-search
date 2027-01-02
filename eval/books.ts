/** Run from the repository root with tsx. See fixtures/books/README.md. */
import type { Database } from 'better-sqlite3';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { capture } from './bench/identity.js';
import { benchEnv, dbFile, E5, modelDigest, readJson, sha, timing } from './bench/runtime.js';
import { watchSearchSql } from './bench/sql.js';
import { download, prepare, questions, verifyVault } from './books/corpus.js';
import { inspect } from './books/inspect.js';
import { compare, score, slices, summary } from './books/metrics.js';
import { evidenceChoice, replay, replaySummary } from './books/replay.js';

const {
  positionals: [action, first, second, third],
  values: { engine, mode, replay: withReplay },
} = parseArgs({
  allowPositionals: true,
  options: {
    engine: { type: 'string', default: process.cwd() },
    replay: { type: 'boolean' },
    mode: { type: 'string', default: 'hybrid' },
  },
});
const usage =
  'download CACHE | prepare NEW_VAULT [CACHE] | work|control VAULT OUT [--engine CHECKOUT] [--mode hybrid|semantic|fulltext] [--replay] | inspect VAULT OUT | compare BEFORE AFTER OUT';

function saveNew(file: string, result: unknown) {
  writeFileSync(file, JSON.stringify(result) + '\n', { flag: 'wx' });
}

// Observe the actual vector statements in this disposable process, including
// retries and the bounded-window reader's exhaustive L2 fallback.
function watchVectors(db: Database) {
  const sql = watchSearchSql(db);
  const lexical = new Map<string, number>();
  let windows: number[] = [],
    exact = 0;
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as {
    source: string;
    all: (...args: unknown[]) => unknown[];
  };
  const all = proto.all;
  proto.all = function (...args) {
    const hits = all.apply(this, args);
    if (this.source.includes('embedding MATCH')) windows.push(hits.length);
    else if (this.source.includes('vec_distance_l2')) exact++;
    if (
      withReplay &&
      this.source.includes('pdf_fts MATCH') &&
      hits.length &&
      typeof args[1] === 'string'
    ) {
      lexical.set(args[1], (hits[0] as { page: number }).page);
    }
    return hits;
  };
  return {
    lexical,
    reset() {
      lexical.clear();
      sql.reset();
      windows = [];
      exact = 0;
    },
    stats(id: string) {
      sql.check(id);
      return { windows, exact, vectorRows: sql.vectorRows };
    },
  };
}

function isolate(vault: string) {
  // The benchmark runs in its own process. Install the same isolation as the
  // multilingual benchmark before loading any module that can acquire SQLite.
  process.env = benchEnv(vault, process.env, true);
  globalThis.fetch = () => Promise.reject(new Error('Offline books benchmark'));
}
const url = (name: string) => pathToFileURL(path.resolve(engine, 'src', name + '.ts')).href;

async function run(split: 'work' | 'control', vault: string) {
  assert(mode === 'hybrid' || mode === 'semantic' || mode === 'fulltext');
  const data = await verifyVault(vault);
  const dbPath = path.join(vault, dbFile);
  assert(statSync(dbPath).isFile(), 'Index this fixture first');
  const queries = questions(split).filter((q) => data.mixed || q.path.endsWith('.md'));
  const modelHash = await modelDigest(E5, 'quantized');
  assert(modelHash, 'Incomplete offline E5 cache');
  isolate(vault);
  const { implementation } = capture(engine);
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- Git is a benchmark prerequisite.
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: engine,
    encoding: 'utf8',
  }).trim();
  const { openDb, closeDb, getStoredModel, getDbVersion } = (await import(
    url('storage/db')
  )) as typeof import('../src/storage/db.js');
  const { search } = (await import(
    url('search/searcher')
  )) as typeof import('../src/search/searcher.js');
  const { SearchTimingCollector, withSearchProfiling } = (await import(
    url('search/search-profile')
  )) as typeof import('../src/search/search-profile.js');
  const db = openDb();
  try {
    assert.equal(getStoredModel(), 'local:' + E5);
    const generation = getDbVersion();
    const actual = db.prepare('SELECT path,hash FROM notes').all() as {
      path: string;
      hash: string;
    }[];
    const hashes = new Map(
      actual.map((row) => [row.path.normalize('NFC'), row.hash.split(':').at(-1)]),
    );
    assert.deepEqual(
      hashes,
      new Map(data.manifest.map((row) => [row.file, row.hash])),
      'Reindex this fixture',
    );
    assert.equal(db.prepare('SELECT count(*) FROM index_failures').pluck().get(), 0);
    const chunks = db.prepare('SELECT count(*) FROM chunks').pluck().get() as number;
    assert.equal(db.prepare('SELECT count(*) FROM vec_chunks').pluck().get(), chunks);
    const documents = db
      .prepare(
        'SELECT path,count(*) AS chunks,count(distinct page) AS pages FROM notes n JOIN chunks c ON c.note_id=n.id GROUP BY n.id ORDER BY n.path',
      )
      .all();
    if (withReplay)
      assert(
        split === 'work' && mode === 'hybrid' && data.mixed,
        'Replay needs a mixed hybrid work run',
      );
    const pdf = data.mixed
      ? db
          .prepare(
            'SELECT n.path,count(*) AS pages,sum(p.ocr) AS ocr,sum(p.unreadable) AS unreadable FROM pdf_pages p JOIN notes n ON p.note_id=n.id GROUP BY n.path ORDER BY n.path',
          )
          .all()
      : [];
    const check = withReplay ? evidenceChoice(db) : undefined;
    const sql = watchVectors(db);
    const options = { mode, limit: 10, rerank: false, anchors: true, snippetLength: 300 } as const;
    const rows = [];
    for (const q of queries) {
      sql.reset();
      const profile = new SearchTimingCollector();
      const start = performance.now();
      const hits = await withSearchProfiling(profile, () => search(q.text, options));
      const ms = performance.now() - start;
      const stats = sql.stats(q.id);
      if (mode !== 'fulltext') assert(stats.vectorRows > 0, 'Missing vector results: ' + q.id);
      rows.push({
        ...score(q, hits),
        ms,
        ...stats,
        replay: check ? replay(check, q, hits[0], sql.lexical.get(hits[0]?.path ?? '')) : undefined,
        stages: Object.fromEntries(profile.summary().map((s) => [s.stage, s.totalMs])),
      });
    }
    assert.equal(generation, getDbVersion(), 'Index changed during search');
    assert.equal(capture(engine).implementation, implementation, 'Engine changed during search');
    return {
      config: {
        split,
        options,
        revision,
        implementation,
        model: E5,
        modelHash,
        node: process.version,
        cpu: cpus()[0]?.model,
        manifest: data.hash,
        mixed: data.mixed,
        labels: sha(JSON.stringify(queries)),
      },
      index: {
        generation,
        docs: hashes.size,
        chunks,
        documents,
        pdf,
        bytes: statSync(dbPath).size,
      },
      vector: {
        queries: rows.filter((r) => r.windows.length > 0).length,
        retried: rows.filter((r) => r.windows.length > 1).length,
        exact: rows.filter((r) => r.exact > 0).length,
      },
      firstMs: rows[0]!.ms,
      remainingMs: timing(rows.slice(1).map((r) => r.ms)),
      peakRssKiB: process.resourceUsage().maxRSS,
      replay: withReplay ? replaySummary(rows) : undefined,
      summaries: Object.fromEntries(
        Object.entries(slices(rows)).map(([key, set]) => [key, summary(set)]),
      ),
      rows,
    };
  } finally {
    closeDb();
  }
}

function contrasts(a: string, b: string) {
  type Run = Awaited<ReturnType<typeof run>>;
  const before = readJson<Run>(a),
    after = readJson<Run>(b);
  assert.equal(before.config.split, after.config.split);
  assert.equal(before.config.modelHash, after.config.modelHash);
  const mixed = before.config.mixed !== after.config.mixed;
  if (mixed) {
    assert.equal(before.config.implementation, after.config.implementation, 'Change only corpus');
    assert.deepEqual(before.config.options, after.config.options);
  } else {
    assert.equal(before.config.manifest, after.config.manifest);
    assert.equal(before.config.labels, after.config.labels);
  }
  const picked = (r: Run) =>
    slices(r.rows.filter((row) => !mixed || row.query.path.endsWith('.md')));
  const left = picked(before),
    right = picked(after);
  assert.deepEqual(new Set(Object.keys(left)), new Set(Object.keys(right)));
  return Object.fromEntries(
    Object.entries(left).map(([name, rows]) => [name, compare(rows, right[name]!)]),
  );
}

assert(first, usage);
if (action === 'download') await download(first);
else if (action === 'prepare') await prepare(path.resolve(first), second);
else if (action === 'inspect') {
  assert(second && !existsSync(second), usage);
  const vault = path.resolve(first);
  isolate(vault);
  const results = await inspect(vault, url);
  saveNew(second, results);
  assert(
    results.every((item) => !item.mismatches.length),
    'Reindex to refresh changed page digests',
  );
} else if (action === 'compare') {
  assert(second && third, usage);
  saveNew(third, contrasts(first, second));
} else {
  assert((action === 'work' || action === 'control') && second && !existsSync(second), usage);
  const report = await run(action, path.resolve(first));
  saveNew(second, report);
  console.log({ books: report.summaries.books, personal: report.summaries.personal });
}
