// After npm run build, run from a checkout with this file:
// node eval/long-documents.mjs --vectors 100128 --docs 256 --runs 3 --seed 2873 [PR FINAL ...]
// The first checkout builds one synthetic index. Each checkout reads it in a fresh process.
// The reference can have previewIssues. Other checkouts, or a standalone run, must have none.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const dimensions = 384;
const normal = new Float32Array(dimensions).fill(10 / 256);
const skew = new Float32Array(dimensions).fill(-10 / 256);
const load = (root, name) => import(pathToFileURL(path.join(root, 'dist', name + '.js')).href);
const size = (file) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const peak = () => process.resourceUsage().maxRSS;

function isolate(dir) {
  for (const key of Object.keys(process.env))
    if (/^(OBSIDIAN_|OPENAI_|LOCAL_EMBEDDING|RERANKER_|HF_TOKEN|HUGGING_FACE_HUB_TOKEN)/i.test(key))
      delete process.env[key];
  Object.assign(process.env, {
    OBSIDIAN_VAULT_PATH: dir,
    OBSIDIAN_RESPECT_GITIGNORE: 'false',
    OPENAI_BASE_URL: 'https://fixture.invalid',
    OPENAI_EMBEDDING_MODEL: 'dense384',
  });
  globalThis.fetch = async (url) => {
    assert.equal(url, 'https://fixture.invalid/embeddings');
    return globalThis.Response.json({ data: [{ index: 0, embedding: [...normal] }] });
  };
}

// A repeating block of four notes has a long book, a short note, a medium
// book and another short note. Distribute all remaining chunks in a 3:1 ratio.
function lengths(vectors, docs) {
  const counts = Array.from({ length: docs }, (_, i) => (i % 2 ? 1 + (i % 3) : 0));
  const remaining = vectors - counts.reduce((a, b) => a + b);
  const at = (i) => Math.floor((i * remaining) / docs);
  for (let i = 0; i < docs; i += 4) {
    counts[i] = at(i + 3) - at(i);
    counts[i + 2] = at(i + 4) - at(i + 3);
  }
  return counts;
}

function section(i, j, last) {
  const place = ['lagoon', 'moraine', 'valley', 'tundra', 'caldera'][(i + j) % 5];
  const rare = last && i < 24 && i % 2 === 0 ? 'zirconite ' : '';
  const body = `Station ${i} sample ${j} near the ${place}. Night temperature fell below freezing. Meltwater reached the gauge at dawn. `;
  const slope = i % 3 === 1 ? 'Северный склон 🏔️' : 'Northern slope.';
  return `## Survey ${i} / ${j}\n${rare}glacier observations. ${body.repeat(1 + ((i + j) % 5))}\n${slope}\n\n`;
}

// Enumerate the original dense inputs before writing them. All coordinates
// are multiples of 1/256 and the scaled sum of squares is at most 384*26²,
// so the only Float32 rounding in L2 is the final square root.
function closest(chunks, query, id, first, file) {
  let distance = Infinity,
    index;
  for (const [j, { embedding }] of chunks.entries()) {
    let squared = 0;
    for (let k = 0; k < dimensions; k++) squared += (embedding[k] - query[k]) ** 2;
    const d = Math.fround(Math.sqrt(squared));
    if (d < distance) {
      distance = d;
      index = j;
    }
  }
  return { path: file, note_id: id, chunk_id: first + index, chunk_index: index, distance };
}

