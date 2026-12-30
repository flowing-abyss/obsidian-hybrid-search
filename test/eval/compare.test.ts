import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const entry = fileURLToPath(new URL('../../eval/compare.ts', import.meta.url));

interface QueryRow {
  id: string;
  query: string;
  category: string;
  scope?: string;
  relevant_paths?: string[];
  partial_paths?: string[];
  hit_3?: boolean;
  ndcg_5: number;
}

type Fixture = ReturnType<typeof fixture>;

function fixture() {
  const metrics = {
    ndcg_5: 0.5,
    ndcg_k: 0.5,
    mrr: 0.5,
    hit_1: 0.5,
    hit_3: 0.5,
    hit_5: 0.5,
    recall_k: 0.5,
  };
  return {
    meta: {
      date: '2026-01-01',
      ohs_version: 'test',
      model: 'test',
      vault: 'test',
      note_count: 2,
      golden_set: 'test',
      golden_set_size: 2,
      k: 10,
    },
    summary: metrics,
    by_category: {
      x: { ...metrics, ndcg_5: 0.3 },
      y: { ...metrics, ndcg_5: 0.5 },
      z: { ...metrics, ndcg_5: 0.4 },
    } as { x: typeof metrics; y: typeof metrics; z?: typeof metrics },
    per_query: [
      {
        id: 'a',
        query: 'A',
        category: 'x',
        relevant_paths: ['a.md', 'a2.md'],
        partial_paths: ['a3.md'],
        hit_3: true,
        ndcg_5: 0.8,
      },
      {
        id: 'b',
        query: 'B',
        category: 'y',
        relevant_paths: ['b.md'],
        partial_paths: [],
        hit_3: false,
        ndcg_5: 0.2,
      },
    ] as [QueryRow, QueryRow, ...QueryRow[]],
  };
}

