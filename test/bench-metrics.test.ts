import { describe, expect, it } from 'vitest';
import { compareRuns } from '../eval/bench/compare.js';
import {
  type BenchQuery,
  type BenchRow,
  type BenchRun,
  type DocumentRef,
  scoreQuery,
  summarize,
} from '../eval/bench/metrics.js';
import { hitAtK, mrr, ndcg, recallAtK } from '../eval/metrics.js';

function query(id = '001', lang = 'ru'): BenchQuery {
  return {
    id,
    lang,
    text: lang === 'ru' ? 'Где озеро?' : 'Where is the lake?',
    judgments: [
      { id: 'a', grade: 1 },
      { id: 'b', grade: 0 },
    ],
  };
}

function doc(id: string, lang = 'ru', source = 'miracl'): DocumentRef {
  return { source, id, lang, path: `${source}-${lang}-${id}.md` };
}

const head = 'a'.repeat(40);
const revision = head + '+' + 'b'.repeat(64);
const edited = head + '+' + 'c'.repeat(64);
function run(rows: BenchRow[], mode: string, vault = 'miracl'): BenchRun {
  return {
    rows,
    config: {
      vault,
      mode,
      revision,
      harness: 'd'.repeat(64),
      indexKey: 'e'.repeat(64),
      manifest: 'fixture-v1',
      split: 'quick',
      queries: rows.length,
      limit: 10,
      queryLang: vault === 'miracl' ? 'mixed' : rows[0]!.lang,
      model: 'fixed',
      snippets: false,
    },
    summary: summarize(rows, vault),
  };
}

describe('graded retrieval metrics', () => {
  it('uses linear gains, the full ideal ranking and the correct cutoffs', () => {
    const q = query();
    q.judgments.push({ id: 'c', grade: 3 }, { id: 'd', grade: 2 });
    const row = scoreQuery(
      q,
      ['b', 'x', 'a', 'y', 'z', 'c'].map((id) => doc(id)),
    );
    const ideal = 3 + 2 / Math.log2(3) + 1 / 2;
    expect(row.metrics.ndcg5).toBeCloseTo(0.5 / ideal, 14);
    expect(row.metrics.ndcg10).toBeCloseTo((0.5 + 3 / Math.log2(7)) / ideal, 14);
    expect(row.metrics).toMatchObject({
      mrr10: 1 / 3,
      hit1: 0,
      hit3: 1,
      hit5: 1,
      recall10: 2 / 3,
      unjudged: 3,
      empty: 0,
    });
  });

  it('normalizes each cutoff independently and includes positives beyond ten in recall', () => {
    const judgments = Array.from({ length: 12 }, (_, i) => ({ id: String(i), grade: 1 }));
    const hits = judgments.slice(0, 10).map(({ id }) => doc(id));
    const { metrics } = scoreQuery({ ...query(), judgments }, hits);
    expect(metrics).toMatchObject({ ndcg5: 1, ndcg10: 1, recall10: 10 / 12 });
  });

  it('matches the independent path-based evaluator on all rankings of a small fixture', () => {
    const q = query();
    q.judgments.push({ id: 'p', grade: 0.5 });
    const positives = ['a', 'p'];
    function check(ranking: string[], rest: string[]) {
      const row = scoreQuery(
        q,
        ranking.map((id) => doc(id)),
      );
      expect(row.metrics).toMatchObject({
        ndcg5: ndcg(ranking, ['a'], ['p'], 5),
        ndcg10: ndcg(ranking, ['a'], ['p'], 10),
        mrr10: mrr(ranking, positives),
        hit1: Number(hitAtK(ranking, positives, 1)),
        hit3: Number(hitAtK(ranking, positives, 3)),
        hit5: Number(hitAtK(ranking, positives, 5)),
        recall10: recallAtK(ranking, positives, 10),
      });
      for (const id of rest)
        check(
          [...ranking, id],
          rest.filter((item) => item !== id),
        );
    }
    check([], ['a', 'p', 'b', 'unknown']);
  });

  it('counts explicit zeros as judged, preserves empty queries and weights MIRACL languages equally', () => {
    const rows = [
      scoreQuery(query('1'), [doc('a', 'en'), doc('b'), doc('a')]),
      scoreQuery(query('2'), []),
      scoreQuery(query('3'), [doc('a')]),
      scoreQuery(query('1', 'en'), [doc('b', 'en')]),
    ];
    expect(rows[0]!.metrics.mrr10).toBeCloseTo(1 / 3, 14);
    const summary = summarize(rows, 'miracl');
    expect(summary.byLanguage.ru).toMatchObject({
      queries: 3,
      returned: 4,
      hit3: 2 / 3,
      empty: 1 / 3,
      unjudged: 1 / 4,
      otherLanguage: 1 / 4,
    });
    expect(summary.overall).toMatchObject({
      queries: 4,
      returned: 5,
      hit3: 1 / 3,
      empty: 1 / 6,
      unjudged: 1 / 8,
      otherLanguage: 1 / 8,
    });
    expect(summarize([rows[1]!], 'miracl').overall).toMatchObject({
      ndcg10: 0,
      recall10: 0,
      empty: 1,
      unjudged: 0,
      otherLanguage: 0,
    });
  });

  it('rejects invalid judgments, repeated documents and overlong responses', () => {
    const q = query();
    expect(() => scoreQuery({ ...q, judgments: [] }, [])).toThrow();
    for (const grade of [0, -1, NaN]) {
      expect(() =>
        scoreQuery({ ...q, judgments: [...q.judgments, { id: 'a', grade }] }, []),
      ).toThrow();
    }
    expect(() => scoreQuery(q, [doc('a'), { ...doc('a'), path: 'dup' }])).toThrow();
    expect(() =>
      scoreQuery(
        q,
        Array.from({ length: 11 }, (_, i) => doc(String(i))),
      ),
    ).toThrow();
  });
});

