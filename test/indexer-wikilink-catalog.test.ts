import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, it, vi } from 'vitest';

const vaultDir = mkdtempSync(path.join(tmpdir(), 'ohs-wikilink-catalog-'));
process.env.OBSIDIAN_VAULT_PATH = vaultDir;

const { closeDb, getDb, initVecTable, openDb, upsertNote, wipeDatabaseFiles } =
  await import('./helpers/owned-storage.js');
const embedder = await import('../src/inference/embedder.js');
vi.spyOn(embedder, 'embedDetailed').mockImplementation((texts: string[]) =>
  Promise.resolve(
    texts.map(() => ({ ok: true as const, embedding: new Float32Array([0.1, 0.2, 0.3, 0.4]) })),
  ),
);
vi.spyOn(embedder, 'getContextLength').mockResolvedValue(512);
vi.spyOn(embedder, 'getDocumentTokenPolicy').mockResolvedValue({
  limit: 508,
  count: (text) => Math.ceil(Array.from(text).length / 4),
});

const { indexFile, indexVaultSync, populateMissingLinks, resetIndexingState, resolveWikilinks } =
  await import('./helpers/owned-indexer.js');

function writeNote(name: string, content: string): string {
  const file = path.join(vaultDir, name);
  writeFileSync(file, content);
  return file;
}

function outgoing(fromPath: string): string[] {
  return (
    getDb()
      .prepare('SELECT to_path FROM links WHERE from_path = ? ORDER BY to_path')
      .all(fromPath) as {
      to_path: string;
    }[]
  ).map((row) => row.to_path);
}

// Count executions, not prepared statements: a prepared catalog can be reused but
// running it once per source note still repeats the expensive full-table scan.
async function countCatalogExecutions(operation: () => Promise<void>): Promise<number> {
  const db = getDb();
  const prepare = db.prepare.bind(db);
  let executions = 0;
  const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (sql === 'SELECT path, title, aliases FROM notes') {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, 'all').mockImplementation((...parameters: unknown[]) => {
        executions++;
        return all(...parameters);
      });
    }
    return statement;
  });
  try {
    await operation();
  } finally {
    spy.mockRestore();
  }
  return executions;
}

