import assert from 'node:assert/strict';
import { hitAtK, mrr, ndcg, recallAtK } from '../metrics.js';

interface Block {
  id: string;
  kind: string;
  start: number;
  end: number;
  page?: number;
}
interface Answer {
  unanswerable: boolean;
  unresolved: number;
  blocks: readonly Block[];
}
interface Evidence {
  label: 'SUPPORT' | 'CONTRADICT';
  provenance: 'citation' | 'pooling';
  ranges: readonly (readonly [number, number])[];
}

interface Question {
  id: string;
  group: string;
  lang: string;
  text: string;
  split?: string;
}

export type Query = Question &
  (
    | { task: 'paper' | 'global'; path: string; answers: readonly Answer[] }
    | { task: 'claim'; evidence: Record<string, Evidence>; rare?: boolean }
  );

interface Anchor {
  charStart?: number | null;
  charEnd?: number | null;
  page?: number;
}
interface Hit {
  path: string;
  page?: number;
  pages?: readonly number[];
  previewAnchors?: readonly Anchor[];
  primaryAnchorIndex?: number;
}

function primary(hit?: Hit) {
  return hit?.page ? { page: hit.page } : hit?.previewAnchors?.[hit.primaryAnchorIndex ?? 0];
}

// Reject incidental intersections at a chunk edge. The gold range always
// addresses the original Markdown body in UTF-16, excluding frontmatter.
function covers(a: Anchor | undefined, start: number, end: number) {
  return (
    a?.charStart != null &&
    a.charEnd != null &&
    end > start &&
    Math.min(a.charEnd, end) - Math.max(a.charStart, start) >= Math.min(80, (end - start) / 2)
  );
}

function paperScores(
  scores: Record<string, number>,
  q: Extract<Query, { path: string }>,
  hits: Hit[],
) {
  const pdf = q.path.endsWith('.pdf');
  const answers = q.answers.filter(
    (a) =>
      !a.unanswerable &&
      !a.unresolved &&
      a.blocks.length &&
      (!pdf || a.blocks.every((b) => b.page != null)),
  );
  if (!answers.length) return;
  const hit = hits.find((h) => h.path === q.path);
  const first = hit && hits[0] === hit ? primary(hit) : undefined;
  const anchors =
    pdf && hit?.page
      ? [hit.page, ...(hit.pages ?? [])].map((page) => ({ page }))
      : (hit?.previewAnchors ?? []);
  function matches(a: Anchor | undefined, b: Block) {
    return pdf ? a?.page === b.page : covers(a, b.start, b.end);
  }
  function any(anchor?: Anchor) {
    return answers.some((a) => a.blocks.some((b) => matches(anchor, b)));
  }
  const key = pdf ? 'page' : 'evidence';
  scores[key + '1'] = Number(any(first));
  scores[key + '10'] = Number(any(primary(hit)));
  scores[key + 'Any'] = Number(anchors.some(any));
  scores.complete1 = Number(answers.some((a) => a.blocks.every((b) => matches(first, b))));
  scores.completeAny = Number(
    answers.some((a) => a.blocks.every((b) => anchors.some((t) => matches(t, b)))),
  );
  if (hit && hits[0] === hit) scores.conditional1 = Number(any(first));
  if (pdf) {
    scores.nearby1 = Number(
      !scores.page1 &&
        answers.some((a) =>
          a.blocks.some((b) => first?.page != null && Math.abs(first.page - b.page!) === 1),
        ),
    );
  }
}

function claimScores(
  scores: Record<string, number>,
  q: Extract<Query, { task: 'claim' }>,
  hits: Hit[],
) {
  const entries = Object.entries(q.evidence);
  for (const kind of ['SUPPORT', 'CONTRADICT', 'citation', 'pooling']) {
    const subset = entries.filter(([, e]) => e.label === kind || e.provenance === kind);
    if (subset.length)
      scores[kind] =
        subset.filter(([key]) => hits.some((h) => h.path === key + '.md')).length / subset.length;
  }
  const manual = entries.filter(([, e]) => e.provenance === 'citation' && e.ranges.length);
  if (manual.length)
    scores.manual = Number(
      manual.some(([key, e]) => {
        const anchor = primary(hits.find((h) => h.path === key + '.md'));
        return e.ranges.some(([start, end]) => covers(anchor, start, end));
      }),
    );
}

export function measure(q: Query, hits: Hit[]) {
  const paths = hits.map((h) => h.path);
  assert(paths.length <= 10 && new Set(paths).size === paths.length);
  const gold = q.task === 'claim' ? Object.keys(q.evidence).map((k) => k + '.md') : [q.path];
  const scores: Record<string, number> = {
    empty: Number(!hits.length),
    returned: hits.length,
    unjudged: paths.filter((p) => !gold.includes(p)).length,
  };
  // An empty judgment list provides no document-level negative labels.
  if (!gold.length) return scores;
  Object.assign(scores, {
    hit1: Number(hitAtK(paths, gold, 1)),
    hit10: Number(hitAtK(paths, gold, 10)),
    recall10: recallAtK(paths, gold, 10),
    ndcg10: ndcg(paths, gold, [], 10),
    mrr10: mrr(paths, gold),
  });
  if (q.task === 'claim') claimScores(scores, q, hits);
  else paperScores(scores, q, hits);
  return scores;
}
