import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, it, vi } from 'vitest';

const vault = mkdtempSync(path.join(tmpdir(), 'ohs-ranking-'));
process.env.OBSIDIAN_VAULT_PATH = vault;

vi.mock('../src/inference/embedder.js', () => ({
  activeModelName: () => 'fixture-model',
  embed: vi.fn(() => Promise.resolve([new Float32Array([1, 0, 0, 0])])),
}));

const { openDb, closeDb, initVecTable, upsertSearchNote } =
  await import('./helpers/owned-storage.js');
const { search } = await import('../src/search/searcher.js');

function note(title: string, content: string, similarity = 0, aliases: string[] = []) {
  const embedding = new Float32Array([similarity, Math.sqrt(1 - similarity ** 2), 0, 0]);
  upsertSearchNote({
    path: title + '.md',
    title,
    aliases,
    content,
    tags: [],
    mtime: 1,
    hash: title,
    chunks: [
      {
        text: content,
        embedding,
        headingPath: title === 'Дневник' ? '# Станция 3' : null,
        charStart: 0,
        charEnd: content.length,
      },
    ],
  });
}
beforeAll(() => {
  openDb();
  initVecTable(4);
  note('Справочник', 'Когда открыт северный терминал порта?', 1);
  note('Портовый архив', 'Северный терминал', 0.95);
  note('Реестр', 'Код доступа к системе', 0.9, ['КД', 'Long exact alias for the northern port']);
  note('КД', 'Открыт новый порт.');
  note('京都', '京都で撮影しました。');
  note('科学', '数据库系统的实现。');
  note(
    'Дневник',
    '# День 1\n\n' +
      'Озеро. '.repeat(256) +
      '\n\n# Станция 3\n\nВ журнале экспедиции записали прибор термограф и номер последнего замера.\n',
  );
});
afterAll(() => {
  closeDb();
  rmSync(vault, { recursive: true, force: true });
});

it('keeps a shared winner ahead of a weak partial title', async () => {
  const q = 'Когда открыт северный терминал порта?';
  for (const mode of ['semantic', 'fulltext', 'hybrid'] as const) {
    const results = await search(q, { mode, limit: 2 });
    assert.equal(results[0]?.title, 'Справочник', mode);
    if (mode === 'hybrid') assert.equal(results[0]?.scores.hybrid, results[0]?.score);
  }
});
it('keeps exact aliases competitive even with a strong unrelated vector', async () => {
  for (const q of ['Long exact alias for the northern port', 'кд']) {
    assert.ok((await search(q, { limit: 2 })).some((r) => r.title === 'Реестр'));
  }
});
it('finds terms inside CJK questions and retains a verified anchor', async () => {
  for (const [q, title] of [
    ['写真は京都ですか', '京都'],
    ['如何设计数据库', '科学'],
  ] as const) {
    const [hit] = await search(q, { mode: 'fulltext', anchors: true });
    assert.equal(hit?.title, title);
    assert.ok(hit.previewAnchors?.[0]?.matchText);
  }
});
it('displays the heading only once when FTS already selected it', async () => {
  const [hit] = await search('термограф', { mode: 'fulltext', anchors: true });
  assert.equal(hit?.snippet.split('Станция 3').length, 2);
  assert.ok(hit?.snippet.includes('термограф'));
});
it('prefers a complete name to a semantic neighbor', async () => {
  const results = await search('科学', { limit: 1 });
  assert.equal(results[0]?.title, '科学');
});
it('limits short prefix expansion in multiword hybrid searches only', async () => {
  const { lexicalQuery } = await import('../src/search/lexical-query.js');
  assert.equal(lexicalQuery('a to abc long', true), '"a" OR "to" OR "abc" OR "long"*');
  assert.equal(lexicalQuery('a to abc long'), '"a"* OR "to"* OR "abc"* OR "long"*');
  assert.equal(lexicalQuery('ab', true), '"ab"*');
});
it('reports a failed query embedding and retries the same search after recovery', async () => {
  const { embed } = await import('../src/inference/embedder.js');
  vi.mocked(embed).mockResolvedValueOnce([null]);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const first = await search('терминал');
    assert.ok(first.some((r) => r.scores.bm25 !== null));
    assert.ok(first.every((r) => r.scores.semantic === null));
    const retry = await search('терминал');
    assert.ok(retry.some((r) => r.scores.semantic !== null));
    assert.match(stderr.mock.calls.flat().join(''), /embedding failed/i);
    assert.doesNotMatch(stderr.mock.calls.flat().join(''), /терминал/);
  } finally {
    stderr.mockRestore();
  }
});
it('retains the broad title pool for explicit reranking', async () => {
  const { reranker } = await import('../src/inference/reranker.js');
  const score = vi
    .spyOn(reranker, 'scoreAll')
    .mockImplementation((_q, docs) => Promise.resolve(docs.map(() => 0)));
  try {
    const results = await search('Северный терминал около портового архива', {
      rerank: true,
      limit: 10,
    });
    assert.ok(score.mock.calls.length);
    assert.ok(results.find((r) => r.title === 'Портовый архив')?.matchedBy.includes('title'));
  } finally {
    score.mockRestore();
  }
});
it('reuses the same semantic calibration window across result limits', async () => {
  for (let i = 0; i < 24; i++) note('Background ' + i, 'independent material', 0.6 - i / 100);
  const query = 'терминал порта';
  const first = await search(query, { limit: 1 });
  const larger = await search(query, { limit: 30 });
  assert.equal(larger.length, 30);
  assert.deepEqual(first, larger.slice(0, 1));
  assert.ok(
    larger.every((r, i) => r.score <= 1 && r.score > 0 && (!i || r.score <= larger[i - 1]!.score)),
  );
});
