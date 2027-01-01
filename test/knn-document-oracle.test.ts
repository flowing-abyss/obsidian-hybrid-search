import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { afterAll, beforeEach, it, vi } from 'vitest';

const vault = mkdtempSync(path.join(tmpdir(), 'ohs-knn-documents-'));
process.env.OBSIDIAN_VAULT_PATH = vault;
vi.mock('../src/inference/embedder.js', () => ({ activeModelName: () => 'fixture' }));

const db = await import('./helpers/owned-storage.js');
const { buildFilterPredicate } = await import('../src/contracts/filter-predicate.js');
const { createVectorReader } = await import('../src/storage/search-queries.js');
const { search } = await import('../src/search/searcher.js');

beforeEach(() => {
  db.wipeDatabaseFiles();
  db.openDb();
  db.initVecTable(4);
});
afterAll(() => {
  db.closeDb();
  rmSync(vault, { recursive: true, force: true });
});

const vector = (x: number) => new Float32Array([x, 0, 0, 2]);

function add(name: string, vectors: Float32Array[], tag = 'keep', status = 'open') {
  const path = name + '.md';
  let content = '';
  const chunks = vectors.map((embedding, i) => {
    const charStart = content.length;
    const text = `Fragment ${i} in ${name}`;
    content += text + '\n';
    return {
      text,
      embedding,
      charStart,
      charEnd: charStart + text.length,
      headingPath: `Part ${i}`,
    };
  });
  db.upsertSearchNote({
    path,
    title: name,
    tags: [tag],
    frontmatter: { status },
    content,
    chunks,
    mtime: 1,
    hash: '',
  });
  return { path, chunks, note_id: db.getNoteByPath(path)!.id };
}

type Note = ReturnType<typeof add>;

// Exhaust every source/target pair using the original fixture vectors. The dense
// cases use small multiples of 1/256, so every squared sum fits in 24 bits.
// The one-axis cases also round back to their exact Float32 distance.
function nearest(source: Note, eligible: Note[]) {
  return eligible
    .map(({ path, chunks, note_id }) => {
      let distance = Infinity,
        sourceIndex = -1,
        chunk_index = -1;
      for (const [i, query] of source.chunks.entries()) {
        for (const [j, target] of chunks.entries()) {
          const squared = query.embedding.reduce(
            (sum, x, k) => sum + (x - target.embedding[k]!) ** 2,
            0,
          );
          const d = Math.fround(Math.sqrt(squared));
          if (d < distance) {
            distance = d;
            sourceIndex = i;
            chunk_index = j;
          }
        }
      }
      return { path, note_id, chunk_index, sourceIndex, distance, chunk: chunks[chunk_index]! };
    })
    .sort(
      (a, b) =>
        a.distance - b.distance ||
        a.sourceIndex - b.sourceIndex ||
        a.chunk_index - b.chunk_index ||
        a.note_id - b.note_id,
    );
}

async function check(
  source: Note,
  eligible: Note[],
  limit: number,
  filters: Parameters<typeof buildFilterPredicate>[0] = {},
) {
  const expected = nearest(source, eligible).slice(0, limit || eligible.length);
  if (limit) {
    const rows = createVectorReader(
      source.chunks.map((c) => c.embedding),
      'fixture',
      limit,
      buildFilterPredicate(filters),
      source.path,
    )();
    const id = db
      .getDb()
      .prepare('SELECT id FROM chunks WHERE note_id = ? AND chunk_index = ?')
      .pluck();
    assert.deepEqual(
      rows.map((r) => [r.note_id, r.chunk_id, r.chunk_index, r.path, r.distance]),
      expected.map((r) => [
        r.note_id,
        id.get(r.note_id, r.chunk_index),
        r.chunk_index,
        r.path,
        r.distance,
      ]),
    );
  }
  const results = await search('', {
    notePath: source.path,
    anchors: true,
    snippetLength: 0,
    limit,
    ...filters,
  });
  assert.deepEqual(
    results.map((r) => r.path),
    expected.map((r) => r.path),
  );
  for (const [i, result] of results.entries()) {
    const { distance, chunk } = expected[i]!;
    const score = Math.max(0, 1 - distance ** 2 / 2);
    assert.equal(result.score, score);
    assert.equal(result.scores.semantic, score);
    assert.equal(result.primaryAnchorIndex, 0);
    assert.deepEqual(result.previewAnchors, [
      {
        kind: 'semantic',
        matchText: chunk.text,
        headingPath: chunk.headingPath,
        charStart: chunk.charStart,
        charEnd: chunk.charEnd,
      },
    ]);
  }
}

