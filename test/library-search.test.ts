import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, it, vi } from 'vitest';
import { parsePublication } from '../src/content/publication.js';
import { makePdf } from './helpers/pdf.js';
const vault = mkdtempSync(path.join(tmpdir(), 'ohs-library-'));
vi.stubEnv('OBSIDIAN_VAULT_PATH', vault);
vi.stubEnv('OBSIDIAN_IGNORE_PATTERNS', '');
vi.stubEnv('OPENAI_API_KEY', '');
const db = await import('./helpers/owned-storage.js');
const embedder = await import('../src/inference/embedder.js');
const { createIndexService } = await import('../src/indexing/index-service.js');
const { search } = await import('../src/search/searcher.js');
const { pdfCoverage } = await import('../src/storage/pdf-queries.js');
let service: ReturnType<typeof createIndexService>;
beforeEach(() => {
  mkdirSync(vault, { recursive: true });
  db.openDb();
  db.initVecTable(4);
  vi.spyOn(embedder, 'activeModelName').mockReturnValue('library-model');
  vi.spyOn(embedder, 'getEmbeddingDim').mockResolvedValue(4);
  vi.spyOn(embedder, 'getContextLength').mockResolvedValue(512);
  vi.spyOn(embedder, 'getDocumentTokenPolicy').mockResolvedValue({
    limit: 508,
    count: (t) => t.length / 4,
  });
  vi.spyOn(embedder, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
  vi.spyOn(embedder, 'embedDetailed').mockImplementation((texts) =>
    Promise.resolve(
      texts.map(() => ({ ok: true as const, embedding: new Float32Array([1, 0, 0, 0]) })),
    ),
  );
  service = createIndexService();
});
afterAll(() => vi.unstubAllEnvs());
afterEach(async () => {
  await service.close();
  db.closeDb();
  vi.restoreAllMocks();
  rmSync(vault, { recursive: true, force: true });
});
const phrase = 'бирюзовый маяк';
const text = 'Видели ' + phrase + ' на западе.\n\n🧭 Вечером вновь виден ' + phrase + ' у пирса.';
it('addresses both literal occurrences in a verified UTF-16 projection and fails closed on changes', async () => {
  const within = 'Маяк.txt';
  writeFileSync(path.join(vault, within), text);
  writeFileSync(path.join(vault, 'Маяк.md'), text);
  const res = await service.reindex({ force: true });
  assert.equal(res.indexed, 2);
  const mode = 'fulltext' as const;
  const options = { within, mode, occurrences: true };
  const rows = await search(phrase, options);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((x) => x.passage?.start),
    [text.indexOf(phrase), text.lastIndexOf(phrase)],
  );
  assert.equal(
    (await search(phrase, { ...options, offset: 1, limit: 1 }))[0]?.passage?.start,
    text.lastIndexOf(phrase),
  );
  const version = rows[1]!.passage!.version;
  const read = { ...options, window: { section: 0, start: 0, length: 2000, version } };
  assert.equal((await search(phrase, read))[0]!.snippet, text);
  assert.equal((await search(phrase, { mode, ext: 'txt', limit: 1 }))[0]?.path, within);
  assert.equal((await search(phrase, { mode, documents: false })).length, 1);
  assert.equal((await search(phrase, { mode })).length, 2);
  assert.equal(pdfCoverage().pdf, undefined);
  await assert.rejects(search(phrase, { ...options, within: '../Маяк.txt' }));
  writeFileSync(path.join(vault, within), 'Replaced.');
  await assert.rejects(search(phrase, read));
  await service.reindex();
  await assert.rejects(search(phrase, read));
});
it('keeps individual hits on the same PDF page accessible in batches', async () => {
  const within = 'book.pdf';
  writeFileSync(
    path.join(vault, within),
    makePdf('Compass over a red sea. Compass by the quay.', 'Compass near bridge.'),
  );
  await service.reindex();
  const opts = { within, mode: 'fulltext' as const, occurrences: true };
  const rows = await search('Compass', opts);
  assert.deepEqual(
    rows.map((x) => x.page),
    [1, 1, 2],
  );
  assert.equal(new Set(rows.map((r) => r.passage?.version)).size, 1);
  assert.notEqual(rows[0]?.passage?.start, rows[1]?.passage?.start);
  assert.equal((await search('Compass', { ...opts, offset: 2, limit: 1 }))[0]?.page, 2);
});
it('isolates malformed publications and leaves script text out of every search', async () => {
  writeFileSync(path.join(vault, 'bad.docx'), 'invalid');
  writeFileSync(
    path.join(vault, 'ok.HTM'),
    '<html><body><p>Harborpoint north</p><script>NEVERSCRIPT</script></body></html>',
  );
  const report = await service.reindex({ force: true });
  assert.equal(report.indexed, 1);
  assert.equal(report.errors[0]?.path, 'bad.docx');
  assert.equal((await search('Harborpoint', { mode: 'fulltext' }))[0]?.path, 'ok.HTM');
  assert.equal((await search('NEVERSCRIPT', { mode: 'fulltext' })).length, 0);
});

