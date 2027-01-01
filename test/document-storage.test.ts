import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, it, vi } from 'vitest';
const vault = mkdtempSync(path.join(tmpdir(), 'ohs-derived-'));
vi.stubEnv('OBSIDIAN_VAULT_PATH', vault);
vi.stubEnv('OBSIDIAN_RESPECT_GITIGNORE', 'false');
vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:1/v1');
vi.stubEnv('OPENAI_EMBEDDING_MODEL', 'test-model');
const model = await import('../src/inference/embedder.js');
vi.spyOn(model, 'getContextLength').mockResolvedValue(512);
vi.spyOn(model, 'getEmbeddingDim').mockResolvedValue(4);
vi.spyOn(model, 'getDocumentTokenPolicy').mockResolvedValue({
  limit: 512,
  count: (s) => Math.ceil(s.length / 4),
});
const embed = vi
  .spyOn(model, 'embedDetailed')
  .mockImplementation((texts) =>
    Promise.resolve(
      texts.map(() => ({ ok: true as const, embedding: new Float32Array([1, 0, 0, 0]) })),
    ),
  );
const storage = await import('../src/storage/db.js');
const { createIndexService } = await import('../src/indexing/index-service.js');
const { search } = await import('../src/search/searcher.js');
const service = createIndexService();
afterAll(async () => {
  await service.close();
  storage.closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(vault, { recursive: true, force: true });
});

it('never commits bodies or chunk copies, including during replacement and failed rebuild', async () => {
  storage.openDb();
  const file = path.join(vault, 'long.md');
  const marker = 'This distinctly punctuated passage! should never persist in any stored body. ';
  const body = '# ' + marker.repeat(30) + '\n[[\n' + marker.repeat(200) + '\n]]\n';
  writeFileSync(file, body + 'firstneedle');
  function audit() {
    const db = storage.getDb();
    const tables = db
      .prepare("select name,sql from main.sqlite_schema where type='table'")
      .all() as { name: string; sql: string }[];
    for (const { name, sql } of tables) {
      assert.ok(!name.startsWith('index_rebuild'));
      if (name === 'notes' || name === 'chunks')
        assert.doesNotMatch(sql, /\b(content|text)\s+TEXT\b/i);
      if (name === 'notes_fts_bm25') assert.match(sql, /contentless_delete\s*=\s*1/);
      if (sql.startsWith('CREATE VIRTUAL')) continue;
      for (const row of db
        .prepare('select * from "' + name.replaceAll('"', '""') + '"')
        .iterate() as Iterable<Record<string, unknown>>) {
        for (const value of Object.values(row)) {
          const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
          assert.ok(!text.includes(marker.repeat(5)), name);
        }
      }
    }
  }
  assert.equal((await service.reindex()).indexed, 1);
  audit();
  assert.equal((await search('firstneedle', { mode: 'fulltext' })).length, 1);
  writeFileSync(file, body + 'secondneedle');
  assert.equal((await service.reindex({ path: 'long.md', force: true })).indexed, 1);
  audit();
  assert.deepEqual(await search('firstneedle', { mode: 'fulltext' }), []);
  embed.mockRejectedValueOnce(new Error('fixture offline'));
  await assert.rejects(service.reindex({ force: true }), /fixture offline/);
  audit();
  storage.closeDb();
  storage.openDb();
  audit();
  assert.equal((await search('secondneedle', { mode: 'fulltext' })).length, 1);
  assert.equal((await service.reindex({ force: true })).indexed, 1);
  audit();
});