async function build(root, { vectors, docs, seed }) {
  const storage = await load(root, 'test/helpers/owned-storage');
  const db = storage.openDb();
  const counts = lengths(vectors, docs);
  const winners = [],
    dominant = [];
  let state = seed,
    offset = 0,
    markdownBytes = 0,
    maxDbWalBytes = 0;
  const start = performance.now();
  try {
    storage.initVecTable(dimensions);
    for (const [i, n] of counts.entries()) {
      const file = (i % 8 < 6 ? 'field/' : 'archive/') + i + '.md';
      let content = '';
      const chunks = Array.from({ length: n }, (_, j) => {
        const text = section(i, j, j === n - 1);
        const charStart = content.length;
        content += text;
        const embedding = new Float32Array(dimensions);
        for (let k = 0; k < dimensions; k++) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
          // Only book zero occupies the negative orthant. Every one of its
          // chunks is nearer to the skew query than every other book.
          embedding[k] = (1 + (state >>> 28)) / (i ? 256 : -256);
        }
        return {
          text,
          embedding,
          headingPath: text.slice(0, text.indexOf('\n')),
          start: charStart,
          end: content.length,
          charStart,
          charEnd: content.length,
        };
      });
      winners.push(closest(chunks, normal, i + 1, offset + 1, file));
      dominant.push(closest(chunks, skew, i + 1, offset + 1, file));
      storage.upsertSearchNote({
        path: file,
        title: 'Survey ' + i,
        chunks,
        content,
        mtime: 1,
        tags: [i < 16 || i % 2 === 0 ? 'core' : 'extra'],
        frontmatter: { stage: i < 16 || i % 2 === 1 ? 'open' : 'closed' },
        targets: { wiki: [], local: [], urls: [] },
      });
      offset += n;
      markdownBytes += Buffer.byteLength(content);
      maxDbWalBytes = Math.max(maxDbWalBytes, size(db.name) + size(db.name + '-wal'));
    }
    assert.equal(db.pragma('wal_checkpoint(TRUNCATE)')[0].busy, 0);
    assert.equal(db.prepare('SELECT count(*) FROM vec_chunks').pluck().get(), vectors);
    const top = (rows) =>
      rows
        .sort(
          (a, b) =>
            a.distance - b.distance || a.chunk_index - b.chunk_index || a.note_id - b.note_id,
        )
        .slice(0, 10);
    const wide = winners.filter((_, i) => i % 8 < 6);
    const narrow = wide.filter((r) => r.note_id <= 16);
    return {
      vectors,
      documents: docs,
      maxChunks: counts.reduce((a, b) => Math.max(a, b)),
      dominantChunks: counts[0],
      wideVectors: wide.reduce((n, r) => n + counts[r.note_id - 1], 0),
      narrowVectors: narrow.reduce((n, r) => n + counts[r.note_id - 1], 0),
      markdownBytes,
      dbBytes: size(db.name),
      walBytes: size(db.name + '-wal'),
      maxDbWalBytes,
      setupMs: performance.now() - start,
      peakRssKiB: peak(),
      oracle: { normal: top(winners), skew: top(dominant), wide: top(wide), narrow: top(narrow) },
    };
  } finally {
    storage.closeDb();
  }
}

