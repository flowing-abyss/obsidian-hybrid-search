import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { prepare, questions, verifyVault } from '../eval/books/corpus.js';
import { compare, score, summary } from '../eval/books/metrics.js';

const query = {
  id: 'geom-ru',
  group: 'geom',
  text: 'теорема',
  kind: 'boundary',
  path: 'geometry.pdf',
  direction: 'ru-ru',
  translation: false,
  markers: { 42: 'факт', 43: 'лемма' },
};
const hit = { path: query.path, page: 42, snippet: 'Фа-\nкт' };
const other = { path: 'yawp.pdf', snippet: '', page: 42 };

it('scores the visible first jump independently of other locations and nearby pages', () => {
  const hidden = score(query, [{ ...hit, page: 41, pages: [42, 42, 43] }]);
  expect(hidden).toMatchObject({
    hit1: 1,
    page1: 0,
    neighbor1: 1,
    page10: 0,
    expanded10: 1,
    coverage: 1,
    snippet1: 0,
  });
  expect(score(query, [other, hit])).toMatchObject({
    hit1: 0,
    page1: 0,
    page10: 1,
    coverage: 0.5,
    mrr10: 0.5,
  });
  expect(score(query, [hit])).toMatchObject({ page1: 1, neighbor1: 0, snippet1: 1 });
  expect(score(query, [{ ...hit, snippet: 'лемма' }]).snippet1).toBe(0);
  expect(score(query, [{ ...hit, page: undefined }]).page10).toBe(0);
  expect(score(query, [other]).coverage).toBe(0);
  expect(score(query, [])).toMatchObject({ empty: 1, recall10: 0, page1: 0 });
  expect(() => score(query, [hit, hit])).toThrow();
});

it('does not pool note and book scores or count translations as independent groups', () => {
  const translated = { ...query, id: 'geom-en', direction: 'en-ru', translation: true };
  const rows = [score(query, [hit]), score(translated, [other])];
  expect(summary(rows)).toMatchObject({ n: 2, hit1: 1, page1: 1, pageGivenFile1: 1, groups: 1 });
  expect(summary([score(query, [])])).toMatchObject({ pageGivenFile1: null });
  const changes = compare(rows, [score(translated, [hit]), score(query, [other])]);
  expect(changes.page1).toMatchObject({
    delta: 0,
    ci95: [0, 0],
    gains: ['geom-en'],
    losses: ['geom-ru'],
  });
  expect(() => compare(rows, [score(query, [])])).toThrow();
  expect(() => compare(rows, [score({ ...query, text: 'changed' }, []), rows[1]!])).toThrow();
});

it('verifies disjoint facts, held-out titles and a self-contained Markdown corpus', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ohs-books-'));
  const vault = path.join(dir, 'markdown');
  try {
    await prepare(vault);
    expect((await verifyVault(vault)).files).toHaveLength(16);
    const work = questions('work'),
      control = questions('control');
    expect(work).toHaveLength(91);
    expect(control).toHaveLength(52);
    const paths = new Set(work.map((q) => q.path));
    expect(control.every((q) => !paths.has(q.path))).toBe(true);
    for (const q of control.filter((q) => q.path.endsWith('.pdf'))) {
      expect(['geometry.pdf', 'yawp.pdf']).toContain(q.path);
      const excluded = q.path === 'geometry.pdf' ? [86] : [215, 216];
      expect(excluded.some((n) => Object.hasOwn(q.markers, n))).toBe(false);
    }
    writeFileSync(path.join(vault, 'Blue notebook.md'), 'changed');
    await expect(verifyVault(vault)).rejects.toThrow();
    await expect(prepare(vault)).rejects.toThrow();
    await expect(prepare(path.join(dir, 'mixed'), dir)).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('separates known weak references from missed files and other wrong pages', () => {
  const q = questions('work').find((item) => item.group === 'algorithms-median')!;
  expect(score(q, [{ ...hit, path: q.path, page: 452 }]).diagnosis).toBe('index');
  expect(score(q, [other]).diagnosis).toBe('file');
  expect(score(q, [{ ...hit, path: q.path, page: 44 }]).diagnosis).toBe('page');
  expect(score(q, [{ ...hit, path: q.path, page: 55 }]).diagnosis).toBe('correct');
});

it('replays a fixed lexical candidate only on a rare identifier or a local phrase', async () => {
  const { default: SQLite } = await import('better-sqlite3');
  const { evidenceChoice } = await import('../eval/books/replay.js');
  const db = new SQLite(':memory:');
  try {
    db.exec(`CREATE TABLE notes(id,path);
      INSERT INTO notes VALUES(1,'book.pdf');
      CREATE TABLE pdf_pages(id,page,note_id);
      CREATE VIRTUAL TABLE pdf_fts USING fts5(content);
      INSERT INTO pdf_pages VALUES(1,3,1),(2,7,1);
      INSERT INTO pdf_fts(rowid,content) VALUES(1,'Параллельных прямых'),(2,'standard error markers D42');`);
    const check = evidenceChoice(db);
    expect(check('Why standard error?', 'book.pdf', 7)).toBe('phrase');
    expect(check('Параллельных прямых', 'book.pdf', 3)).toBe('phrase');
    expect(check('Параллельных прямых', 'book.pdf', 7)).toBeUndefined();
    expect(check('find D42', 'book.pdf', 7)).toBe('identifier');
    expect(check('standard estimate error', 'book.pdf', 7)).toBeUndefined();
    expect(check('a b c', 'book.pdf', 7)).toBeUndefined();
    expect(check('D42', 'other.pdf', 7)).toBeUndefined();
  } finally {
    db.close();
  }
});

it('holds the candidate file fixed even if the lexical page number matches another book', async () => {
  const { replaySummary } = await import('../eval/books/replay.js');
  const lexical = { lexical: 42, chosen: 41, reason: 'default', ms: 0 };
  const rows = [
    { ...score(query, [{ ...hit, page: 41 }]), replay: lexical },
    { ...score({ ...query, id: 'incorrect' }, [other]), replay: lexical },
  ];
  expect(replaySummary(rows)).toMatchObject({
    n: 2,
    default: 0,
    lexical: { page1: 1 },
    chosen: { page1: 0 },
  });
});
