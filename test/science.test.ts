import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { measure } from '../eval/science/metrics.js';

it('keeps judgments out of the scientific corpus and checks evidence without downloads', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const run = spawnSync(python, ['-B', '-S', 'eval/science/test_science.py'], { encoding: 'utf8' });
  expect(run.status, run.error?.message ?? run.stderr).toBe(0);
});

it('charges a wrong primary jump even when a secondary anchor covers both paragraphs', () => {
  const request = {
    id: 'x',
    text: 'why?',
    task: 'paper',
    lang: 'en',
    path: 'a.md',
    group: 'a',
    answers: [
      {
        unanswerable: false,
        unresolved: 0,
        blocks: [
          { id: '1.0', kind: 'paragraph', start: 10, end: 20 },
          { id: '1.1', kind: 'paragraph', start: 21, end: 30 },
        ],
      },
    ],
  } as const;
  const row = measure(request, [
    {
      path: 'a.md',
      primaryAnchorIndex: 1,
      previewAnchors: [
        { charStart: 10, charEnd: 30 },
        { charStart: 0, charEnd: 11 },
      ],
    },
  ]);
  expect(row).toMatchObject({ hit1: 1, evidence1: 0, complete1: 0, completeAny: 1 });
  expect(
    measure(
      {
        ...request,
        answers: [
          ...request.answers,
          {
            unanswerable: false,
            unresolved: 0,
            blocks: [{ id: '2.0', kind: 'paragraph', start: 0, end: 10 }],
          },
        ],
      },
      [{ path: 'a.md', previewAnchors: [{ charStart: 1, charEnd: 11 }] }],
    ),
  ).toMatchObject({ complete1: 1 });
});

it('does not count predicted highlights or a neighbouring PDF page as exact', () => {
  const claim = {
    id: 'a',
    text: 'claim',
    group: 'g',
    lang: 'ru',
    task: 'claim',
    evidence: {
      '1': { label: 'CONTRADICT', provenance: 'pooling', ranges: [[2, 12]] },
      '2': { label: 'SUPPORT', provenance: 'citation', ranges: [[2, 12]] },
    },
  } as const;
  expect(
    measure(claim, [
      { path: '1.md', previewAnchors: [{ charStart: 0, charEnd: 20 }] },
      { path: '3.md' },
    ]),
  ).toMatchObject({
    unjudged: 1,
    hit1: 1,
    recall10: 0.5,
    CONTRADICT: 1,
    SUPPORT: 0,
    citation: 0,
    pooling: 1,
    manual: 0,
  });
  const pdf = {
    id: 'x',
    text: 'why?',
    task: 'paper',
    lang: 'en',
    path: 'a.pdf',
    group: 'a',
    answers: [
      {
        unanswerable: false,
        unresolved: 0,
        blocks: [{ id: '1', kind: 'paragraph', start: 0, end: 5, page: 3 }],
      },
    ],
  } as const;
  expect(measure(pdf, [{ path: 'a.pdf', page: 4, pages: [3] }])).toMatchObject({
    page1: 0,
    nearby1: 1,
    pageAny: 1,
  });
  expect(measure(pdf, [{ path: 'a.pdf', page: 3 }])).toMatchObject({ page1: 1, pageAny: 1 });
  expect(measure(pdf, [{ path: 'b.pdf', page: 3 }])).toMatchObject({
    page1: 0,
    pageAny: 0,
  });
});

it('retains unreachable locations as misses and excludes incomplete labels from gold', () => {
  const block = { id: 'p', kind: 'paragraph', start: 40, end: 120, page: 5 };
  const gold = { unanswerable: false, unresolved: 0, blocks: [block] };
  const q = {
    id: 'x',
    group: 'a',
    text: 'Question?',
    task: 'paper',
    lang: 'en',
    path: 'a.pdf',
    answers: [gold, { ...gold, unresolved: 1, blocks: [{ ...block, page: 3 }] }],
  } as const;
  expect(measure(q, [{ path: 'a.pdf', page: 3 }])).toMatchObject({ page1: 0, completeAny: 0 });
  expect(measure(q, [{ path: 'a.pdf' }])).toMatchObject({ hit1: 1, conditional1: 0, pageAny: 0 });
  expect(measure(q, [])).toMatchObject({ empty: 1, page1: 0, completeAny: 0 });
  expect(measure({ ...q, answers: [{ ...gold, unanswerable: true }] }, [])).not.toHaveProperty(
    'page1',
  );
  expect(
    measure({ id: 'm', group: 'a', text: 'Claim', lang: 'en', task: 'claim', evidence: {} }, [
      { path: 'a.md' },
    ]),
  ).not.toHaveProperty('ndcg10');
});