async function read({ root, runs, oracle }) {
  const storage = await load(root, 'test/helpers/owned-storage');
  const { createVectorReader } = await load(root, 'src/storage/search-queries');
  const { buildFilterPredicate } = await load(root, 'src/contracts/filter-predicate');
  const { bumpIndexVersion } = await load(root, 'src/storage/index-state');
  const { search } = await load(root, 'src/search/searcher');
  const results = {};
  async function measure(name, fn, verify) {
    const times = [];
    let sample, warmupMs;
    for (let i = -1; i < runs; i++) {
      bumpIndexVersion();
      const t = performance.now();
      const rows = await fn();
      const elapsed = performance.now() - t;
      if (i < 0) {
        sample = rows;
        warmupMs = elapsed;
      } else {
        times.push(elapsed);
        assert.deepEqual(rows, sample);
      }
      assert.equal(new Set(rows.map((r) => r.path)).size, 10);
      assert.equal(rows.length, 10);
      verify(rows);
    }
    const json = JSON.stringify(sample, (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    );
    results[name] = {
      times,
      warmupMs,
      rssBytes: process.memoryUsage.rss(),
      paths: sample.map((r) => r.path),
      rows: oracle[name] ? undefined : sample,
      hash: createHash('sha256').update(json).digest('hex'),
    };
  }
  storage.openDb();
  try {
    for (const [name, filters] of Object.entries({
      normal: {},
      skew: {},
      wide: { scope: 'field' },
      narrow: { scope: 'field', tag: 'core', frontmatter: 'stage:open' },
    })) {
      const reader = createVectorReader(
        name === 'skew' ? skew : normal,
        'dense384',
        10,
        buildFilterPredicate(filters),
      );
      await measure(name, reader, (rows) =>
        assert.deepEqual(
          rows.map(({ path, note_id, chunk_id, chunk_index, distance }) => ({
            path,
            note_id,
            chunk_id,
            chunk_index,
            distance,
          })),
          oracle[name],
        ),
      );
    }
    for (const [name, query] of [
      ['rare', 'zirconite'],
      ['common', 'glacier'],
      ['hybrid', 'glacier'],
    ]) {
      const mode = name === 'hybrid' ? 'hybrid' : 'fulltext';
      await measure(
        name,
        () => search(query, { mode, anchors: true, snippetLength: 400, limit: 10 }),
        (rows) => {
          if (mode === 'hybrid') assert.ok(rows.some((r) => r.scores.semantic > 0));
          for (const [j, row] of rows.entries()) {
            assert.equal(row.rank, j + 1);
            assert.ok(row.scores.bm25 > 0 || row.scores.semantic > 0);
          }
        },
      );
    }
    return { root, peakRssKiB: peak(), results };
  } finally {
    storage.closeDb();
  }
}

// Compare each distinct display with the original after all timed readers
// have exited. A reference checkout may expose a pre-existing preview bug.
function inspect(dir, reader) {
  const issues = [];
  for (const [name, { rows }] of Object.entries(reader.results)) {
    if (!rows) continue;
    const term = name === 'rare' ? 'zirconite' : 'glacier';
    for (const row of rows) {
      const file = row.path;
      assert.match(file, /^(field|archive)\/\d+\.md$/);
      const source = readFileSync(path.join(dir, file), 'utf8');
      if (!row.snippet.includes(term)) issues.push({ name, file, issue: 'missing term' });
      if (!row.previewAnchors?.length || row.primaryAnchorIndex !== 0)
        issues.push({ name, file, issue: 'missing anchor' });
      for (const a of row.previewAnchors ?? []) {
        const chunk = source.slice(a.charStart, a.charEnd);
        if (
          !a.matchText.includes(term) ||
          !chunk.includes(a.matchText) ||
          !chunk.startsWith(a.headingPath + '\n') ||
          !chunk.endsWith('\n\n') ||
          chunk.includes('\n## ')
        )
          issues.push({ name, file, issue: 'wrong ' + a.kind + ' anchor' });
      }
    }
  }
  return issues;
}

if (process.argv[2] === '--reader') {
  assert.ok(path.basename(process.cwd()).startsWith('ohs-long-'));
  isolate(process.cwd());
  console.log(JSON.stringify(await read(JSON.parse(readFileSync(0, 'utf8')))));
} else {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      vectors: { type: 'string', default: '100128' },
      docs: { type: 'string', default: '256' },
      runs: { type: 'string', default: '3' },
      seed: { type: 'string', default: '2873' },
    },
  });
  const options = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Number(v)]));
  const { vectors, docs, runs, seed } = options;
  assert.ok(Object.values(options).every(Number.isSafeInteger));
  assert.ok(
    docs >= 32 && docs % 4 === 0 && vectors >= docs * 4 && runs > 0 && seed >= 0 && seed < 2 ** 32,
    'Use a multiple of 4 for --docs (>=32), --vectors >= 4 × docs, --runs > 0 and a uint32 --seed',
  );
  const roots = (positionals.length ? positionals : ['.']).map((p) => path.resolve(p));
  const dir = mkdtempSync(path.join(tmpdir(), 'ohs-long-'));
  try {
    isolate(dir);
    const fixture = await build(roots[0], options);
    const readers = roots.map((root) => {
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--reader'], {
        cwd: dir,
        input: JSON.stringify({ root, runs, oracle: fixture.oracle }),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'inherit'],
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, 'reader failed for ' + root);
      return JSON.parse(child.stdout);
    });
    const comparison = roots.some((root) => root !== roots[0]);
    for (const reader of readers) reader.previewIssues = inspect(dir, reader);
    console.log(JSON.stringify({ dimensions, seed, runs, build: fixture, readers }));
    for (const reader of readers) {
      for (const [name, r] of Object.entries(reader.results)) {
        const first = readers[0].results[name];
        if (r.rows) {
          const ranks = (rows) => rows.map(({ path, score, scores }) => ({ path, score, scores }));
          assert.deepEqual(ranks(r.rows), ranks(first.rows));
        } else assert.equal(r.hash, first.hash, 'different vector responses in ' + name);
      }
      if (reader.root !== roots[0] || !comparison)
        assert.deepEqual(reader.previewIssues, [], reader.root);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
