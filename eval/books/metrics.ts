import assert from 'node:assert/strict';
import { mrr, ndcg } from '../metrics.js';
import type { Question } from './corpus.js';

interface Hit {
  path: string;
  snippet: string;
  page?: number;
  pages?: number[];
}
function fold(s: string) {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

// Store only public paths, page numbers and indicators. No snippets or book text.
export function score(query: Question, hits: Hit[]) {
  const paths = hits.map((hit) => hit.path.normalize('NFC'));
  assert(
    hits.length <= 10 && new Set(paths).size === hits.length,
    'Invalid result set for ' + query.id,
  );
  const gold = [query.path];
  const i = paths.indexOf(query.path);
  const item = hits[i];
  const targets = Object.keys(query.markers).map(Number);
  const primary = item?.page;
  const exposed = new Set([primary, ...(item?.pages ?? [])]);
  const covered = targets.filter((n) => exposed.has(n)).length;
  const words = primary && query.markers[primary];
  const snippet = fold(item?.snippet ?? '');
  const exact = Boolean(words);
  const evidence =
    words && words !== '-' && words.split(' ').every((w) => snippet.includes(fold(w)));
  return {
    query,
    diagnosis:
      i !== 0
        ? 'file'
        : !targets.length || exact
          ? 'correct'
          : primary === undefined
            ? 'missing-page'
            : (query.weak?.[primary] ?? 'page'),
    top: hits.map(({ page, pages }, index) => ({ path: paths[index]!, page, pages })),
    ndcg10: ndcg(paths, gold, [], 10),
    mrr10: mrr(paths, gold),
    hit1: Number(i === 0),
    recall10: Number(i >= 0),
    empty: Number(!hits.length),
    unjudged: hits.length - Number(i >= 0),
    page1: Number(i === 0 && exact),
    page10: Number(exact),
    neighbor1: Number(
      i === 0 &&
        !exact &&
        primary !== undefined &&
        targets.some((n) => Math.abs(primary - n) === 1),
    ),
    snippet1: Number(i === 0 && Boolean(evidence)),
    expanded10: Number(covered > 0),
    coverage: targets.length ? covered / targets.length : 0,
    complete10: Number(targets.length > 0 && covered === targets.length),
  };
}
type Row = ReturnType<typeof score>;

export function summary(rows: Row[]) {
  const n = rows.length;
  assert(n);
  const sum = (key: Exclude<keyof Row, 'query' | 'top' | 'diagnosis'>) =>
    rows.reduce((v, row) => v + row[key], 0);
  const hit1 = sum('hit1'),
    page1 = sum('page1');
  return {
    n,
    groups: new Set(rows.map((r) => r.query.group)).size,
    ndcg10: sum('ndcg10') / n,
    mrr10: sum('mrr10') / n,
    hit1,
    recall10: sum('recall10'),
    empty: sum('empty'),
    returned: rows.reduce((v, r) => v + r.top.length, 0),
    unjudged: sum('unjudged'),
    diagnosis: Object.fromEntries(
      [...new Set(rows.map((r) => r.diagnosis))].map((reason) => [
        reason,
        rows.filter((r) => r.diagnosis === reason).length,
      ]),
    ),
    ...(rows[0]!.query.path.endsWith('.pdf')
      ? {
          page1,
          page10: sum('page10'),
          neighbor1: sum('neighbor1'),
          pageGivenFile1: hit1 ? page1 / hit1 : null,
          snippet1: sum('snippet1'),
          expanded10: sum('expanded10'),
          coverage: sum('coverage') / n,
          complete10: sum('complete10'),
        }
      : {}),
  };
}

// Sample facts or source notes with replacement, keeping question variants
// together. Each bootstrap draw recomputes the query-weighted change.
function change(rows: Row[], paired: Map<string, Row>, key: 'ndcg10' | 'hit1' | 'page1') {
  const groups = new Map<string, number[]>(),
    gains: string[] = [],
    losses: string[] = [];
  let total = 0;
  for (const row of rows) {
    const { id, group } = row.query;
    const after = paired.get(id);
    assert.deepEqual(after?.query, row.query, 'Different or missing question ' + id);
    const delta = after[key] - row[key];
    total += delta;
    if (delta > 0) gains.push(id);
    if (delta < 0) losses.push(id);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(delta);
  }
  let state = 20;
  const clusters = [...groups.values()];
  const draws = Array.from({ length: 10_000 }, () => {
    let sum = 0,
      count = 0;
    for (let i = 0; i < clusters.length; i++) {
      state = (state * 48271) % 2147483647;
      const sample = clusters[Math.floor((state / 2147483647) * clusters.length)]!;
      for (const value of sample) sum += value;
      count += sample.length;
    }
    return sum / count;
  }).sort((a, b) => a - b);
  return { delta: total / rows.length, ci95: [draws[249], draws[9749]], gains, losses };
}

export function compare(before: Row[], after: Row[]) {
  const paired = new Map(after.map((row) => [row.query.id, row]));
  assert(before.length && paired.size === after.length && before.length === after.length);
  assert(new Set(before.map((row) => row.query.id)).size === before.length);
  const ordered = [...before].sort((a, b) =>
    Buffer.compare(Buffer.from(a.query.id), Buffer.from(b.query.id)),
  );
  return {
    n: before.length,
    seed: 20,
    draws: 10_000,
    hit1: change(ordered, paired, 'hit1'),
    ndcg10: change(ordered, paired, 'ndcg10'),
    ...(before[0]!.query.path.endsWith('.pdf') ? { page1: change(ordered, paired, 'page1') } : {}),
  };
}

export function slices(rows: Row[]) {
  const groups: Record<string, Row[]> = {};
  for (const row of rows) {
    const { path, kind, direction, translation } = row.query;
    const keys = path.endsWith('.md')
      ? ['personal', 'personal/' + kind, 'personal/' + direction]
      : kind === 'visual'
        ? ['visual']
        : [
            'books',
            'books/' + direction,
            'books/' + path.replace(/-[ab]\.pdf$/, '.pdf'),
            'books/' + kind,
            translation ? 'books/translated' : 'books/original',
          ];
    for (const key of keys) {
      groups[key] ??= [];
      groups[key].push(row);
    }
  }
  return groups;
}
