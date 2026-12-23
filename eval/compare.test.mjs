import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const entry = fileURLToPath(new URL('./compare.ts', import.meta.url));

function fixture() {
  const metrics = { ndcg_5: 0.5, ndcg_k: 0.5, mrr: 0.5, hit_1: 0.5, hit_3: 0.5, hit_5: 0.5, recall_k: 0.5 };
  return {
    meta: { date: '2026-01-01', ohs_version: 'test', model: 'test', vault: 'test', note_count: 2, golden_set: 'test', golden_set_size: 2, k: 10 },
    summary: metrics,
    by_category: { x: { ...metrics, ndcg_5: 0.3 }, y: { ...metrics, ndcg_5: 0.5 }, z: { ...metrics, ndcg_5: 0.4 } },
    per_query: [
      { id: 'a', query: 'A', category: 'x', hit_3: true, ndcg_5: 0.8 },
      { id: 'b', query: 'B', category: 'y', hit_3: false, ndcg_5: 0.2 },
    ],
  };
}

function run(a, b, perQuery = true) {
  const folder = mkdtempSync(join(tmpdir(), 'ohs-compare-'));
  try {
    const baseline = join(folder, 'baseline.json');
    const candidate = join(folder, 'candidate.json');
    writeFileSync(baseline, JSON.stringify(a));
    writeFileSync(candidate, JSON.stringify(b));
    const result = spawnSync(process.execPath, ['--import', 'tsx', entry, baseline, candidate, ...(perQuery ? ['--per-query'] : [])], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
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
  assert.match(output, /Comparable paired rows: 2\/2/);
  assert.match(output, /Hit@3 gains \(1\): b/);
  assert.match(output, /Hit@3 losses \(1\): a/);
  assert.match(output, /Diagnostic only/);
});

test('diagnostics opt in', () => {
  assert.doesNotMatch(run(fixture(), fixture(), false), /Per-query diagnostics/);
});

test('only largest positive category is marked, negative never is', () => {
  const a = fixture();
  const b = fixture();
  b.by_category.x.ndcg_5 = 0.6;
  b.by_category.y.ndcg_5 = 0.1;
  b.by_category.z.ndcg_5 = 0.5;
  const output = run(a, b, false);
  assert.match(output, /x .*biggest gain/);
  assert.doesNotMatch(output, /y .*biggest gain/);
  assert.doesNotMatch(output, /z .*biggest gain/);
});

test('ties and missing category handled', () => {
  const a = fixture();
  const b = fixture();
  b.by_category.x.ndcg_5 = 0.5;
  b.by_category.y.ndcg_5 = 0.7;
  delete b.by_category.z;
  const output = run(a, b, false);
  assert.match(output, /x .*biggest gain/);
  assert.match(output, /y .*biggest gain/);
  assert.match(output, /z .*unavailable/);
});

test('input row order does not matter', () => {
  const a = fixture();
  const b = fixture();
  const before = run(a, b);
  b.per_query.reverse();
  const after = run(a, b);
  assert.equal(after, before);
});

test('duplicate IDs decline diagnostics', () => {
  const b = fixture();
  b.per_query.push(b.per_query[0]);
  assert.match(run(fixture(), b), /Unavailable: missing or duplicate query ID/);
});

test('missing and changed rows warn rather than overstate coverage', () => {
  const b = fixture();
  b.per_query[0].query = 'Different';
  b.per_query.pop();
  const output = run(fixture(), b);
  assert.match(output, /Comparable paired rows: 0\/2/);
  assert.match(output, /Missing from one run \(1\): b/);
  assert.match(output, /Incompatible identity or metrics \(1\): a/);
  assert.match(output, /incomplete or incompatible coverage/);
});

test('missing stored hit metrics warns', () => {
  const b = fixture();
  delete b.per_query[0].hit_3;
  assert.match(run(fixture(), b), /Incompatible identity or metrics \(1\): a/);
});

test('incompatible cutoffs decline diagnostics', () => {
  const b = fixture();
  b.meta.k = 5;
  assert.match(run(fixture(), b), /Unavailable: incompatible evaluation cutoffs/);
});

test('unchanged hit status still exposes a changed score and golden-set warning', () => {
  const b = fixture();
  b.meta.golden_set = 'different-path';
  b.per_query[0].ndcg_5 = 0.4;
  const output = run(fixture(), b);
  assert.match(output, /golden-set paths differ/);
  assert.match(output, /Unchanged Hit@3, changed nDCG@5 \(1\): a: 0.800 → 0.400/);
});
