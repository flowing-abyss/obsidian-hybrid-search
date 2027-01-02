import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { SearchOptions, SearchResult } from '../../src/search/searcher.js';

import { cliDiagnostics } from './cli.js';
import { benchEnv, E5, rssPreload, timing } from './runtime.js';

interface Target {
  heading: string;
  sentence: string;
  query: string;
  start: number;
  end: number;
}

export function checkPassage(
  row: Pick<SearchResult, 'snippet' | 'previewAnchors' | 'primaryAnchorIndex'>,
  target: Target,
) {
  const anchor = row.previewAnchors?.[row.primaryAnchorIndex ?? -1];
  const fragmentHit =
    anchor?.kind === 'bm25' &&
    anchor.headingPath === target.heading &&
    anchor.charStart === target.start &&
    anchor.charEnd === target.end;
  return {
    snippetHit: row.snippet.includes(target.query),
    fragmentHit,
    jumpHit:
      fragmentHit &&
      anchor.matchText.includes(target.query) &&
      target.sentence.includes(anchor.matchText),
  };
}

const zebra = 'selected/Zebra.md';
const book = 'Journal.md';
const bulk = (i: number) => 'bulk/A' + String(i).padStart(5, '0') + '.md';
type Corpus = 'catalog' | 'cyrillic';
const limit = 10;

// The fixture supplies the oracle in UTF-16 offsets independently of OHS.
// Supplementary characters before each marker expose code point / byte mistakes.
function journal() {
  let source = '';
  const targets: Target[] = [];
  for (const query of ['гидрометр', 'барограф', 'термограф']) {
    for (let i = 0; i < 80; i++) {
      source +=
        '# День ' +
        (80 * targets.length + i + 1) +
        '\n\n' +
        '🗻 За перевалом стало прохладнее. Внизу виднелись сосны, камни и ручьи. Вечером мы повторили наблюдения. '.repeat(
          4,
        ) +
        '\n\n';
    }
    const heading = '# Станция ' + (targets.length + 1);
    const sentence =
      'В журнале экспедиции записали прибор ' + query + ' и номер последнего замера.';
    const start = source.length;
    source += heading + '\n\n' + sentence;
    targets.push({ query, heading, sentence, start, end: source.length });
    source += '\n\n';
  }
  for (const { query, start, end } of targets) {
    assert.equal(source.indexOf(query), source.lastIndexOf(query));
    assert.ok(source.slice(start, end).includes(query));
  }
  return { source, targets };
}

function prepare(vault: string, corpus: Corpus, append: boolean) {
  let bytes = 0;
  const digest = createHash('sha256');
  function add(name: string, text: string) {
    writeFileSync(path.join(vault, name), text, { flag: 'wx' });
    bytes += Buffer.byteLength(text);
    digest.update(name + '\0' + text + '\0');
  }
  if (corpus === 'cyrillic') {
    add(book, journal().source);
  } else {
    if (!append) {
      mkdirSync(path.join(vault, 'selected'));
      mkdirSync(path.join(vault, 'bulk'));
      add(
        zebra,
        '---\ntags: [needle]\nstage: Open\nkind: Target\n---\nuniqueterm is a document for the library #needle\n',
      );
    }
    // Empty bodies exercise the real metadata index without 10k unrelated embeddings.
    for (let i = append ? 10000 : 1; i <= (append ? 10000 : 9999); i++) {
      add(bulk(i), '---\ntags: [common]\nstage: Open\nkind: Background\n---\n');
    }
  }
  const files = readdirSync(vault, { recursive: true, encoding: 'utf8' }).filter((x) =>
    x.endsWith('.md'),
  ).length;
  assert.equal(files, corpus === 'cyrillic' ? 1 : append ? 10001 : 10000);
  return { files, writtenBytes: bytes, writtenSha256: digest.digest('hex') };
}