it('keeps the semantic snippet on the selected sentence, even in a long paragraph', async () => {
  const within = 'study.txt';
  const introduction = 'A question about measurements. '.repeat(11);
  const expected = 'The investigators compared genetic variants across the whole population.';
  writeFileSync(path.join(vault, within), introduction + expected);
  await service.reindex();
  const [hit] = await search('variants in a population', { within, mode: 'semantic' });
  assert.equal(hit?.passage?.kind, 'semantic');
  assert.equal(hit?.passage?.exact, expected);
  assert.equal(hit?.snippet, expected);
});

it('refuses remote publication indexing until the publication consent is given separately', async () => {
  const file = 'Private.txt';
  writeFileSync(path.join(vault, file), 'This is an isolated source.');
  vi.spyOn(embedder, 'useRemoteEmbeddings').mockReturnValue(true);
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  vi.stubEnv('OBSIDIAN_DOCUMENTS_REMOTE', 'false');
  const report = await service.reindex({ force: true });
  assert.equal(report.errors[0]?.path, file);
  assert.match(report.errors[0].error, /OBSIDIAN_DOCUMENTS_REMOTE/);
  assert.equal(vi.mocked(embedder.embedDetailed).mock.calls.length, 0);
  vi.stubEnv('OBSIDIAN_DOCUMENTS_REMOTE', 'true');
  const retry = await service.reindex({ path: file, force: true });
  assert.equal(retry.indexed, 1);
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', undefined);
  vi.stubEnv('OBSIDIAN_DOCUMENTS_REMOTE', undefined);
});
it('recovers after cancelling a worker and never splits a surrogate pair at a window edge', async () => {
  const controller = new AbortController();
  const job = parsePublication(Buffer.from('test'), 'txt', controller.signal);
  controller.abort();
  await assert.rejects(job);
  const within = 'Heading.txt';
  writeFileSync(path.join(vault, within), 'A🧭BC needle');
  await service.reindex();
  const opts = { within, mode: 'fulltext' as const };
  const [hit] = await search('needle', opts);
  const window = { section: 0, start: 2, length: 3, version: hit!.passage!.version };
  const [range] = await search('needle', { ...opts, window });
  assert.equal(range!.window!.start, 1);
  assert.equal(range!.snippet, '🧭B');
  assert.equal(
    (await search('needle', { ...opts, window: { ...window, start: 0, length: 2 } }))[0]!.snippet,
    'A',
  );
  await assert.rejects(search('needle', { ...opts, window: { ...window, start: 100 } }));
  await assert.rejects(search('needle', { window }));
  await assert.rejects(search('needle', { ...opts, documents: false }));
});

it('reuses unchanged chapter embeddings while invalidating the whole previous preview', async () => {
  const within = 'Книга.fb2';
  const save = (color: string) =>
    writeFileSync(
      path.join(vault, within),
      '<FictionBook><body><section><p>A lighthouse above the quiet harbor. The keeper lights a lamp every night.</p></section>' +
        '<section><p>Another lighthouse across the ocean shines a ' +
        color +
        ' beam through the night.</p></section></body></FictionBook>',
    );
  save('green');
  await service.reindex();
  const options = { within, mode: 'fulltext' as const, occurrences: true };
  const hits = await search('lighthouse', options);
  assert.deepEqual(
    hits.map((hit) => hit.passage?.source),
    ['/body[1]/*[1]', '/body[1]/*[2]'],
  );
  const version = hits[0]!.passage!.version;
  assert.equal(hits[1]?.passage?.version, version);
  const window = { section: 1, start: 0, length: 256, version };
  assert.match((await search('lighthouse', { ...options, window }))[0]!.snippet, /green/);
  const embedded = vi.mocked(embedder.embedDetailed);
  embedded.mockClear();
  save('crimson');
  await service.reindex();
  assert.equal(embedded.mock.calls.flatMap(([input]) => input).length, 1);
  await assert.rejects(search('lighthouse', { ...options, window: { ...window, section: 0 } }));
  const next = await search('lighthouse', options);
  assert.notEqual(next[0]?.passage?.version, version);
  assert.match(next[1]!.snippet, /crimson/);
});
