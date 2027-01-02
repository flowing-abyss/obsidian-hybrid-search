import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type BenchRow, type BenchRun, compareQueries, scoreQuery, summarize } from './metrics.js';

const required = z.string().min(1);
const configSchema = z
  .object({
    vault: z.enum(['miracl', 'scifact', 'mldr', 'xquad-en', 'xquad-ru']),
    manifest: required,
    split: required,
    queries: z.int().positive(),
    limit: z.literal(10),
    queryLang: z.enum(['mixed', 'ru', 'en']),
    mode: required,
    revision: z
      .string()
      .regex(/^[\da-f]{40}\+[\da-f]{64}$/, 'Missing source fingerprint. Rerun both benchmarks.'),
    harness: z.string().regex(/^[\da-f]{64}$/),
    indexKey: z.string().regex(/^[\da-f]{64}$/),
  })
  .catchall(z.union([z.string(), z.number(), z.boolean()]));
type Config = z.infer<typeof configSchema>;

function checkConfig(a: Config, b: Config, factor: string) {
  for (const config of [a, b]) {
    if (config.mode === 'rerank' && (!config.gteHash || !config.device))
      throw new Error('Missing reranker fingerprint');
  }
  if (
    !['mode', 'revision', 'queryLang'].includes(factor) ||
    (factor === 'queryLang' && !a.vault.startsWith('xquad-'))
  ) {
    throw new Error(`Cannot vary ${factor} in a paired comparison`);
  }
  if (!Object.hasOwn(a, factor) || !Object.hasOwn(b, factor) || a[factor] === b[factor]) {
    throw new Error(`Expected a change in ${factor}`);
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (
      factor === 'mode' &&
      [a.mode, b.mode].includes('rerank') &&
      ['device', 'gteHash'].includes(key)
    )
      continue;
    if (key !== factor && a[key] !== b[key])
      throw new Error(`Incompatible benchmark parameter ${key}`);
  }
}

function checkLanguages(config: Config, row: BenchRow) {
  const { vault, queryLang } = config;
  const mixed = vault === 'miracl';
  const xquad = vault.startsWith('xquad-');
  const target = xquad ? vault.slice(-2) : vault === 'mldr' ? 'ru' : 'en';
  const validQuery = mixed
    ? queryLang === 'mixed' && ['ru', 'en', 'ja', 'fi'].includes(row.lang)
    : row.lang === queryLang && (xquad ? queryLang !== 'mixed' : queryLang === target);
  if (!validQuery) throw new Error(`Unexpected query language for ${vault} / ${row.id}`);
  for (const doc of row.hits) {
    const validLang = mixed ? ['ru', 'en', 'ja', 'fi'].includes(doc.lang) : doc.lang === target;
    if (doc.source !== (xquad ? 'xquad' : vault) || !validLang) {
      throw new Error(`Document outside ${vault} for ${row.id}`);
    }
  }
}

function checkedRows(run: BenchRun, config: Config, documents: Map<string, string>) {
  if (run.rows.length !== config.queries) throw new Error('Incomplete benchmark run');
  const rows = new Map<string, BenchRow>();
  for (const row of run.rows) {
    const scored = scoreQuery(row, row.hits);
    checkLanguages(config, scored);
    if (!isDeepStrictEqual(scored.metrics, row.metrics))
      throw new Error(`Invalid scores for ${row.id}`);
    const key = config.vault.startsWith('xquad-') ? row.id : JSON.stringify([row.lang, row.id]);
    if (rows.has(key)) throw new Error(`Duplicate benchmark query ${key}`);
    rows.set(key, scored);
    for (const { source, lang, id, path } of scored.hits) {
      const identity = JSON.stringify([source, lang, id]);
      if (documents.has(identity) && documents.get(identity) !== path) {
        throw new Error(`Document path changed for ${identity}`);
      }
      documents.set(identity, path);
    }
  }
  if (!isDeepStrictEqual(summarize([...rows.values()], config.vault), run.summary)) {
    throw new Error('Invalid benchmark summary');
  }
  return rows;
}

function judgments(row: BenchRow) {
  return new Map(row.judgments.map(({ id, grade }) => [id, grade]));
}

function pair(before: BenchRow, after: BenchRow | undefined, translation: boolean) {
  if (
    !after ||
    (!translation && before.text !== after.text) ||
    !isDeepStrictEqual(judgments(before), judgments(after))
  ) {
    throw new Error(`Missing or changed benchmark query ${before.lang} / ${before.id}`);
  }
  return {
    id: before.id,
    lang: before.lang,
    text: before.text,
    afterText: after.text,
    before: before.metrics.ndcg10,
    after: after.metrics.ndcg10,
    delta: after.metrics.ndcg10 - before.metrics.ndcg10,
    top10Changed: !isDeepStrictEqual(before.hits, after.hits),
    beforeHits: before.hits,
    afterHits: after.hits,
  };
}

type Pair = ReturnType<typeof pair>;
const seed = 1301;
const samples = 10_000;

// Paired percentile bootstrap. Retain the query count in every stratum and
// give each language equal weight in every replicate, including MIRACL work.
function interval(groups: Pair[][]): [number, number] {
  let state = seed;
  const estimates: number[] = [];
  for (let i = 0; i < samples; i++) {
    let estimate = 0;
    for (const group of groups) {
      let sum = 0;
      for (let j = 0; j < group.length; j++) {
        state = (state * 48271) % 2147483647;
        sum += group[Math.floor((state / 2147483647) * group.length)]!.delta;
      }
      estimate += sum / group.length;
    }
    estimates.push(estimate / groups.length);
  }
  estimates.sort((a, b) => a - b);
  return [estimates[Math.ceil(samples * 0.025) - 1]!, estimates[Math.ceil(samples * 0.975) - 1]!];
}

function changes(groups: Pair[][]) {
  const rows = groups.flat();
  function mean(key: 'before' | 'after' | 'delta') {
    return (
      groups.reduce(
        (acc, group) => acc + group.reduce((sum, row) => sum + row[key], 0) / group.length,
        0,
      ) / groups.length
    );
  }
  return {
    queries: rows.length,
    before: mean('before'),
    after: mean('after'),
    delta: mean('delta'),
    ci95: interval(groups),
    improved: rows.filter((row) => row.delta > 0).length,
    regressed: rows.filter((row) => row.delta < 0).length,
    unchanged: rows.filter((row) => row.delta === 0).length,
    changedTop10: rows.filter((row) => row.top10Changed).length,
  };
}

export function compareRuns(before: BenchRun, after: BenchRun, factor: string) {
  const a = configSchema.parse(before.config);
  const b = configSchema.parse(after.config);
  checkConfig(a, b, factor);
  const documents = new Map<string, string>();
  const first = checkedRows(before, a, documents);
  const second = checkedRows(after, b, documents);
  if (new Set(documents.values()).size !== documents.size)
    throw new Error('Conflicting document paths');

  // Canonical order keeps bootstrap draws stable across input row permutations.
  const rows = [...first]
    .map(([key, row]) => pair(row, second.get(key), factor === 'queryLang'))
    .sort(compareQueries);
  const langs = [...new Set(rows.map((row) => row.lang))];
  const groups = langs.map((lang) => rows.filter((row) => row.lang === lang));
  const overall = changes(groups);
  const byLanguage = Object.fromEntries(
    langs.map((lang, i) => [lang, langs.length === 1 ? overall : changes([groups[i]!])] as const),
  );
  return {
    factor,
    from: a[factor],
    to: b[factor],
    bootstrap: { seed, samples },
    ...overall,
    byLanguage,
    rows,
  };
}