it.each([
  [7, 0],
  [13, 1],
  [41, 2],
  [97, 4],
])('matches exhaustive L2 with seed %i and %i dominant books', async (seed, books) => {
  let state = seed;
  const random = () => {
    state = (state * 48271) % 2147483647;
    return (state % 256) / 256;
  };
  const source = add('in/source', [vector(0)]);
  const linked = add('in/linked', [vector(0)]);
  db.upsertLinks(source.path, [linked.path]);
  add('outside/wrong', [vector(0)]);
  add('in/wrong-tag', [vector(0)], 'other');
  add('in/wrong-status', [vector(0)], 'keep', 'closed');
  const eligible = Array.from({ length: 21 }, (_, i) =>
    add(
      `in/doc${i}`,
      i < books
        ? Array.from({ length: 112 }, () => vector(random() / 4))
        : Array.from(
            { length: 4 },
            () => new Float32Array([0.5 + random(), random(), random(), 2 + random()]),
          ),
    ),
  );
  const filters = { scope: 'in', tag: 'keep', frontmatter: 'status:open' };
  await check(source, eligible, 10, filters);
  if (books === 2) {
    await check(source, eligible, 5000, filters);
    await check(source, eligible, 0, filters);
    await check(source, [], 10, { tag: 'missing' });
  }
});

it('keeps the same tie order when a later source improves an earlier candidate across batches', async () => {
  const source = add('source', [
    ...Array.from({ length: 63 }, () => vector(0)),
    vector(2),
    vector(1),
  ]);
  // b has the same minimum from source 64 and 65. The first minimum
  // wins even though the later source matches an earlier target chunk.
  const docs = [
    add('x', [vector(0.25)]),
    add('a', [vector(1.125)]),
    add('b', [vector(1.125), vector(1.875)]),
  ];
  for (const limit of [1, 2, 0]) await check(source, docs, limit);
});

it('resolves boundary ties before discarding a book and separates adjacent Float32 distances', async () => {
  const source = add('source', [vector(0)]);
  const docs = [
    add('farther', [vector(0.5 + 2 ** -24)]),
    add('nearer', [vector(0.5)]),
    add('book', [vector(1), ...Array.from({ length: 96 }, () => vector(0.25))]),
    add('same', [vector(0.25)]),
    add('zero-score', [vector(2)]),
  ];
  await check(source, docs, 3);
  await check(source, docs, 5);
});

function countDistances(run: () => void) {
  // Count scalar calls without parsing SQL or replacing the native distance.
  const native = new Database(':memory:');
  try {
    sqliteVec.load(native);
    const l2 = native.prepare('SELECT vec_distance_l2(?, ?)').pluck();
    let calls = 0;
    db.getDb().function('vec_distance_l2', { deterministic: true }, (a, b) => {
      calls++;
      return l2.get(a, b);
    });
    const control = db
      .getDb()
      .prepare('SELECT vec_distance_l2(?, ?)')
      .pluck()
      .get(vector(0), vector(1));
    assert.equal(control, 1);
    assert.equal(calls, 1);
    calls = 0;
    run();
    return calls;
  } finally {
    native.close();
  }
}

it('avoids a second scalar pass over a whole book when its minimum is strictly inside the KNN window', () => {
  const book = add(
    'book',
    Array.from({ length: 4100 }, (_, i) => vector((4100 - i) / 16384)),
  );
  const tails = Array.from({ length: 15 }, (_, i) => add('tail' + i, [vector(1 + i / 32)]));
  const calls = countDistances(() => {
    const rows = createVectorReader(vector(0), 'fixture', 10)();
    assert.deepEqual(
      rows.map((row) => row.path),
      [book, ...tails.slice(0, 9)].map((note) => note.path),
    );
    assert.equal(rows[0]!.chunk_index, 4099);
  });
  assert.ok(calls < book.chunks.length, `scalar L2 evaluated ${calls} chunks`);
});

it('finishes a small filtered remainder without scanning every vector block twice', () => {
  add(
    'book',
    Array.from({ length: 256 }, (_, i) => vector(i / 512)),
  );
  for (let i = 0; i < 5; i++) add('tail' + i, [vector(1 + i / 16)]);
  add(
    'out',
    Array.from({ length: 256 }, () => vector(0)),
    'other',
  );
  const proto = Object.getPrototypeOf(db.getDb().prepare('SELECT 1')) as {
    all: (...args: unknown[]) => unknown;
  };
  const all = proto.all;
  let scans = 0;
  const calls = vi.spyOn(proto, 'all').mockImplementation(function (
    this: { source: string },
    ...args: unknown[]
  ) {
    if (/embedding\s+MATCH\b/i.test(this.source)) scans++;
    return all.apply(this, args);
  });
  try {
    const distances = countDistances(() => {
      const rows = createVectorReader(
        vector(0),
        'fixture',
        3,
        buildFilterPredicate({ tag: 'keep', frontmatter: 'status:open' }),
      )();
      assert.deepEqual(
        rows.map((row) => row.path),
        ['book.md', 'tail0.md', 'tail1.md'],
      );
    });
    assert.equal(scans, 1);
    // At most a minimum and one final score per remaining note.
    assert.ok(distances <= 10, `scalar L2 evaluated ${distances} chunks`);
  } finally {
    calls.mockRestore();
  }
});