function run(a: Fixture, b: Fixture, perQuery = true): string {
  const folder = mkdtempSync(join(tmpdir(), 'ohs-compare-'));
  try {
    const baseline = join(folder, 'baseline.json');
    const candidate = join(folder, 'candidate.json');
    writeFileSync(baseline, JSON.stringify(a));
    writeFileSync(candidate, JSON.stringify(b));
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', entry, baseline, candidate, ...(perQuery ? ['--per-query'] : [])],
      { encoding: 'utf8' },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('equal aggregate Hit@3 still reports paired gains and losses', () => {
  const a = fixture();
  const b = fixture();
  b.per_query[0].hit_3 = false;
  b.per_query[1].hit_3 = true;
  const output = run(a, b);
  expect(output).toMatch(/Comparable paired rows: 2\/2/);
  expect(output).toMatch(/Hit@3 gains \(1\): b/);
  expect(output).toMatch(/Hit@3 losses \(1\): a/);
  expect(output).toMatch(/Diagnostic only/);
});

test('diagnostics opt in', () => {
  expect(run(fixture(), fixture(), false)).not.toMatch(/Per-query diagnostics/);
});

test('only largest positive category is marked, negative never is', () => {
  const a = fixture();
  const b = fixture();
  b.by_category.x.ndcg_5 = 0.6;
  b.by_category.y.ndcg_5 = 0.1;
  b.by_category.z = { ...b.by_category.x, ndcg_5: 0.5 };
  const output = run(a, b, false);
  expect(output).toMatch(/x .*biggest gain/);
  expect(output).not.toMatch(/y .*biggest gain/);
  expect(output).not.toMatch(/z .*biggest gain/);
});

test('ties and missing category handled', () => {
  const a = fixture();
  const b = fixture();
  b.by_category.x.ndcg_5 = 0.5;
  b.by_category.y.ndcg_5 = 0.7;
  delete b.by_category.z;
  const output = run(a, b, false);
  expect(output).toMatch(/x .*biggest gain/);
  expect(output).toMatch(/y .*biggest gain/);
  expect(output).toMatch(/z .*unavailable/);
});

test('equal gains at the 0.01 threshold are both marked', () => {
  const a = fixture();
  const b = fixture();
  a.by_category.x.ndcg_5 = 0.553;
  b.by_category.x.ndcg_5 = 0.563;
  a.by_category.y.ndcg_5 = 0.5;
  b.by_category.y.ndcg_5 = 0.51;
  b.by_category.z = { ...b.by_category.x, ndcg_5: 0.409 };
  a.summary.ndcg_5 = 0.553;
  b.summary.ndcg_5 = 0.563;
  const output = run(a, b, false);
  expect(output).toMatch(/x .*\+0\.010 {2}✓ biggest gain/);
  expect(output).toMatch(/y .*\+0\.010 {2}✓ biggest gain/);
  expect(output).toMatch(/z .*\+0\.009\n/);
  expect(output).toMatch(/nDCG@5 .*\+0\.010 ✓/);
});

test('a gain below the threshold is not marked', () => {
  const b = fixture();
  b.by_category.x.ndcg_5 = 0.309;
  expect(run(fixture(), b, false)).not.toMatch(/✓/);
});

test('input row order does not matter', () => {
  const a = fixture();
  const b = fixture();
  const before = run(a, b);
  b.per_query.reverse();
  const after = run(a, b);
  expect(after).toBe(before);
});

test('duplicate IDs decline diagnostics', () => {
  const b = fixture();
  b.per_query.push(b.per_query[0]);
  expect(run(fixture(), b)).toMatch(/Unavailable: missing or duplicate query ID/);
});

test('missing and changed rows warn rather than overstate coverage', () => {
  const b = fixture();
  b.per_query[0].query = 'Different';
  b.per_query.pop();
  const output = run(fixture(), b);
  expect(output).toMatch(/Comparable paired rows: 0\/2/);
  expect(output).toMatch(/Missing from one run \(1\): b/);
  expect(output).toMatch(/Incompatible query, scope, labels, or metrics \(1\): a/);
  expect(output).toMatch(/incomplete or incompatible coverage/);
});

test('missing stored hit metrics warns', () => {
  const b = fixture();
  delete b.per_query[0].hit_3;
  expect(run(fixture(), b)).toMatch(/Incompatible query, scope, labels, or metrics \(1\): a/);
});

test('incompatible cutoffs decline diagnostics', () => {
  const b = fixture();
  b.meta.k = 5;
  expect(run(fixture(), b)).toMatch(/Unavailable: incompatible evaluation cutoffs/);
});

test('unchanged hit status still exposes a changed score and golden-set warning', () => {
  const b = fixture();
  b.meta.golden_set = 'different-path';
  b.per_query[0].ndcg_5 = 0.4;
  const output = run(fixture(), b);
  expect(output).toMatch(/golden-set paths differ/);
  expect(output).toMatch(/Unchanged Hit@3, changed nDCG@5 \(1\): a: 0.800 → 0.400/);
});

test.each([
  ['relevant_paths', { relevant_paths: ['a.md'] }],
  ['partial_paths', { partial_paths: ['a3.md', 'a4.md'] }],
  ['scope', { scope: 'folder' }],
])('different %s make a pair incompatible', (_field, change) => {
  const b = fixture();
  Object.assign(b.per_query[0], change, { ndcg_5: 1 });
  const output = run(fixture(), b);
  expect(output).toMatch(/Comparable paired rows: 1\/2/);
  expect(output).toMatch(/Incompatible query, scope, labels, or metrics \(1\): a/);
  expect(output).toMatch(/Unchanged Hit@3, changed nDCG@5 \(0\): none/);
});

test('label order and duplicates do not matter', () => {
  const b = fixture();
  b.per_query[0].relevant_paths = ['a2.md', 'a.md', 'a2.md'];
  const output = run(fixture(), b);
  expect(output).toMatch(/Comparable paired rows: 2\/2/);
  expect(output).not.toMatch(/Warning/);
});

test('older rows without labels warn and still compare stored metrics', () => {
  const a = fixture();
  const b = fixture();
  delete a.per_query[0].relevant_paths;
  delete a.per_query[0].partial_paths;
  b.per_query[0].scope = 'folder';
  b.per_query[0].ndcg_5 = 0.4;
  const output = run(a, b);
  expect(output).toMatch(/Comparable paired rows: 2\/2/);
  expect(output).toMatch(/Warning: 1 paired rows lack relevance labels/);
  expect(output).toMatch(/changed nDCG@5 \(1\): a: 0.800 → 0.400/);
});

test('a label known to differ is incompatible even when another label is missing', () => {
  const a = fixture();
  const b = fixture();
  delete a.per_query[0].partial_paths;
  b.per_query[0].relevant_paths = ['other.md'];
  expect(run(a, b)).toMatch(/Incompatible query, scope, labels, or metrics \(1\): a/);
});