async function index(corpus: Corpus, append: boolean) {
  const storage = await import('../../src/storage/db.js');
  const { createIndexService } = await import('../../src/indexing/index-service.js');
  const service = createIndexService();
  const db = storage.openDb();
  const sizes = () => ({
    dbBytes: statSync(db.name).size,
    walBytes: statSync(db.name + '-wal', { throwIfNoEntry: false })?.size ?? 0,
  });
  try {
    const options = append ? { path: bulk(10000) } : { force: true };
    const t = performance.now();
    const result = await service.reindex(options);
    const reindexMs = performance.now() - t;
    const files = corpus === 'cyrillic' ? 1 : append ? 10001 : 10000;
    assert.deepEqual(result, { indexed: append ? 1 : files, skipped: 0, errors: [] });
    const count = (table: string) =>
      db
        .prepare('SELECT count(*) FROM ' + table)
        .pluck()
        .get() as number;
    const counts = { files: count('notes'), chunks: count('chunks'), vectors: count('vec_chunks') };
    assert.equal(count('index_failures'), 0);
    assert.equal(count('index_repair_notes'), 0);
    assert.equal(storage.getStoredEmbeddingDim(), 384);
    assert.equal(counts.files, files);
    assert.equal(counts.chunks, counts.vectors);
    assert.ok(corpus === 'cyrillic' ? counts.chunks >= 100 : counts.chunks === 1);
    const model = storage.getStoredModel();
    assert.equal(model, 'local:' + E5);
    const beforeCheckpoint = sizes();
    assert.deepEqual(db.pragma('wal_checkpoint(TRUNCATE)'), [{ busy: 0, log: 0, checkpointed: 0 }]);
    return {
      options,
      model,
      chunkPolicy: storage.getStoredChunkPolicy(),
      reindexMs,
      counts,
      beforeCheckpoint,
      ...sizes(),
    };
  } finally {
    await service.close();
    storage.closeDb();
  }
}

const rare = {
  rareTag: { tag: 'needle' },
  rareScope: { scope: 'selected' },
  rareField: { frontmatter: 'kind:target' },
};
const frequent = {
  frequentTag: { tag: 'common' },
  frequentScope: { scope: 'bulk' },
  frequentField: { frontmatter: 'kind:background' },
};
const filters = { ...rare, ...frequent };
const previews = {
  noPreview: { snippetLength: 0, anchors: false },
  snippet: { snippetLength: 300, anchors: false },
  anchored: { snippetLength: 300, anchors: true },
};
type Scenario = keyof typeof filters | keyof typeof previews;
function scenario(name: Scenario) {
  const target = name in previews ? journal().targets.at(-1) : undefined;
  const settings: SearchOptions = { ...filters, ...previews }[name];
  const options = { mode: 'fulltext' as const, limit, ...settings };
  const paths = target
    ? [book]
    : name in rare
      ? [zebra]
      : Array.from({ length: limit }, (_, i) => bulk(i + 1));
  return { query: target?.query ?? '', options, paths, target };
}

function checkRows(rows: SearchResult[], expected: string[]) {
  assert.equal(rows.length, expected.length);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.path, expected[i]);
    assert.equal(row.rank, i + 1);
    assert.ok(Number.isFinite(row.score));
  }
}

function inspect(rows: SearchResult[], s: ReturnType<typeof scenario>) {
  checkRows(rows, s.paths);
  const first = rows[0]!;
  if (!s.target) return { paths: s.paths };
  assert.ok(first.scores.bm25 && first.scores.bm25 > 0);
  assert.ok(first.snippet.length <= s.options.snippetLength!);
  if (!s.options.anchors) assert.equal(first.previewAnchors, undefined);
  const { snippetHit, fragmentHit, jumpHit } = checkPassage(first, s.target);
  const passage = {
    snippetHit: s.options.snippetLength ? snippetHit : null,
    fragmentHit: s.options.anchors ? fragmentHit : null,
    jumpHit: s.options.anchors ? jumpHit : null,
  };
  return { paths: s.paths, passage, snippet: first.snippet, anchors: first.previewAnchors ?? [] };
}

function timings(ms: number[]) {
  assert.equal(ms.length, 100);
  return { ...timing(ms), ms };
}

