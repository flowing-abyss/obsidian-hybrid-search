import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, it, vi } from 'vitest';

const vault = mkdtempSync(path.join(tmpdir(), 'ohs-catalog-'));
process.env.OBSIDIAN_VAULT_PATH = vault;
vi.mock('../src/inference/embedder.js', () => ({ activeModelName: () => 'fixture' }));

const storage = await import('./helpers/owned-storage.js');
const { withProjection } = await import('../src/storage/document-text.js');
const { bumpIndexVersion } = await import('../src/storage/index-state.js');
const { search } = await import('../src/search/searcher.js');

beforeEach(() => {
  storage.wipeDatabaseFiles();
  storage.openDb();
  storage.initVecTable(4);
});
afterAll(() => {
  storage.closeDb();
  rmSync(vault, { recursive: true, force: true });
});

function add(file: string, title: string, tags = ['needle']) {
  storage.upsertNote({
    path: file,
    title,
    tags,
    frontmatter: { stage: 'Open', city: 'Málaga' },
    content: '',
    mtime: 1,
    hash: file,
    chunks: [],
  });
}

it('filters the entire catalog before limiting, even after the last hit moves past 10,000', async () => {
  const zebra = 'selected/Zebra.md';
  add(zebra, 'Zebra');
  const db = storage.getDb();
  const expected: string[] = [];
  for (const total of [9999, 10000, 10001]) {
    // Metadata alone is sufficient. Keep the 10k physical files out of the unit suite.
    storage.withTestIndexLease(() =>
      withProjection(db, '', () => {
        db.prepare(
          `WITH RECURSIVE seq(i) AS (SELECT ? UNION ALL SELECT i+1 FROM seq WHERE i < ?)
        INSERT INTO notes(path,title,tags,mtime,hash,content_hash,body_start,excerpt)
        SELECT printf('bulk/A%05d.md',i),printf('A%05d',i),'[]',1,'','',0,'' FROM seq`,
        ).run(expected.length + 1, total - 1);
      }),
    );
    while (expected.length < total - 1) {
      expected.push(`bulk/A${String(expected.length + 1).padStart(5, '0')}.md`);
    }
    bumpIndexVersion();
    for (const filters of [
      { tag: 'needle' },
      { scope: 'selected' },
      { frontmatter: '-stage:closed', tag: 'needle', scope: 'selected' },
    ]) {
      const hits = await search('', { ...filters, limit: 1 });
      assert.deepEqual(
        hits.map((r) => r.path),
        [zebra],
        JSON.stringify({ total, filters }),
      );
    }
    assert.equal((await search('', { scope: 'bulk', limit: 0 })).length, total - 1);
  }
  expected.push(zebra);
  for (const limit of [undefined, 3, 0]) {
    const hits = await search('', { frontmatter: '-stage:closed', limit });
    const paths = limit === 0 ? expected : expected.slice(0, limit ?? 10);
    assert.equal(hits.length, paths.length);
    assert.deepEqual(
      hits.map((r) => r.path),
      paths,
    );
    assert.ok(hits.every((r, i) => r.rank === i + 1));
  }
});

it('preserves insertion order on ties, filter combinations, literal slashes and NFD', async () => {
  const nested = 'Café/sub/Same.md'.normalize('NFD');
  add(nested, 'Same', ['méta/data', 'keep']);
  add('A/Same.md', 'Same', ['keep', 'méta']);
  add('Café/private/Same.md'.normalize('NFD'), 'Same', ['keep', 'méta']);
  add('A/Other.md', 'Other', ['keep', 'méta', 'later']);
  add('top.md', 'Top');
  const options = {
    scope: ['A', 'Café/', '-Café/private'],
    tag: ['keep', 'MÉTA', '-later'],
    frontmatter: ['STAGE:open', 'city:Málaga', '-city:Rome'],
  };
  const hits = await search('', options);
  assert.deepEqual(
    hits.map((r) => r.path),
    [nested, 'A/Same.md'],
  );
  assert.ok(hits[0]);
  assert.deepEqual(hits[0].tags, ['méta/data', 'keep']);
  assert.equal(hits[0].snippet, '');
  assert.equal(hits[0].score, 1);
  assert.deepEqual(await search('', { scope: 'top.md/' }), []);
  assert.deepEqual(await search('', { scope: 'A,Café' }), []);
  assert.equal((await search('', { scope: ['A', 'Café'] })).length, 4);
  assert.deepEqual(await search('', { frontmatter: 'invalid' }), []);
  assert.equal((await search('', { frontmatter: '-invalid' })).length, 5);
});

it('accepts long lists of included and excluded folders without overflowing SQLite expressions', async () => {
  add('last/note.md', 'Note');
  add('folder0/skip.md', 'Skip');
  const folders = Array.from({ length: 1000 }, (_, i) => 'folder' + i);
  for (const scope of [[...folders.slice(1), 'last'], folders.map((f) => '-' + f)]) {
    const hits = await search('', { scope, limit: 1 });
    assert.deepEqual(
      hits.map((r) => r.path),
      ['last/note.md'],
    );
  }
});