describe('paired run comparison', () => {
  it('matches (language, ID), preserves top-ten-only changes and resamples within languages', () => {
    const before = run(
      [
        scoreQuery(query('1'), []),
        scoreQuery(query('2'), []),
        scoreQuery(query('1', 'en'), [doc('a', 'en')]),
      ],
      'semantic',
    );
    const after = run(
      [
        scoreQuery(query('1', 'en'), []),
        scoreQuery(query('2'), [doc('a')]),
        scoreQuery(query('1'), [doc('a')]),
      ],
      'hybrid',
    );
    const diff = compareRuns(before, after, 'mode');
    expect(diff).toMatchObject({
      improved: 2,
      regressed: 1,
      unchanged: 0,
      changedTop10: 3,
      before: 0.5,
      after: 0.5,
      delta: 0,
      ci95: [0, 0],
      byLanguage: { en: { delta: -1 }, ru: { delta: 1 } },
    });
    const reordered = compareRuns(
      run([scoreQuery(query(), [doc('a'), doc('b'), doc('c')])], 'semantic'),
      run([scoreQuery(query(), [doc('a'), doc('c'), doc('b')])], 'hybrid'),
      'mode',
    );
    expect(reordered).toMatchObject({ unchanged: 1, changedTop10: 1 });
    expect(reordered.rows[0]).toMatchObject({ id: '001', top10Changed: true });
  });

  it('reproduces the percentile interval regardless of input order', () => {
    const rows = [scoreQuery(query('1'), []), scoreQuery(query('2'), [doc('a')])];
    const other = [scoreQuery(query('1'), [doc('a')]), scoreQuery(query('2'), [])];
    const first = compareRuns(run(rows, 'a'), run(other, 'b'), 'mode');
    expect(first.ci95).toEqual([-1, 1]);
    expect(compareRuns(run(rows.reverse(), 'a'), run(other.reverse(), 'b'), 'mode')).toEqual(first);
  });

  it('accepts a revision comparison with reordered rows and labels', () => {
    const rows = ['1', '2', '3', '4'].map((id) =>
      scoreQuery(query(id), id === '1' ? [doc('a')] : [doc('b'), doc('c'), doc('a')]),
    );
    const before = run(rows, 'hybrid');
    const after = structuredClone(before);
    after.config.revision = edited;
    after.rows.reverse();
    after.rows[0]!.judgments.reverse();
    expect(compareRuns(before, after, 'revision')).toMatchObject({ delta: 0, ci95: [0, 0] });
  });

  it('rejects mismatched sources, target languages and paths', () => {
    const before = run([scoreQuery(query(), [doc('a', 'ru', 'mldr')])], 'semantic', 'mldr');
    for (const hit of [
      doc('a', 'ru', 'miracl'),
      doc('a', 'en', 'mldr'),
      { ...doc('a', 'ru', 'mldr'), path: 'renamed.md' },
      { ...doc('b', 'ru', 'mldr'), path: 'mldr-ru-a.md' },
    ]) {
      const after = run([scoreQuery(query(), [hit])], 'hybrid', 'mldr');
      expect(() => compareRuns(before, after, 'mode')).toThrow();
    }
  });

  it('pairs translated XQuAD questions only for the same target documents', () => {
    const before = run([scoreQuery(query(), [doc('a', 'en', 'xquad')])], 'hybrid', 'xquad-en');
    const after = run([scoreQuery(query('001', 'en'), [])], 'hybrid', 'xquad-en');
    expect(compareRuns(before, after, 'queryLang')).toMatchObject({ delta: -1, regressed: 1 });
    after.config.vault = 'xquad-ru';
    expect(() => compareRuns(before, after, 'queryLang')).toThrow();
    expect(() =>
      compareRuns(after, { ...after, config: { ...after.config, vault: 'xquad-en' } }, 'vault'),
    ).toThrow();
  });

  it('refuses changed manifests, missing parameters and more than one varying factor', () => {
    const rows = [scoreQuery(query(), [])];
    const before = run(rows, 'semantic');
    const after = run(rows, 'hybrid');
    expect(() => compareRuns(before, after, 'revision')).toThrow();
    expect(() => compareRuns(before, before, 'mode')).toThrow();
    for (const key of Object.keys(before.config)) {
      const changed = run(rows, 'hybrid');
      delete changed.config[key];
      expect(() => compareRuns(before, changed, 'mode')).toThrow();
    }
    after.config.model = 'other';
    expect(() => compareRuns(before, after, 'mode')).toThrow();
    after.config = { ...before.config, manifest: 'fixture-v2' };
    expect(() => compareRuns(before, after, 'manifest')).toThrow();
  });

  it('rejects Git-only identities even if both files predate source fingerprints', () => {
    const rows = [scoreQuery(query(), [])];
    const a = run(rows, 'hybrid');
    const b = run(rows, 'semantic');
    a.config.revision = b.config.revision = head;
    expect(() => compareRuns(a, b, 'mode')).toThrow();
    b.config.revision = edited;
    expect(() => compareRuns(a, b, 'mode')).toThrow();
  });

  it('allows local revisions only with a fixed index, evaluator and mode', () => {
    const rows = [scoreQuery(query(), [])];
    const a = run(rows, 'hybrid');
    const b = run(rows, 'semantic');
    b.config.revision = edited;
    expect(() => compareRuns(a, b, 'mode')).toThrow(/revision/);
    b.config.mode = 'hybrid';
    expect(compareRuns(a, b, 'revision').delta).toBe(0);
    for (const key of ['indexKey', 'harness']) {
      const change = structuredClone(b);
      change.config[key] = 'f'.repeat(64);
      expect(() => compareRuns(a, change, 'revision')).toThrow(key);
      delete change.config[key];
      delete a.config[key];
      expect(() => compareRuns(a, change, 'revision')).toThrow();
      a.config[key] = b.config[key]!;
    }
  });

  it('requires a fixed GTE device and weights across revisions', () => {
    const rows = [scoreQuery(query(), [])];
    const a = run(rows, 'rerank');
    Object.assign(a.config, { device: 'cpu', gteHash: 'first' });
    const b = structuredClone(a);
    b.config.revision = edited;
    expect(compareRuns(a, b, 'revision').delta).toBe(0);
    b.config.device = 'webgpu';
    expect(() => compareRuns(a, b, 'revision')).toThrow();
    expect(compareRuns(run(rows, 'hybrid'), a, 'mode').delta).toBe(0);
    const bad = run(rows, 'rerank');
    expect(() => compareRuns(run(rows, 'hybrid'), bad, 'mode')).toThrow();
    expect(() =>
      compareRuns(a, { ...a, config: { ...a.config, model: 'other' } }, 'model'),
    ).toThrow();
  });

  it('refuses missing, duplicate, stale and incompatible rows', () => {
    const row = scoreQuery(query(), []);
    const before = run([row], 'semantic');
    const after = run([row], 'hybrid');
    for (const bad of [
      scoreQuery(query('1'), []),
      scoreQuery({ ...query(), text: 'edited' }, []),
      scoreQuery({ ...query(), judgments: [{ id: 'a', grade: 1 }] }, []),
      { ...row, metrics: { ...row.metrics, ndcg10: 1 } },
      { ...row, hits: [doc('b')] },
    ]) {
      expect(() => compareRuns(before, { ...after, rows: [bad] }, 'mode')).toThrow();
    }
    expect(() => compareRuns(before, { ...after, rows: [] }, 'mode')).toThrow();
    expect(() => compareRuns(run([row, row], 'a'), run([row, row], 'b'), 'mode')).toThrow();
    after.summary.overall.ndcg10 = 1;
    expect(() => compareRuns(before, after, 'mode')).toThrow();
  });
});