async function measure(name: Scenario) {
  const { search } = await import('../../src/search/searcher.js');
  const { bumpIndexVersion } = await import('../../src/storage/index-state.js');
  const { openDb, closeDb } = await import('../../src/storage/db.js');
  const s = scenario(name);
  async function request() {
    const t = performance.now();
    const rows = await search(s.query, s.options);
    return { ms: performance.now() - t, rows };
  }
  const start = performance.now();
  openDb();
  const openMs = performance.now() - start;
  try {
    const first = await request();
    const sample = inspect(first.rows, s);
    const warmup: number[] = [],
      warm: number[] = [],
      repeat: number[] = [];
    for (let i = -3; i < 100; i++) {
      bumpIndexVersion();
      const miss = await request();
      const hit = i >= 0 ? await request() : undefined;
      // OHS returns the same array by reference on answer-cache hits.
      assert.notEqual(miss.rows, first.rows, 'Unexpected cache hit after invalidation');
      assert.deepEqual(miss.rows, first.rows);
      if (hit) {
        assert.equal(hit.rows, miss.rows, 'Expected an exact repeat from the answer cache');
        warm.push(miss.ms);
        repeat.push(hit.ms);
      } else warmup.push(miss.ms);
    }
    return {
      name,
      ...s,
      sample,
      openMs,
      firstMs: first.ms,
      warmupMs: warmup,
      warm: timings(warm),
      repeat: timings(repeat),
    };
  } finally {
    closeDb();
  }
}

function catalogPaths() {
  return [...Array.from({ length: 10000 }, (_, i) => bulk(i + 1)), zebra];
}

async function verify(corpus: Corpus, append: boolean) {
  const { search } = await import('../../src/search/searcher.js');
  const { openDb, closeDb } = await import('../../src/storage/db.js');
  const db = openDb();
  try {
    if (corpus === 'catalog') {
      const queries = [];
      for (const options of [rare.rareScope, rare.rareTag]) {
        for (const query of ['', 'uniqueterm']) {
          const rows = await search(query, { ...options, mode: 'fulltext', limit });
          checkRows(rows, [zebra]);
          if (query) assert.ok(rows[0]!.snippet.includes(query));
          queries.push({ query, options, path: rows[0]!.path });
        }
      }
      const eligible: Record<string, number> = {};
      if (append) {
        const paths = catalogPaths();
        checkRows(await search('', { frontmatter: 'stage:open', limit: 0 }), paths);
        for (const [name, opts] of Object.entries(filters)) {
          const rows = await search('', { ...opts, limit: 0 });
          checkRows(rows, name in rare ? [zebra] : paths.slice(0, -1));
          eligible[name] = rows.length;
        }
      }
      return { files: append ? 10001 : 10000, queries, eligible };
    }
    const { source, targets } = journal();
    const results = [];
    for (const target of targets) {
      const offset = source.indexOf(target.query);
      const chunks = db
        .prepare('SELECT char_start, char_end FROM chunks WHERE char_start<=? AND char_end>?')
        .all(offset, offset);
      assert.deepEqual(chunks, [{ char_start: target.start, char_end: target.end }]);
      const rows = await search(target.query, { mode: 'fulltext', limit, ...previews.anchored });
      checkRows(rows, [book]);
      results.push({ target, offset, ...checkPassage(rows[0]!, target), actual: rows[0] });
    }
    const hits = {
      n: results.length,
      snippet: results.filter((x) => x.snippetHit).length,
      fragment: results.filter((x) => x.fragmentHit).length,
      jump: results.filter((x) => x.jumpHit).length,
    };
    return { utf16Units: source.length, hits, results };
  } finally {
    closeDb();
  }
}