describe('final wiki-link repair catalog', () => {
  beforeEach(() => {
    closeDb();
    for (const name of readdirSync(vaultDir))
      rmSync(path.join(vaultDir, name), { recursive: true });
    wipeDatabaseFiles();
    openDb();
    initVecTable(4);
    resetIndexingState();
  });

  afterAll(() => {
    closeDb();
    rmSync(vaultDir, { recursive: true, force: true });
  });

  it('repairs forward references in a no-op reindex using one catalog execution', async () => {
    const sources = ['alpha', 'beta', 'gamma'];
    for (const name of sources) {
      assert.equal(
        await indexFile(writeNote(`${name}.md`, `[[target]] from ${name}`), 512),
        'indexed',
      );
      assert.deepEqual(outgoing(`${name}.md`), []);
    }
    assert.equal(await indexFile(writeNote('target.md', '# Target'), 512), 'indexed');

    const catalogExecutions = await countCatalogExecutions(async () => {
      const result = await indexVaultSync();
      assert.equal(result.indexed, 0);
      assert.equal(result.skipped, 4);
      assert.deepEqual(result.errors, []);
    });

    assert.equal(catalogExecutions, 1);
    for (const name of sources) assert.deepEqual(outgoing(`${name}.md`), ['target.md']);
  });

  it('does not load the wiki catalog while indexing notes without wiki links', async () => {
    const executions = await countCatalogExecutions(async () => {
      assert.equal(await indexFile(writeNote('plain-new.md', 'Plain new content'), 512), 'indexed');
    });
    assert.equal(executions, 0);
  });

  it('repairs orphaned references on alias changes and skips catalog work on body edits', async () => {
    writeNote('source.md', 'See [[alternate]].');
    writeNote('target.md', 'Old body.');
    await indexVaultSync();
    assert.deepEqual(outgoing('source.md'), []);
    const edit = (body: string) =>
      countCatalogExecutions(async () => {
        assert.equal(await indexFile(writeNote('target.md', body), 512, true), 'indexed');
        await populateMissingLinks();
      });
    assert.equal(await edit('---\naliases: [alternate]\n---\nNew body.'), 1);
    assert.deepEqual(outgoing('source.md'), ['target.md']);
    assert.equal(await edit('---\naliases: [alternate]\n---\nBody edit.'), 0);
    assert.equal(await edit('No aliases now.'), 1);
    assert.deepEqual(outgoing('source.md'), []);
  });

  it('runs no catalog query when a no-op vault contains no wiki links', async () => {
    for (const name of ['plain-a', 'plain-b']) {
      assert.equal(
        await indexFile(writeNote(`${name}.md`, `Plain content for ${name}`), 512),
        'indexed',
      );
    }

    const catalogExecutions = await countCatalogExecutions(async () => {
      const result = await indexVaultSync();
      assert.equal(result.indexed, 0);
      assert.equal(result.skipped, 2);
      assert.deepEqual(result.errors, []);
    });

    assert.equal(catalogExecutions, 0);
    assert.deepEqual(outgoing('plain-a.md'), []);
    assert.deepEqual(outgoing('plain-b.md'), []);
  });

  it('refreshes one-off resolution after title and alias edits, ignoring malformed aliases', async () => {
    assert.equal(await indexFile(writeNote('target.md', '# Target'), 512), 'indexed');
    assert.deepEqual(resolveWikilinks('[[new title]] [[new alias]]', 'source.md'), []);

    getDb()
      .prepare('UPDATE notes SET title = ?, aliases = ? WHERE path = ?')
      .run('New Title', '{invalid JSON', 'target.md');
    assert.deepEqual(resolveWikilinks('[[new title]]', 'source.md'), ['target.md']);
    assert.deepEqual(resolveWikilinks('[[new alias]]', 'source.md'), []);

    getDb()
      .prepare('UPDATE notes SET title = ?, aliases = ? WHERE path = ?')
      .run('Changed Title', '["new alias"]', 'target.md');
    assert.deepEqual(resolveWikilinks('[[new title]]', 'source.md'), []);
    assert.deepEqual(resolveWikilinks('[[new alias]]', 'source.md'), ['target.md']);
    assert.deepEqual(resolveWikilinks('[[changed title]]', 'source.md'), ['target.md']);
  });

  it.each([false, true])(
    'resolves duplicate paths independently of insertion order (reverse=%s)',
    (reverse) => {
      const files = [
        'A/Twin.md',
        'B/Twin.md',
        'A/Deep/Sub.md',
        'B/Deep/Sub.md',
        'Root.md',
        'B/Root.md',
        'A/Far.md',
        'Longer/Far.md',
        'B/Deep/Child.md',
        'b/Child.md',
        'A/Child.md',
        'B/École.md'.normalize('NFD'),
        'A/École.md'.normalize('NFD'),
      ];
      for (const file of reverse ? files.reverse() : files) {
        upsertNote({
          path: file,
          title: path.basename(file, '.md'),
          tags: [],
          content: '',
          mtime: 1,
          hash: file,
          chunks: [],
        });
      }

      for (const [from, target, expected] of [
        ['B/source.md', 'Twin', 'B/Twin.md'],
        ['B/source.md', 'tWiN.MD#heading|text', 'B/Twin.md'],
        ['B/source.md', 'Root', 'Root.md'],
        ['B/source.md', './Root', 'B/Root.md'],
        ['B/source.md', '/Root', 'Root.md'],
        ['B/source.md', 'A/Twin', 'A/Twin.md'],
        ['B/source.md', '../A/Twin', 'A/Twin.md'],
        ['B/source.md', 'deep/sub', 'B/Deep/Sub.md'],
        ['B/source.md', 'Child', 'B/Deep/Child.md'],
        ['B/Deep/source.md', 'Twin', 'B/Twin.md'],
        ['B/source.md', 'École\\|Label', 'B/École.md'.normalize('NFD')],
        ['C/source.md', 'Twin', 'A/Twin.md'],
        ['C/source.md', 'Far', 'A/Far.md'],
        ['C/source.md', 'Deep/Sub', 'A/Deep/Sub.md'],
      ] as const) {
        assert.deepEqual(
          resolveWikilinks('[[' + target + ']]', from),
          [expected],
          from + ' ' + target,
        );
      }
    },
  );

  it('prefers the exact spelling of a local file when names differ only by case', () => {
    for (const file of ['B/TWIN.md', 'B/Twin.md']) {
      upsertNote({
        path: file,
        title: 'Twin',
        tags: [],
        content: '',
        mtime: 1,
        hash: file,
        chunks: [],
      });
    }
    assert.deepEqual(resolveWikilinks('[[Twin]]', 'B/source.md'), ['B/Twin.md']);
    assert.deepEqual(resolveWikilinks('[[Twin]]', 'B/Twin.md'), []);
  });

  it('never redirects a self link or a missing explicit path to another matching basename', () => {
    for (const file of ['A/Twin.md', 'B/Twin.md']) {
      upsertNote({
        path: file,
        title: 'Twin',
        aliases: ['Missing/Twin'],
        tags: [],
        content: '',
        mtime: 1,
        hash: file,
        chunks: [],
      });
    }
    assert.deepEqual(
      resolveWikilinks('[[Missing/Twin]] [[./Twin]] [[/Twin]] [[../../A/Twin]]', 'C/source.md'),
      [],
    );
    assert.deepEqual(resolveWikilinks('[[Twin]] [[B/Twin]] [[./Twin]]', 'B/Twin.md'), []);
    assert.deepEqual(resolveWikilinks('[[Twin]] [[../A/Twin]] [[A/Twin]]', 'B/Twin.md'), [
      'A/Twin.md',
    ]);
  });

  it('keeps the first duplicate alias winner and last duplicate title winner', () => {
    for (const note of [
      { path: 'first.md', aliases: ['shared alias'] },
      { path: 'second.md', aliases: ['shared alias'] },
    ]) {
      upsertNote({
        ...note,
        title: 'Shared Title',
        tags: [],
        content: '',
        mtime: 1,
        hash: note.path,
        chunks: [],
      });
    }

    assert.deepEqual(resolveWikilinks('[[shared alias]]', 'source.md'), ['first.md']);
    assert.deepEqual(resolveWikilinks('[[shared title]]', 'source.md'), ['second.md']);
  });
});
