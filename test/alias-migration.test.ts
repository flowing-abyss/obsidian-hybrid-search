import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, it } from 'vitest';

const vaultDir = mkdtempSync(path.join(tmpdir(), 'ohs-alias-migration-'));
process.env.OBSIDIAN_VAULT_PATH = vaultDir;

const legacyDbPath = path.join(vaultDir, '.obsidian-hybrid-search.db');
const legacyDb = new Database(legacyDbPath);
legacyDb.exec(`
  CREATE TABLE notes (
    id      INTEGER PRIMARY KEY,
    path    TEXT UNIQUE NOT NULL,
    title   TEXT,
    tags    TEXT,
    content TEXT,
    mtime   REAL,
    hash    TEXT,
    aliases TEXT
  );
`);
legacyDb
  .prepare(
    'INSERT INTO notes (path, title, tags, content, mtime, hash, aliases) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  .run(
    'legacy-alias.md',
    'Legacy Alias Note',
    '[]',
    'This note existed before the alias lookup migration.',
    Date.now(),
    'legacy-hash',
    JSON.stringify(['ЗК', 'Legacy Alias']),
  );
legacyDb.close();

const { openDb, getDb, wipeDatabaseFiles } = await import('./helpers/owned-storage.js');
const { search } = await import('../src/search/searcher.js');

afterAll(() => {
  wipeDatabaseFiles();
  rmSync(vaultDir, { recursive: true, force: true });
});

it('rebuilds aliases from Markdown only on full CLI --force even without settings or ownership', async () => {
  writeFileSync(
    path.join(vaultDir, 'legacy-alias.md'),
    `---
title: Legacy Alias Note
aliases: [ЗК, Legacy Alias]
---
Freshly edited Markdown now supersedes the older database body.
`,
  );
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify(
        request.method === 'GET'
          ? { context_length: 512 }
          : { data: [{ index: 0, embedding: [1, 0] }] },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const cli = (...args: string[]) =>
      promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
        timeout: 15000,
        env: {
          ...process.env,
          OPENAI_API_KEY: '',
          OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
          OPENAI_EMBEDDING_MODEL: 'alias-test',
        },
      });
    const before = readFileSync(legacyDbPath);
    for (const args of [
      ['search', 'зк', '--mode', 'title'],
      ['reindex'],
      ['reindex', 'legacy-alias.md', '--force'],
      ['reindex', '--force', '--errors'],
    ]) {
      await assert.rejects(cli(...args), { code: 1, stderr: /ohs reindex --force/ });
      assert.deepEqual(readFileSync(legacyDbPath), before);
    }
    await cli('reindex', '--force');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  openDb();
  assert.equal(
    getDb()
      .prepare("SELECT count(*) FROM notes_fts_bm25 WHERE notes_fts_bm25 MATCH 'freshly'")
      .pluck()
      .get(),
    1,
  );
  const rows = getDb()
    .prepare('SELECT alias, alias_norm FROM note_aliases ORDER BY alias')
    .all() as Array<{ alias: string; alias_norm: string }>;

  assert.deepEqual(rows, [
    { alias: 'Legacy Alias', alias_norm: 'legacy alias' },
    { alias: 'ЗК', alias_norm: 'зк' },
  ]);
  const results = await search('зк', { mode: 'title', limit: 5 });
  assert.equal(results[0]?.path, 'legacy-alias.md');
});
