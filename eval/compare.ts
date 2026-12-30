/**
 * eval/compare.ts — A/B comparison of two eval result JSON files.
 *
 * Usage:
 *   npm run eval:compare -- eval/results/baseline.json eval/results/after-s9.json [--per-query]
 */

import fs from 'node:fs';
import path from 'node:path';

interface EvalMeta {
  date: string;
  ohs_version: string;
  model: string;
  vault: string;
  note_count: number;
  golden_set: string;
  golden_set_size: number;
  k: number;
}

interface AggregatedMetrics {
  ndcg_5: number;
  ndcg_k: number;
  mrr: number;
  hit_1: number;
  hit_3: number;
  hit_5: number;
  recall_k: number;
}

interface EvalResult {
  meta: EvalMeta;
  summary: AggregatedMetrics;
  by_category: Record<string, AggregatedMetrics>;
  per_query: PerQueryResult[];
}

interface PerQueryResult {
  id: string;
  query: string;
  category: string;
  scope?: string;
  relevant_paths?: string[];
  partial_paths?: string[];
  ndcg_5: number;
  hit_3?: boolean;
}

function loadResult(filePath: string): EvalResult {
  const absPath = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
  if (!fs.existsSync(absPath)) {
    console.error(`ERROR: file not found: ${absPath}`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(absPath, 'utf-8')) as EvalResult;
}

function fmt(n: number): string {
  return n.toFixed(3);
}

// Stored metrics have three decimals; rounding the difference removes float noise,
// so 0.553 → 0.563 and 0.500 → 0.510 are both exactly 0.01.
function difference(a: number, b: number): number {
  return Math.round((b - a) * 1000) / 1000;
}

function delta(a: number, b: number): string {
  const d = difference(a, b);
  const sign = d >= 0 ? '+' : '';
  const marker = Math.abs(d) >= 0.01 ? ' ✓' : '';
  return `${sign}${d.toFixed(3)}${marker}`;
}

function pad(s: string, width: number): string {
  return s.padEnd(width);
}

function row(label: string, a: number, b: number, labelWidth = 12): string {
  return `${pad(label, labelWidth)}   ${fmt(a)}      ${fmt(b)}      ${delta(a, b)}`;
}

function hasLabels(row: PerQueryResult): boolean {
  return Array.isArray(row.relevant_paths) && Array.isArray(row.partial_paths);
}

function samePaths(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return true;
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((path) => right.has(path));
}

/** Compares what both rows recorded. A labeled row without a scope was unscoped. */
function sameExpectations(a: PerQueryResult, b: PerQueryResult): boolean {
  const scopeUnknown =
    (a.scope === undefined && !hasLabels(a)) || (b.scope === undefined && !hasLabels(b));
  return (
    (scopeUnknown || a.scope === b.scope) &&
    samePaths(a.relevant_paths, b.relevant_paths) &&
    samePaths(a.partial_paths, b.partial_paths)
  );
}

function reportPerQuery(a: EvalResult, b: EvalResult): void {
  console.log('\nPer-query diagnostics (stored Hit@3 and nDCG@5):');
  if (a.meta.k !== b.meta.k || a.meta.k < 3 || b.meta.k < 3) {
    console.log('  Unavailable: incompatible evaluation cutoffs.');
    return;
  }
  if (a.meta.golden_set !== b.meta.golden_set) {
    console.log('  Warning: golden-set paths differ; labels are checked for each query.');
  }
  if (!Array.isArray(a.per_query) || !Array.isArray(b.per_query)) {
    console.log('  Unavailable: missing per-query results.');
    return;
  }

  const index = (rows: PerQueryResult[]): Map<string, PerQueryResult> => {
    const byId = new Map<string, PerQueryResult>();
    for (const row of rows) {
      if (typeof row.id !== 'string' || !row.id || byId.has(row.id)) {
        throw new Error('missing or duplicate query ID');
      }
      byId.set(row.id, row);
    }
    return byId;
  };

  let left: Map<string, PerQueryResult>;
  let right: Map<string, PerQueryResult>;
  try {
    left = index(a.per_query);
    right = index(b.per_query);
  } catch (error) {
    console.log(`  Unavailable: ${(error as Error).message}.`);
    return;
  }

  const gains: string[] = [];
  const losses: string[] = [];
  const changes: string[] = [];
  const incompatible: string[] = [];
  const missing: string[] = [];
  const unlabeled: string[] = [];
  let matched = 0;
  for (const id of [...new Set([...left.keys(), ...right.keys()])].sort((x, y) =>
    x.localeCompare(y),
  )) {
    const before = left.get(id);
    const after = right.get(id);
    if (!before || !after) {
      missing.push(id);
      continue;
    }
    if (
      typeof before.query !== 'string' ||
      typeof before.category !== 'string' ||
      before.query !== after.query ||
      before.category !== after.category ||
      !sameExpectations(before, after) ||
      typeof before.hit_3 !== 'boolean' ||
      typeof after.hit_3 !== 'boolean' ||
      !Number.isFinite(before.ndcg_5) ||
      !Number.isFinite(after.ndcg_5)
    ) {
      incompatible.push(id);
      continue;
    }
    matched++;
    if (!hasLabels(before) || !hasLabels(after)) unlabeled.push(id);
    if (!before.hit_3 && after.hit_3) gains.push(id);
    if (before.hit_3 && !after.hit_3) losses.push(id);
    if (before.hit_3 === after.hit_3 && before.ndcg_5 !== after.ndcg_5) {
      changes.push(`${id}: ${fmt(before.ndcg_5)} → ${fmt(after.ndcg_5)}`);
    }
  }
  const show = (label: string, ids: string[]) =>
    console.log(`  ${label} (${ids.length}): ${ids.join(', ') || 'none'}`);

  console.log(
    `  Comparable paired rows: ${matched}/${new Set([...left.keys(), ...right.keys()]).size}`,
  );
  if (
    missing.length ||
    incompatible.length ||
    matched !== a.meta.golden_set_size ||
    matched !== b.meta.golden_set_size
  ) {
    console.log('  Warning: incomplete or incompatible coverage; counts are for paired rows only.');
  }
  if (unlabeled.length) {
    console.log(
      `  Warning: ${unlabeled.length} paired rows lack relevance labels in at least one file; stored metrics are compared, but matching labels are not established.`,
    );
  }
  show('Missing from one run', missing);
  show('Incompatible query, scope, labels, or metrics', incompatible);
  show('Hit@3 gains', gains);
  show('Hit@3 losses', losses);
  show('Unchanged Hit@3, changed nDCG@5', changes);
  console.log('  Diagnostic only: these changes do not establish cause or alter CI gates.');
}

function main(): void {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (args.length < 2) {
    console.error('Usage: npm run eval:compare -- <baseline.json> <after.json> [--per-query]');
    process.exit(1);
  }

  const [fileA, fileB] = args as [string, string];
  const a = loadResult(fileA);
  const b = loadResult(fileB);

  const labelA = `baseline (${a.meta.date.slice(0, 10)})`;
  const labelB = path.basename(fileB).replace('.json', '') + ` (${b.meta.date.slice(0, 10)})`;

  console.log(`\nComparing: ${labelA} vs ${labelB}`);

  if (a.meta.model !== b.meta.model) {
    console.log(`⚠  Model differs: ${a.meta.model} vs ${b.meta.model}`);
  }
  if (a.meta.vault !== b.meta.vault) {
    console.log(`⚠  Vault differs: ${a.meta.vault} vs ${b.meta.vault}`);
  }
  if (a.meta.golden_set !== b.meta.golden_set) {
    console.log(`⚠  Golden set differs: ${a.meta.golden_set} vs ${b.meta.golden_set}`);
  }

  console.log();
  console.log(`Metric        Baseline   After      Delta`);
  console.log(`${'─'.repeat(50)}`);
  console.log(row('nDCG@5', a.summary.ndcg_5, b.summary.ndcg_5));
  console.log(row(`nDCG@${a.meta.k}`, a.summary.ndcg_k, b.summary.ndcg_k));
  console.log(row('MRR', a.summary.mrr, b.summary.mrr));
  console.log(row('Hit@1', a.summary.hit_1, b.summary.hit_1));
  console.log(row('Hit@3', a.summary.hit_3, b.summary.hit_3));
  console.log(row('Hit@5', a.summary.hit_5, b.summary.hit_5));
  console.log(row(`Recall@${a.meta.k}`, a.summary.recall_k, b.summary.recall_k));

  const allCategories = new Set([...Object.keys(a.by_category), ...Object.keys(b.by_category)]);

  if (allCategories.size > 0) {
    console.log();
    console.log('By category (nDCG@5):');
    const gains = [...allCategories].map((cat) => {
      const before = a.by_category[cat]?.ndcg_5;
      const after = b.by_category[cat]?.ndcg_5;
      return before === undefined || after === undefined ? -Infinity : difference(before, after);
    });
    const biggestGain = Math.max(...gains);
    for (const cat of allCategories) {
      const catA = a.by_category[cat]?.ndcg_5;
      const catB = b.by_category[cat]?.ndcg_5;
      if (catA === undefined || catB === undefined) {
        console.log(`  ${pad(cat, 14)} unavailable (missing category in one run)`);
        continue;
      }
      const d = difference(catA, catB);
      const sign = d >= 0 ? '+' : '';
      const marker = d >= 0.01 && d === biggestGain ? '  ✓ biggest gain' : '';
      console.log(`  ${pad(cat, 14)} ${fmt(catA)} → ${fmt(catB)}  ${sign}${d.toFixed(3)}${marker}`);
    }
  }

  if (process.argv.includes('--per-query')) reportPerQuery(a, b);
  console.log();
}

main();