function child(vault: string, args: string[], cli = false) {
  const env = benchEnv(
    vault,
    {
      HOME: homedir(),
      USERPROFILE: homedir(),
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      npm_config_offline: 'true',
    },
    true,
  );
  const entry = cli ? [path.resolve('dist/src/cli.js')] : ['--import', 'tsx', import.meta.filename];
  const t = performance.now();
  const result = spawnSync(process.execPath, ['--import', rssPreload, ...entry, ...args], {
    cwd: cli ? vault : process.cwd(),
    env,
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const wallMs = performance.now() - t;
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const peakRssKiB = cli
    ? cliDiagnostics(result.stderr).peakRssKiB
    : Number(/peakRssKiB=(\d+)/.exec(result.stderr)?.[1]);
  assert.ok(peakRssKiB > 0);
  return { wallMs, peakRssKiB, output: JSON.parse(result.stdout) as unknown };
}

function cliSearch(vault: string, name: Scenario) {
  const s = scenario(name);
  const opts = s.options;
  const args = [
    'search',
    ...(s.query ? [s.query] : []),
    '--mode',
    'fulltext',
    '--limit',
    String(limit),
    '--json',
  ];
  for (const key of ['scope', 'tag', 'frontmatter'] as const) {
    const value = opts[key];
    if (typeof value === 'string') args.push('--' + key, value);
  }
  if (opts.anchors) args.push('--anchors');
  if (opts.snippetLength !== undefined) args.push('--snippet-length', String(opts.snippetLength));
  const { output, ...stats } = child(vault, args, true);
  return { args, ...stats, sample: inspect(output as SearchResult[], s) };
}

function checkUnlimitedCli(vault: string) {
  const paths = catalogPaths();
  return [
    ['--frontmatter', 'stage:open'],
    ['--scope', 'bulk', '--scope', 'selected'],
  ].flatMap((selection) =>
    [undefined, 0, 4].map((n) => {
      const args = ['search', ...selection, '--json'];
      if (n !== undefined) args.push('--limit', String(n));
      const { output, ...stats } = child(vault, args, true);
      const rows = output as SearchResult[];
      checkRows(rows, n ? paths.slice(0, n) : paths);
      return { args, ...stats, rows: rows.length, last: rows.at(-1)?.path };
    }),
  );
}

async function worker(stage: string, corpus: Corpus, option?: string) {
  const vault = process.env.OBSIDIAN_VAULT_PATH!;
  assert.equal(path.dirname(path.dirname(vault)), path.resolve(tmpdir()));
  assert.match(path.basename(path.dirname(vault)), /^ohs-probes-[a-zA-Z0-9]+$/);
  assert.ok(corpus === 'catalog' || corpus === 'cyrillic');
  assert.equal(path.basename(vault), corpus);
  const append = option === 'append';
  if (stage === 'prepare') return prepare(vault, corpus, append);
  if (stage === 'index') return index(corpus, append);
  if (stage === 'verify') return verify(corpus, append);
  assert.equal(stage, 'measure');
  return measure(option as Scenario);
}

function runCorpus(corpus: Corpus) {
  const temp = mkdtempSync(path.join(tmpdir(), 'ohs-probes-'));
  const vault = path.join(temp, corpus);
  try {
    mkdirSync(vault);
    const run = (stage: string, ...options: string[]) => child(vault, [stage, corpus, ...options]);
    const setup = (...options: string[]) => ({
      prepare: run('prepare', ...options),
      index: run('index', ...options),
      verification: run('verify', ...options),
    });
    const initial = setup();
    const addition = corpus === 'catalog' ? setup('append') : undefined;
    const limits = corpus === 'catalog' ? checkUnlimitedCli(vault) : undefined;
    const names = Object.keys(corpus === 'catalog' ? filters : previews) as Scenario[];
    const scenarios = names.map((name) => {
      const cli = cliSearch(vault, name);
      const api = run('measure', name);
      const output = api.output as Awaited<ReturnType<typeof measure>>;
      assert.deepEqual(cli.sample, output.sample, 'CLI/API mismatch for ' + name);
      return { name, cli, api: { ...api, output } };
    });
    return { initial, addition, limits, scenarios };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function runProbes() {
  return {
    osCache: 'uncontrolled',
    sequence:
      'CLI followed by a fresh API process, open, first query, 3 warm-ups, 100 pairs (invalidate with bumpIndexVersion, search, repeat).',
    catalog: runCorpus('catalog'),
    cyrillic: runCorpus('cyrillic'),
  };
}

if (process.argv[1] === import.meta.filename) {
  const [stage, corpus, option] = process.argv.slice(2);
  const result = stage ? await worker(stage, corpus as Corpus, option) : runProbes();
  console.log(JSON.stringify(result));
}
