import { z } from 'zod';

const field = z.string().min(1);
const documentSchema = z.object({ source: field, lang: field, id: field, path: field });
const topTen = z.array(documentSchema).max(10);
const querySchema = z.object({
  id: field,
  lang: field,
  text: field,
  judgments: z.array(z.object({ id: field, grade: z.number().nonnegative() })),
});

export type DocumentRef = z.infer<typeof documentSchema>;
export type BenchQuery = z.infer<typeof querySchema>;

interface Metrics {
  ndcg10: number;
  ndcg5: number;
  mrr10: number;
  hit1: number;
  hit3: number;
  hit5: number;
  recall10: number;
  empty: number;
  // Counts per query, fractions of returned documents in the summary.
  unjudged: number;
  otherLanguage: number;
}

export interface BenchRow extends BenchQuery {
  hits: DocumentRef[];
  metrics: Metrics;
}

export interface BenchRun {
  config: Record<string, string | number | boolean>;
  rows: BenchRow[];
  summary: ReturnType<typeof summarize>;
}

function dcg(grades: number[], k: number): number {
  return grades.slice(0, k).reduce((sum, grade, i) => sum + grade / Math.log2(i + 2), 0);
}

export function scoreQuery(query: BenchQuery, hits: DocumentRef[]): BenchRow {
  const q = querySchema.parse(query);
  const documents = topTen.parse(hits);
  const grades = new Map(q.judgments.map(({ id, grade }) => [id, grade]));
  if (grades.size !== q.judgments.length) throw new Error(`Duplicate judgment for ${q.id}`);
  const ideal = [...grades.values()].filter((grade) => grade > 0).sort((a, b) => b - a);
  if (!ideal.length) throw new Error(`Missing positive judgment for ${q.id}`);

  const ids = documents.map(({ source, lang, id }) => JSON.stringify([source, lang, id]));
  const paths = new Set(documents.map((d) => d.path));
  if (new Set(ids).size !== ids.length || paths.size !== ids.length) {
    throw new Error(`Duplicate search result for ${q.id}`);
  }

  // MIRACL labels are language-local. XQuAD labels refer to the target vault,
  // even when the question is in the other language.
  const labels = documents.map((d) =>
    d.source === 'xquad' || d.lang === q.lang ? grades.get(d.id) : undefined,
  );
  const actual = labels.map((grade) => grade ?? 0);
  const rank = actual.findIndex((grade) => grade > 0) + 1;
  return {
    ...q,
    hits: documents,
    metrics: {
      ndcg10: dcg(actual, 10) / dcg(ideal, 10),
      ndcg5: dcg(actual, 5) / dcg(ideal, 5),
      mrr10: rank ? 1 / rank : 0,
      hit1: Number(rank === 1),
      hit3: Number(rank > 0 && rank <= 3),
      hit5: Number(rank > 0 && rank <= 5),
      recall10: actual.filter((grade) => grade > 0).length / ideal.length,
      empty: Number(documents.length === 0),
      unjudged: labels.filter((grade) => grade === undefined).length,
      otherLanguage: documents.filter((d) => d.lang !== q.lang).length,
    },
  };
}

function average(scores: Metrics[]): Metrics {
  const result = { ...scores[0]! };
  for (const key of Object.keys(result) as (keyof Metrics)[]) {
    result[key] = scores.reduce((sum, score) => sum + score[key], 0) / scores.length;
  }
  return result;
}

function aggregate(rows: BenchRow[]) {
  const returned = rows.reduce((n, row) => n + row.hits.length, 0);
  function fraction(key: 'unjudged' | 'otherLanguage') {
    return returned ? rows.reduce((n, row) => n + row.metrics[key], 0) / returned : 0;
  }
  return {
    ...average(rows.map((row) => row.metrics)),
    queries: rows.length,
    returned,
    unjudged: fraction('unjudged'),
    otherLanguage: fraction('otherLanguage'),
  };
}

type QueryKey = Pick<BenchQuery, 'id' | 'lang'>;

// Stable summation order avoids false mismatches after a row permutation.
export function compareQueries(a: QueryKey, b: QueryKey) {
  return (
    Buffer.compare(Buffer.from(a.lang), Buffer.from(b.lang)) ||
    Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))
  );
}

export function summarize(rows: BenchRow[], vault: string) {
  if (!rows.length) throw new Error('Empty benchmark run');
  const ordered = [...rows].sort(compareQueries);
  const languages = new Set(ordered.map((row) => row.lang));
  const byLanguage = Object.fromEntries(
    [...languages].map(
      (lang) => [lang, aggregate(ordered.filter((row) => row.lang === lang))] as const,
    ),
  );
  const groups = Object.values(byLanguage);
  const overall =
    vault === 'miracl'
      ? {
          ...average(groups),
          queries: rows.length,
          returned: groups.reduce((sum, group) => sum + group.returned, 0),
        }
      : aggregate(ordered);
  return { overall, byLanguage };
}
