import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, it, vi } from 'vitest';
import { parseContentIgnorePatterns, projectContent } from '../src/content/content-ignore.js';

const vault = mkdtempSync(path.join(tmpdir(), 'ohs-documents-'));
vi.stubEnv('OBSIDIAN_VAULT_PATH', vault);
vi.stubEnv('OBSIDIAN_RESPECT_GITIGNORE', 'false');
vi.stubEnv('OPENAI_BASE_URL', 'http://127.0.0.1:1/v1');
vi.stubEnv('OPENAI_EMBEDDING_MODEL', 'page-fixture');
const model = await import('../src/inference/embedder.js');
vi.spyOn(model, 'getContextLength').mockResolvedValue(512);
vi.spyOn(model, 'getDocumentTokenPolicy').mockResolvedValue({
  limit: 512,
  count: (text) => text.length,
});
const embed = vi
  .spyOn(model, 'embedDetailed')
  .mockImplementation((texts) =>
    Promise.resolve(
      texts.map(() => ({ ok: true as const, embedding: new Float32Array([1, 0, 0, 0]) })),
    ),
  );
const storage = await import('./helpers/owned-storage.js');
const { indexFile } = await import('../src/indexing/indexer.js');
const { readNotes, search } = await import('../src/search/searcher.js');

beforeEach(() => {
  storage.wipeDatabaseFiles();
  storage.openDb();
  storage.initVecTable(4);
  embed.mockClear();
});
afterAll(() => {
  storage.closeDb();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(vault, { recursive: true, force: true });
});

it('publishes the healthy part of a first or forced rebuild and allows repairing a broken PDF', async () => {
  const { rebuildIndex } = await import('../src/indexing/rebuild.js');
  const { getIndexFailures, getNotesNeedingRepair } = await import('../src/storage/db.js');
  const { makePdf } = await import('./helpers/pdf.js');
  const previous = process.env.OBSIDIAN_PDF_REMOTE;
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  const dimension = vi.spyOn(model, 'getEmbeddingDim').mockResolvedValue(4);
  const good = path.join(vault, 'Healthy.md'),
    bad = path.join(vault, 'Damaged.pdf');
  writeFileSync(good, 'Healthy teahouse note contains an important phrase.');
  writeFileSync(bad, 'broken');
  try {
    await storage.withTestIndexRun(async (run) => {
      for (const reason of ['content-policy', 'force'] as const) {
        const result = await rebuildIndex(
          { ...run, chunkPolicy: { chunkTokens: 512, contextLength: 512 } },
          512,
          { reason },
        );
        assert.equal(result.indexed, 1);
        assert.equal(result.errors[0]?.path, 'Damaged.pdf');
        assert.deepEqual(getNotesNeedingRepair(), ['Damaged.pdf']);
        assert.deepEqual(
          getIndexFailures().map((e) => e.path),
          ['Damaged.pdf'],
        );
        assert.equal((await search('teahouse', { mode: 'fulltext' }))[0]?.path, 'Healthy.md');
      }
      writeFileSync(bad, makePdf('The repaired, searchable document.'));
      assert.equal(await indexFile(run, bad, 512, true), 'indexed');
      assert.deepEqual(getNotesNeedingRepair(), []);
    });
  } finally {
    dimension.mockRestore();
    rmSync(good);
    rmSync(bad);
    vi.stubEnv('OBSIDIAN_PDF_REMOTE', previous);
  }
});

it('indexes a CRLF Markdown projection and reads the current unprojected body', async () => {
  const name = 'café.md'.normalize('NFD');
  const body =
    '# Детали\r\nСведения о кольцах %%скрыто%% планеты видны здесь. Достаточно длинная фраза.';
  const file = path.join(vault, name);
  writeFileSync(file, '---\r\ntitle: Орбита\r\naliases: [Сатурн]\r\n---\r\n' + body);
  const patterns = parseContentIgnorePatterns('/%%.*?%%/g');
  await storage.withTestIndexRun(async (owner) => {
    const run = {
      ...owner,
      contentFilter: {
        signature: 'filtered',
        project: (text: string) => Promise.resolve(projectContent(text, patterns)),
        close: () => Promise.resolve(),
      },
    };
    assert.equal(await indexFile(run, file, 512), 'indexed');
    assert.equal(await indexFile(run, file, 512), 'skipped');
  });
  assert.equal(embed.mock.calls.length, 1);
  assert.deepEqual(embed.mock.calls[0]?.slice(0, 2), [
    ['Орбита\n' + body.replace('%%скрыто%%', ' ')],
    'document',
  ]);
  const [result] = await search('планеты', { mode: 'fulltext', anchors: true });
  assert.ok(result);
  assert.equal(result.path, name);
  assert.deepEqual(result.aliases, ['Сатурн']);
  assert.equal(result.previewAnchors?.[0]?.charEnd, body.length);
  assert.equal(result.previewAnchors?.[0]?.matchStart, body.indexOf('планеты'));
  assert.match(result.snippet, /планеты/);
  assert.ok(!JSON.stringify(result).includes('скрыто'));
  assert.deepEqual(await search('скрыто', { mode: 'fulltext' }), []);
  const [read] = readNotes([name]);
  assert.ok(read?.found);
  assert.equal(read.content, body);
});

it('uses the extractor’s segmentation and keeps page addresses through model retries', async () => {
  const { prepareDocument } = await import('../src/indexing/document.js');
  const pages = [
    'both pages repeat.',
    'both pages repeat. An unmistakable uniqueword on the last page.',
  ];
  const text = pages.join('\n');
  const start = pages[0]!.length + 1;
  embed.mockImplementationOnce((texts) =>
    Promise.resolve(
      texts.map((_, i) =>
        i === 1
          ? { ok: false as const, kind: 'input_too_long' as const, message: 'limit' }
          : { ok: true as const, embedding: new Float32Array([1, 0, 0, 0]) },
      ),
    ),
  );
  await storage.withTestIndexRun(async (run) => {
    const note = await prepareDocument(
      run,
      {
        path: 'book',
        version: 'edition-1',
        mtime: 1,
        extract: () => ({
          title: 'Book',
          text,
          segments: [
            { start: 0, end: start - 1, page: 1 },
            { start, end: text.length, page: 2 },
          ],
        }),
      },
      512,
    );
    assert.ok(note.chunks.length > 2);
    assert.equal(note.chunks[0]?.page, 1);
    for (const chunk of note.chunks.slice(1)) {
      assert.equal(chunk.page, 2);
      assert.equal(chunk.charStart, undefined);
      assert.ok(chunk.embedding);
    }
    assert.equal(
      note.chunks
        .slice(1)
        .map((c) => c.text)
        .join(''),
      pages[1],
    );
  });
});

it('uses a bounded indexed preview, never current text or stale anchors after replacement', async () => {
  const name = 'stale.md',
    file = path.join(vault, name);
  const original = 'oldneedle ' + 'Measured original words. '.repeat(60) + 'lastmarker';
  writeFileSync(file, original);
  await storage.withTestIndexRun(async (run) => {
    assert.equal(await indexFile(run, file, 512), 'indexed');
  });
  const options = { mode: 'fulltext' as const, anchors: true, snippetLength: 9999 };
  const [hit] = await search('oldneedle', options);
  assert.ok(hit?.previewAnchors?.length);
  assert.match(hit.snippet, /lastmarker/);
  writeFileSync(file, original.replace('oldneedle', 'newneedle'));
  const [stale] = await search('oldneedle', options);
  assert.equal(stale?.score, hit.score);
  assert.equal(stale.snippet, original.slice(0, 300).trim());
  assert.equal(stale.previewAnchors, undefined);
  assert.ok(!JSON.stringify(stale).includes('newneedle'));
  rmSync(file);
  storage.closeDb();
  storage.openDb();
  assert.equal((await search('oldneedle', options))[0]?.snippet, stale.snippet);
  mkdirSync(file);
  assert.throws(() => readNotes([name]), /EISDIR/);
  assert.equal((await search('oldneedle', options))[0]?.snippet, stale.snippet);
  rmSync(file, { recursive: true });
  writeFileSync(file, original);
  assert.deepEqual((await search('oldneedle', options))[0], hit);
});

it('publishes, retrieves and replaces paged sources, keeping the last edition on extraction failure', async () => {
  const { preparePublication, publishDocument } = await import('../src/indexing/indexer.js');
  const { searchBm25 } = await import('../src/search/searcher.js');
  const { withDocumentReads } = await import('../src/storage/document-text.js');
  const first = 'same repeated phrase. ' + 'ordinary words. '.repeat(30);
  const region = [10, 20, 90, 120] as const;
  const extract = (word: string) => {
    const second = 'same repeated phrase. ' + word + ' in the second paragraph.';
    const text = first + '\n' + second;
    return {
      title: 'Book',
      text,
      segments: [
        { start: 0, end: first.length, page: 1 },
        { start: first.length + 1, end: text.length, page: 2, region },
      ],
    };
  };
  const editions = new Map([
    ['one', extract('uniqueone')],
    ['two', extract('uniquetwo')],
  ]);
  function find(word: string) {
    return withDocumentReads(
      () => searchBm25(word, 5, 80, true),
      (id, version) => (id === 'book' ? (editions.get(version)?.text ?? null) : null),
    );
  }
  const fail = () => {
    throw new Error('Extractor unavailable');
  };
  await storage.withTestIndexRun(async (run) => {
    const index = async (version: string, read = () => editions.get(version)!) => {
      const prepared = await preparePublication(
        run,
        { path: 'book', version, mtime: 1, extract: read },
        512,
      );
      publishDocument(run, prepared);
    };
    await index('one');
    const [hit] = find('uniqueone');
    assert.ok(hit && hit.score > 0);
    assert.match(hit.snippet, /uniqueone/);
    assert.deepEqual(hit.location, {
      page: 2,
      region,
      fragment: 'same repeated phrase. uniqueone in the second paragraph.',
    });
    assert.equal(find('repeated')[0]?.location?.page, 1);
    const [combined] = find('repeated uniqueone');
    assert.match(combined!.snippet, /uniqueone/);
    assert.deepEqual(combined?.location, hit.location);
    await assert.rejects(index('two', fail), /Extractor unavailable/);
    assert.deepEqual(find('uniqueone'), [hit]);
    assert.deepEqual(find('uniquetwo'), []);
    assert.equal(storage.getNoteByPath('book')?.hash, 'one');
    await index('two', () => {
      try {
        return fail();
      } catch {
        return editions.get('two')!;
      }
    });
    assert.deepEqual(find('uniqueone'), []);
    assert.equal(storage.getNoteByPath('book')?.hash, 'two');
    const prepared = await preparePublication(
      run,
      { path: 'book', version: 'one', mtime: 1, extract: () => editions.get('one')! },
      512,
    );
    assert.throws(
      () => publishDocument({ ...run, signal: AbortSignal.abort() }, prepared),
      /abort/i,
    );
  });
  storage.closeDb();
  storage.openDb();
  assert.equal(find('uniquetwo')[0]?.location?.page, 2);
  assert.deepEqual(find('uniqueone'), []);
});

it.each([{ queries: undefined }, { queries: ['fusionneedle', 'text'] }])(
  'opens only final hybrid hits after fusion without reranking (%j)',
  async ({ queries }) => {
    const fs = (await import('node:fs')).default;
    await storage.withTestIndexRun(async (run) => {
      for (let i = 0; i < 24; i++) {
        const file = path.join(vault, `candidate-${i}.md`);
        writeFileSync(file, 'fusionneedle and text for ' + i);
        assert.equal(await indexFile(run, file, 512), 'indexed');
      }
    });
    const query = vi.spyOn(model, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
    const reads = vi.spyOn(fs, 'readFileSync');
    try {
      const results = await search('fusionneedle', { limit: 2, anchors: true, queries });
      assert.equal(results.length, 2);
      assert.ok(
        results.every((row) => row.snippet.includes('fusionneedle') && row.previewAnchors?.length),
      );
      assert.deepEqual(
        reads.mock.calls
          .map(([file]) => path.basename(String(file)))
          .filter((name) => name.endsWith('.md'))
          .sort((a, b) => a.localeCompare(b)),
        results.map((row) => row.path).sort((a, b) => a.localeCompare(b)),
      );
    } finally {
      reads.mockRestore();
      query.mockRestore();
    }
  },
);

it('isolates repeated FTS terms by row, including after resetting the scratch index', async () => {
  const { renderMatch } = await import('../src/storage/snippets.js');
  const { digest } = await import('../src/storage/document-text.js');
  for (let i = 0; i < 140; i++) {
    const text = 'word '.repeat(i + 1) + 'distinct' + i + ' samephrase.';
    const result = renderMatch(
      { title: '', aliases: null },
      digest(text),
      text,
      'samephrase',
      '[',
      ']',
      6,
      true,
    );
    assert.equal(result.offset, text.indexOf('samephrase'));
    assert.ok(result.snippet.endsWith('distinct' + i + ' [samephrase].'), result.snippet);
  }
});

it('separates cached hits after reopening another vault at the same database version', async () => {
  const alternate = mkdtempSync(path.join(tmpdir(), 'ohs-second-root-'));
  const versions: number[] = [];
  try {
    for (const [root, name] of [
      [vault, 'first.md'],
      [alternate, 'other.md'],
    ] as const) {
      storage.closeDb();
      vi.stubEnv('OBSIDIAN_VAULT_PATH', root);
      storage.openDb();
      storage.initVecTable(4);
      storage.upsertSearchNote({
        path: name,
        title: 'Shared',
        tags: ['control'],
        mtime: 1,
        hash: name,
        content: name.repeat(100) + ' cacheprobe',
        chunks: [],
      });
      versions.push(storage.getDbVersion());
      assert.equal((await search('Shared', { mode: 'title' }))[0]?.path, name);
      assert.equal((await search('', { tag: 'control' }))[0]?.path, name);
      assert.equal(
        (await search('cacheprobe', { mode: 'fulltext', snippetLength: 0 }))[0]?.path,
        name,
      );
    }
    assert.equal(versions[0], versions[1]);
  } finally {
    storage.closeDb();
    vi.stubEnv('OBSIDIAN_VAULT_PATH', vault);
    rmSync(alternate, { recursive: true, force: true });
  }
});

it('anchors the highlighted occurrence even when the start of the window repeats under a different heading', async () => {
  const prefix = 'identical text before the matching line '.repeat(12);
  const a = '# First\r\n' + prefix + 'repeated line\r\n';
  const b = '# Second\r\n' + prefix + 'repeated uniquehit near the very end\r\n';
  const text = a + b;
  storage.upsertSearchNote({
    path: 'repeats.md',
    title: 'Headings',
    tags: [],
    mtime: 1,
    hash: 'seed',
    content: text,
    chunks: [
      {
        embedding: null,
        text: a,
        start: 0,
        end: a.length,
        charStart: 0,
        charEnd: a.length,
        headingPath: '# First',
      },
      {
        embedding: null,
        text: b,
        start: a.length,
        end: text.length,
        charStart: a.length,
        charEnd: text.length,
        headingPath: '# Second',
      },
    ],
  });
  for (const snippetLength of [300, 400, 0]) {
    const [hit] = await search('repeated uniquehit', {
      mode: 'fulltext',
      anchors: true,
      snippetLength,
    });
    if (snippetLength) assert.ok(hit?.snippet.includes('uniquehit'));
    assert.equal(hit?.previewAnchors?.[0]?.headingPath, '# Second');
    assert.equal(hit?.previewAnchors?.[0]?.charStart, a.length);
    assert.equal(hit?.previewAnchors?.[0]?.charEnd, text.length);
  }
});

it('renders successive long-document hits without reinserting the body or re-reading unchanged files', async () => {
  const fs = (await import('node:fs')).default;
  const { getDb } = storage;
  const text =
    'alpha words. '.repeat(22500) +
    '\r\nlastmarker and finalmarker in one paragraph ' +
    'after '.repeat(80);
  storage.upsertSearchNote({
    path: 'long.md',
    title: 'Long',
    tags: [],
    mtime: 1,
    hash: 'seed',
    content: text,
    chunks: [
      { embedding: null, text, start: 0, end: text.length, charStart: 0, charEnd: text.length },
    ],
  });
  const proto = Object.getPrototypeOf(getDb().prepare('SELECT 1')) as {
    run: (...args: unknown[]) => unknown;
  };
  const original = proto.run;
  const bytes: number[] = [];
  const writes = vi.spyOn(proto, 'run').mockImplementation(function (
    this: { source: string },
    ...args: unknown[]
  ) {
    if (/INSERT INTO fragment\s*\(/i.test(this.source)) bytes.push(String(args.at(-1)).length);
    return original.apply(this, args);
  });
  const reads = vi.spyOn(fs, 'readFileSync');
  try {
    const opts = { mode: 'fulltext' as const, anchors: true, snippetLength: 300 };
    for (const word of ['lastmarker', 'finalmarker']) {
      const [hit] = await search(word, opts);
      assert.ok(hit?.previewAnchors?.[0]?.matchText.includes(word));
      assert.ok(hit?.snippet.includes(word));
    }
    assert.equal(bytes.length, 0);
    assert.equal(reads.mock.calls.filter(([file]) => String(file).endsWith('long.md')).length, 1);
    const [fallback] = await search('lastmarker finalmarker', opts);
    assert.ok(fallback?.snippet.includes('finalmarker'));
    assert.equal(bytes[0], text.length);
  } finally {
    writes.mockRestore();
    reads.mockRestore();
  }
});

it.each(['клуб x x клуб x x x x x x', 'ay x x клуб x x x x x x'])(
  'disambiguates repeated windows by token boundaries (%s)',
  async (window) => {
    const first = '# 1\n' + 'x '.repeat(20) + 'z' + window + ' for all\n';
    const second = '# 2\n' + 'x '.repeat(12) + 'end. ' + window + ' other more words';
    const content = first + second;
    storage.upsertSearchNote({
      path: 'tokens.md',
      title: 'Tokens',
      hash: '',
      mtime: 1,
      tags: [],
      content,
      chunks: [
        { text: first, embedding: null, headingPath: '# 1', charStart: 0, charEnd: first.length },
        {
          text: second,
          embedding: null,
          headingPath: '# 2',
          charStart: first.length,
          charEnd: content.length,
        },
      ],
    });
    const options = { mode: 'fulltext' as const, anchors: true, snippetLength: 40 };
    const [hit] = await search('клуб', options);
    assert.equal(hit?.previewAnchors?.[0]?.headingPath, '# 2');
    assert.equal(hit?.previewAnchors?.[0]?.charStart, first.length);
  },
);

it('preserves Unicode limits for title-only and alias-only matches', async () => {
  const options = { mode: 'fulltext' as const, anchors: true };
  const titleOnly = 'a '.repeat(23) + '🌷 title';
  storage.upsertSearchNote({
    path: 'flower.md',
    title: 'Tulip',
    aliases: ['Bright'],
    hash: '',
    mtime: 1,
    tags: [],
    content: titleOnly,
    chunks: [{ text: titleOnly, embedding: null }],
  });
  for (const word of ['Tulip', 'Bright']) {
    const [preview] = await search(word, { ...options, snippetLength: 47 });
    assert.ok(preview?.snippet);
    assert.equal(preview.snippet, Buffer.from(preview.snippet).toString());
  }
});

it('keeps the last semantic preview at score zero and the first model input across reformulations', async () => {
  const a = '# First\nNorthneedle. ' + 'a text about birds for the introduction '.repeat(5) + '\n';
  const b = '# Second\nResult for the last semantic phrase. ' + 'more text. '.repeat(15) + '\n';
  for (const name of ['bird', 'finch'])
    storage.upsertSearchNote({
      path: name + '.md',
      title: name,
      hash: '',
      mtime: 1,
      tags: [],
      content: a + b,
      chunks: [
        {
          text: a,
          embedding: new Float32Array([1, 0, 0, 0]),
          headingPath: '# First',
          charStart: 0,
          charEnd: a.length,
        },
        {
          text: b,
          embedding: new Float32Array([0.5, Math.sqrt(0.75), 0, 0]),
          headingPath: '# Second',
          charStart: a.length,
          charEnd: a.length + b.length,
        },
      ],
    });
  const query = vi
    .spyOn(model, 'embed')
    .mockResolvedValueOnce([new Float32Array([1, 0, 0, 0])])
    .mockResolvedValueOnce([new Float32Array([-1, 0, 0, 0])]);
  const { reranker } = await import('../src/inference/reranker.js');
  const score = vi.spyOn(reranker, 'scoreAll').mockResolvedValue([1, 0]);
  try {
    const [hit] = await search('Northneedle', {
      mode: 'hybrid',
      queries: ['Northneedle', 'Southneedle'],
      rerank: true,
      anchors: true,
      snippetLength: 55,
    });
    assert.equal(hit?.scores.semantic, 0);
    assert.deepEqual(
      hit.previewAnchors?.map((x) => x.headingPath),
      ['# Second', '# First'],
    );
    assert.ok(hit.snippet.includes('last semantic phrase'));
    assert.equal(score.mock.calls[0]?.[1][0]?.chunkText, a);
  } finally {
    query.mockRestore();
    score.mockRestore();
  }
});

it('uses the first visible chunk after blank lines for an alias hit', async () => {
  const opening = 'Embedded files display their content inline in a note.';
  storage.upsertSearchNote({
    path: 'embed.md',
    title: 'Embed',
    aliases: ['Transclusion'],
    hash: '',
    mtime: 1,
    tags: [],
    content: '\r\n' + opening,
    chunks: [{ text: opening, embedding: null, charStart: 2, charEnd: 2 + opening.length }],
  });
  const [hit] = await search('transclusion', { mode: 'fulltext', anchors: true });
  const anchor = hit?.previewAnchors?.[0];
  assert.equal(anchor?.charStart, 2);
  assert.equal(anchor?.charEnd, 2 + opening.length);
});

it.each([false, true])(
  'locates the complete heading when no vector chunk spans the marked term (filtered=%s)',
  async (filtered) => {
    const first =
      '# Files\r\n' + 'Examples for the embedding feature. '.repeat(5) + '\r\n~~~\r\n# Fake\r\n~~~';
    const gap = filtered ? '%%private%%\r\n' : '';
    const heading = '## Embed search results';
    const raw = first + '\r\n\r\n' + gap + heading + '\r\n![[Search]]';
    const name = 'short.md';
    writeFileSync(path.join(vault, name), raw);
    const text = raw.replace('%%private%%', ' ');
    const start = raw.indexOf('%%private%%');
    storage.upsertNote({
      path: name,
      title: 'Files',
      tags: [],
      mtime: 1,
      content: text,
      hash: (await import('../src/storage/document-text.js')).digest(raw),
      parts: filtered ? [[0, start], ' ', [start + '%%private%%'.length, raw.length]] : undefined,
      chunks: [
        {
          text: first,
          embedding: null,
          headingPath: '# Files',
          charStart: 0,
          charEnd: first.length,
        },
      ],
    });
    const [hit] = await search('search', { mode: 'fulltext', anchors: true });
    const anchor = hit?.previewAnchors?.[0];
    assert.equal(anchor?.headingPath, '# Files > ' + heading);
    assert.equal(anchor?.charStart, raw.indexOf(heading));
    assert.equal(anchor?.charEnd, raw.indexOf(heading) + heading.length);
    assert.ok(!JSON.stringify(hit).includes('private'));
  },
);

it('keeps a short semantic passage instead of expanding to the unrelated note opening', async () => {
  const first = 'Unrelated opening. '.repeat(24) + '\r\n\r\n';
  const last = '## Compass\r\n\r\nMagnetic rocks point north even in dense fog.';
  storage.upsertSearchNote({
    path: 'fog.md',
    title: 'Fog',
    hash: '',
    tags: [],
    mtime: 1,
    content: first + last,
    chunks: [
      {
        text: last,
        embedding: new Float32Array([1, 0, 0, 0]),
        headingPath: '## Compass',
        charStart: first.length,
        charEnd: first.length + last.length,
      },
    ],
  });
  const query = vi.spyOn(model, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
  try {
    const [row] = await search('finding my way', { mode: 'semantic', anchors: true });
    assert.ok(row);
    const anchor = row.previewAnchors?.[0];
    assert.equal(anchor?.matchText, 'Magnetic rocks point north even in dense fog.');
    assert.equal(anchor.matchStart, first.length + '## Compass\r\n\r\n'.length);
    assert.ok(row.snippet.includes(anchor.matchText));
    assert.ok(!row.snippet.includes('Unrelated'));
    const [within] = await search('finding my way', { mode: 'semantic', within: 'fog.md' });
    assert.equal(within?.line, 5);
  } finally {
    query.mockRestore();
  }
});

it('uses a literal hit inside a winning semantic chunk without changing its extent or rank', async () => {
  const prefix = '## Report\n\n' + 'Prologue. '.repeat(40) + '\n\n';
  const passage = 'The vessel went ashore near an abandoned lighthouse.';
  const content = prefix + passage;
  storage.upsertSearchNote({
    path: 'launch.md',
    title: 'Launch',
    hash: '',
    tags: [],
    mtime: 1,
    content,
    chunks: [
      {
        text: content,
        embedding: new Float32Array([1, 0, 0, 0]),
        headingPath: '## Report',
        charStart: 0,
        charEnd: content.length,
      },
    ],
  });
  const query = vi.spyOn(model, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
  try {
    const [plain] = await search('lighthouse', { mode: 'hybrid' });
    const [hit] = await search('lighthouse', { mode: 'hybrid', anchors: true });
    assert.equal(hit?.score, plain?.score);
    assert.equal(hit?.previewAnchors?.length, 1);
    const anchor = hit.previewAnchors[0]!;
    assert.equal(anchor.kind, 'semantic');
    assert.equal(anchor.charStart, 0);
    assert.equal(anchor.charEnd, content.length);
    assert.equal(anchor.matchStart, content.indexOf('lighthouse'));
    assert.equal(anchor.matchText, passage);
    assert.ok(hit.snippet.includes(passage));
    assert.ok(!hit.snippet.includes('Prologue'));
  } finally {
    query.mockRestore();
  }
});

it('centers a long Markdown excerpt and anchor on the actual token in both search scopes', async () => {
  const prefix = 'Routine observations '.repeat(30);
  const content = prefix + 'tigershark near the reef. ' + 'Logbook. '.repeat(60);
  storage.upsertSearchNote({
    path: 'ocean.md',
    title: 'Ocean',
    hash: '',
    mtime: 1,
    tags: [],
    content,
    chunks: [{ text: content, embedding: null, charStart: 0, charEnd: content.length }],
  });
  for (const within of [undefined, 'ocean.md']) {
    const [hit] = await search('tigershark', {
      within,
      anchors: true,
      mode: 'fulltext',
      snippetLength: 100,
    });
    const anchor = hit?.previewAnchors?.[0];
    assert.equal(anchor?.matchStart, prefix.length);
    assert.ok(anchor.matchText.includes('tigershark'));
    assert.ok(hit);
    assert.ok(hit.snippet.includes('tigershark'));
    assert.ok(hit.snippet.length <= 100);
  }
});

it('retains the explanatory paragraph under a short heading without the next section', async () => {
  const heading = '## Graph';
  const body = 'A **graph** shows connections. See also [[Graph view]].';
  const section = heading + '\r\n\r\n' + body;
  const content = section + '\r\n\r\n## Hotkey\r\nKeyboard shortcuts.';
  storage.upsertSearchNote({
    path: 'glossary.md',
    title: 'Glossary',
    hash: '',
    tags: [],
    mtime: 1,
    content,
    chunks: [
      {
        text: section,
        headingPath: heading,
        embedding: null,
        charStart: 0,
        charEnd: section.length,
      },
    ],
  });
  const [hit] = await search('graph view', { mode: 'fulltext', anchors: true });
  assert.ok(hit?.snippet.includes(body));
  assert.equal(hit?.snippet.split('## Graph').length, 2);
  assert.ok(!hit?.snippet.includes('Hotkey'));
  const anchor = hit?.previewAnchors?.[0];
  assert.ok(anchor?.matchText.includes('shows connections'));
  assert.equal(anchor?.matchStart, content.indexOf(body));
});

it('keeps nearby text from the same projection after a short matching line', async () => {
  const content = 'Visible planetary text.\n%%hiddenneedle%%';
  storage.upsertSearchNote({
    path: 'planet.md',
    title: 'Planet',
    hash: '',
    tags: [],
    mtime: 1,
    content,
    chunks: [{ text: content, embedding: null, charStart: 0, charEnd: content.length }],
  });
  const [hit] = await search('planetary', { mode: 'fulltext', anchors: true });
  assert.equal(hit?.snippet, content);
  assert.equal(hit?.previewAnchors?.[0]?.matchText, 'Visible planetary text.');
});

it('keeps bounded anchored text valid when a limit falls inside an emoji', async () => {
  const content = 'needle ' + 'x'.repeat(72) + '🌷' + ' ending';
  storage.upsertSearchNote({
    path: 'garden.md',
    title: 'Garden',
    hash: '',
    tags: [],
    mtime: 1,
    content,
    chunks: [{ text: content, embedding: null, charStart: 0, charEnd: content.length }],
  });
  const [hit] = await search('needle', { mode: 'fulltext', anchors: true, snippetLength: 80 });
  const before = content.slice(0, 79);
  assert.equal(hit?.snippet, before);
  assert.equal(hit?.previewAnchors?.[0]?.matchText, before);
});

it('releases large source projections after rendering without rereading them for short previews', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const fs = (await import('node:fs')).default;
  const opening = 'First line of the long book. ' + 'x'.repeat(500);
  const last = 'targetword in a short last section.';
  const text = opening + '\n' + ' '.repeat(1024 * 1024) + '\n' + last;
  const paths = ['long1.md', 'long2.md'];
  for (const name of paths) {
    storage.upsertSearchNote({
      path: name,
      title: name,
      hash: '',
      mtime: 1,
      tags: [],
      content: text,
      chunks: [
        {
          text: last,
          embedding: new Float32Array([1, 0, 0, 0]),
          charStart: text.length - last.length,
          charEnd: text.length,
        },
      ],
    });
  }
  const query = vi.spyOn(model, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
  const reads = vi.spyOn(fs, 'readFileSync');
  const scopes = vi.spyOn(AsyncLocalStorage.prototype, 'run');
  try {
    const rows = await search('targetword', {
      mode: 'semantic',
      limit: 2,
      snippetLength: 400,
      anchors: true,
    });
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.snippet, last);
      assert.equal(row.previewAnchors?.[0]?.charStart, text.length - last.length);
    }
    assert.equal(reads.mock.calls.filter(([file]) => String(file).endsWith('.md')).length, 2);
    const requests = scopes.mock.calls.map(
      ([store]) =>
        store as { cache?: Map<string, unknown>; dependencies?: Map<string, string> } | undefined,
    );
    const request = requests.find((s) => s?.dependencies?.has('long1.md'));
    assert.equal(request?.dependencies?.size, 2);
    assert.equal(request?.cache?.size, 0);
  } finally {
    scopes.mockRestore();
    reads.mockRestore();
    query.mockRestore();
  }
});

it('indexes a real PDF, resolves a short lexical page, reuses unchanged vectors and revokes stale pages', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { scanVault } = await import('../src/indexing/indexer.js');
  const name = 'Кафе́ & one.PDF'.normalize('NFD');
  const file = path.join(vault, name);
  const pages = ['First prologue about rivers and bridges.', 'Quasar', 'Last quasar candidate.'];
  writeFileSync(file, makePdf(...pages));
  assert.ok(scanVault().includes(file));
  await storage.withTestIndexRun(async (run) => {
    const blocked = await indexFile(run, file, 512);
    assert.ok(typeof blocked === 'object' && blocked.error.includes('OBSIDIAN_PDF_REMOTE'));
    vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
    assert.equal(await indexFile(run, file, 512), 'indexed');
    assert.equal(await indexFile(run, file, 512), 'skipped');
    const [result] = await search('quasar', { mode: 'fulltext', anchors: true });
    assert.equal(result?.page, 2);
    assert.deepEqual(result?.pages, [3]);
    assert.match(result.snippet, /Quasar/);
    assert.ok(!JSON.stringify(result).includes('prologue'));
    assert.equal((await search('quasar', { mode: 'fulltext', snippetLength: 0 }))[0]?.page, 2);
    writeFileSync(file, makePdf('Inserted before the original document.', ...pages));
    assert.equal((await search('quasar', { mode: 'fulltext', anchors: true }))[0]?.page, undefined);
    embed.mockClear();
    assert.equal(await indexFile(run, file, 512), 'indexed');
    assert.equal(embed.mock.calls.flatMap((call) => call[0]).length, 1);
    assert.equal((await search('quasar', { mode: 'fulltext' }))[0]?.page, 3);
    writeFileSync(file, 'not a PDF');
    assert.equal(typeof (await indexFile(run, file, 512)), 'object');
    assert.equal((await search('quasar', { mode: 'fulltext' }))[0]?.page, undefined);
  });
  rmSync(file);
});

it('preserves direct links, authentic page reads and the top Markdown hit for a legacy request', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { readDocuments } = await import('../src/search/searcher.js');
  const pdf = 'Study.pdf';
  const note = 'Nearby.md';
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(path.join(vault, pdf), makePdf('Clouds', 'Evidence evidence evidence'));
  writeFileSync(
    path.join(vault, note),
    'See [[Study.pdf#page=2]] or [paper](Study.pdf#page=2). Our own evidence for this dispute.',
  );
  await storage.withTestIndexRun(async (run) => {
    for (const name of [pdf, note])
      assert.equal(await indexFile(run, path.join(vault, name), 512), 'indexed');
  });
  const [page] = await readDocuments([pdf], { page: 2, snippetLength: 8 });
  assert.ok(page?.found);
  assert.equal(page.content, 'Evidence');
  assert.deepEqual(page.backlinks, [note]);
  assert.deepEqual(page.markdownBacklinks, [note]);
  await assert.rejects(readDocuments([pdf], { page: 3 }), /page 3/);
  const hits = await search('evidence', { mode: 'fulltext', limit: 1 });
  assert.equal(hits[0]?.path, pdf);
  assert.equal(
    (await search('evidence', { mode: 'fulltext', limit: 1, pdf: false }))[0]?.path,
    note,
  );
  assert.equal((await search('evidence', { mode: 'fulltext', limit: 1 }))[0]?.page, 2);
});

it('cancels extraction, rejects a bad page, and can retry the same file', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { extractPdf } = await import('../src/content/pdf.js');
  const data = makePdf('Page one', 'Page two');
  const request = new AbortController();
  const running = extractPdf(data, request.signal);
  request.abort();
  await assert.rejects(running, /aborted/i);
  const { signal } = new AbortController();
  await assert.rejects(extractPdf(data, signal, 3), /outside/);
  assert.equal((await extractPdf(data, signal, 2)).pages[0]?.text, 'Page two');
});

it('refreshes all vectors on a forced PDF index even with the same model name', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const file = path.join(vault, 'force.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(
    file,
    makePdf('First passage with more than a few words.', 'Remarkable second passage.'),
  );
  await storage.withTestIndexRun(async (run) => {
    assert.equal(await indexFile(run, file, 512), 'indexed');
    embed.mockClear();
    assert.equal(await indexFile(run, file, 512, true), 'indexed');
    assert.equal(embed.mock.calls.flatMap((call) => call[0]).length, 2);
  });
  rmSync(file);
});

it('separates missing OCR, sparse mixed content and a blank page without external programs', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { pdfDocument } = await import('../src/content/pdf.js');
  const { signal } = new AbortController();
  const original = process.env.PATH;
  try {
    process.env.PATH = '';
    await assert.rejects(pdfDocument(makePdf(null), 'Scan', signal), /Tesseract/);
    const mixed = await pdfDocument(makePdf('A readable page', null, ''), 'Mixed', signal);
    assert.equal(mixed.text.trim(), 'A readable page');
    assert.deepEqual(
      mixed.pdf?.map((p) => !!p.unreadable),
      [false, true, false],
    );
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
});

it('opens a binary once for several verified pages and invalidates on replacement', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { extractPdf } = await import('../src/content/pdf.js');
  const load = vi.fn(() => Promise.resolve(makePdf('One', 'Two')));
  const { signal } = new AbortController();
  for (const [key, n, expected] of [
    ['one', 1, 'One'],
    ['one', 2, 'Two'],
    ['changed', 1, 'One'],
  ] as const) {
    const res = await extractPdf({ key, load }, signal, n, false);
    assert.equal(res.pages[0]?.text, expected);
    assert.equal(res.pages.length, 1);
  }
  assert.equal(load.mock.calls.length, 2);
});

it('checks page-only requests without decoding the page and invalidates after replacement', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { withSearchProfiling, SearchTimingCollector } =
    await import('../src/search/search-profile.js');
  const file = path.join(vault, 'lookup.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(file, makePdf('An introductory page', 'An obsolete passage called solstice.'));
  await storage.withTestIndexRun(async (run) =>
    assert.equal(await indexFile(run, file, 512), 'indexed'),
  );
  const collector = new SearchTimingCollector();
  const lookup = () => search('solstice', { mode: 'fulltext', snippetLength: 0 });
  const [found] = await withSearchProfiling(collector, lookup);
  assert.equal(found?.page, 2);
  assert.equal(found.snippet, '');
  assert.equal(
    collector.summary().find((s) => s.stage === 'pdfPage'),
    undefined,
  );
  assert.match((await search('solstice', { mode: 'fulltext' }))[0]!.snippet, /solstice/);
  writeFileSync(file, makePdf('Replacement'));
  assert.equal((await lookup())[0]?.page, undefined);
  rmSync(file);
});

it('resolves old Markdown references on first PDF discovery and preserves late snippet matches', async () => {
  const { populateMissingLinks, populateMissingMarkdownReferences } =
    await import('../src/indexing/indexer.js');
  const { makePdf } = await import('./helpers/pdf.js');
  const name = 'Café.pdf';
  const file = path.join(vault, name);
  const target = file.normalize('NFD');
  const note = path.join(vault, 'Old.md');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(note, 'See [the article](Café.pdf#page=1).');
  await storage.withTestIndexRun(async (run) => {
    assert.equal(await indexFile(run, note, 512), 'indexed');
    await populateMissingLinks(run);
    await populateMissingMarkdownReferences(run);
    for (let i = 0; i < 2; i++) {
      writeFileSync(file, makePdf('introduction '.repeat(38) + 'solstice'));
      assert.equal(await indexFile(run, target, 512), 'indexed');
      await populateMissingLinks(run);
      const [hit] = await search('solstice', { mode: 'fulltext', snippetLength: 12 });
      assert.deepEqual(hit?.markdownBacklinks, ['Old.md']);
      assert.match(hit.snippet, /solstice/);
      assert.equal(hit?.page, 1);
      rmSync(file);
      await indexFile(run, target, 512);
      assert.deepEqual(await search('solstice', { mode: 'fulltext' }), []);
    }
  });
  rmSync(note);
});

it('keeps the page with a verbatim match and the separate semantic page as an alternative', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const file = path.join(vault, 'Fieldwork.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(
    file,
    makePdf(
      'An unrelated opening about rainfall, clouds and storms.',
      'The eastern fjord displaced our mooring.',
    ),
  );
  await storage.withTestIndexRun(async (run) =>
    assert.equal(await indexFile(run, file, 512), 'indexed'),
  );
  const query = vi.spyOn(model, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
  try {
    const input = 'eastern fjord displaced';
    assert.equal((await search(input, { mode: 'semantic' }))[0]?.page, 1);
    const [hit] = await search(input, { mode: 'hybrid' });
    assert.equal(hit?.page, 2);
    assert.deepEqual(hit?.pages, [1]);
    assert.match(hit.snippet, /eastern fjord displaced/);
    const [semantic] = await search('mooring displaced eastern', { mode: 'hybrid' });
    assert.equal(semantic?.page, 1);
    assert.deepEqual(semantic?.pages, [2]);
    assert.match(semantic.snippet, /unrelated opening/);
  } finally {
    query.mockRestore();
    rmSync(file);
  }
});

it('does not preview an obsolete PDF excerpt in the link graph', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const file = path.join(vault, 'Missing.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(file, makePdf('Obsolete source excerpt. '.repeat(8)));
  await storage.withTestIndexRun(async (run) => {
    assert.equal(await indexFile(run, file, 512), 'indexed');
  });
  rmSync(file);
  const [source] = await search('Missing.pdf', { related: true, snippetLength: 12 });
  assert.equal(source?.snippet, '');
});

it('withdraws a PDF page and excerpt if its file changes while reranking', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { reranker } = await import('../src/inference/reranker.js');
  const file = path.join(vault, 'Obsolete.pdf');
  const other = path.join(vault, 'Another.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(file, makePdf('Old solstice passage.', 'solstice timetable'));
  writeFileSync(other, makePdf('Another solstice passage.'));
  await storage.withTestIndexRun(async (run) => {
    assert.equal(await indexFile(run, file, 512), 'indexed');
    assert.equal(await indexFile(run, other, 512), 'indexed');
  });
  const query = vi.spyOn(model, 'embed').mockResolvedValue([new Float32Array([1, 0, 0, 0])]);
  const score = vi.spyOn(reranker, 'scoreAll').mockImplementationOnce(() => {
    writeFileSync(file, makePdf('Updated schedule.'));
    return Promise.resolve([1, 0]);
  });
  try {
    const results = await search('solstice', { rerank: true, anchors: true });
    assert.equal(score.mock.calls.length, 1);
    const stale = results.find((r) => r.path === 'Obsolete.pdf');
    assert.equal(stale?.snippet, '');
    assert.equal(stale.page, undefined);
    assert.equal(stale.pages, undefined);
    assert.equal(results.find((r) => r.path === 'Another.pdf')?.page, 1);
  } finally {
    score.mockRestore();
    query.mockRestore();
    rmSync(file);
    rmSync(other);
  }
});

it('resolves literal PDF basenames and keeps explicit directories', async () => {
  const { resolveNotePath } = await import('../src/storage/db.js');
  const { makePdf } = await import('./helpers/pdf.js');
  const dir = path.join(vault, 'Library');
  mkdirSync(dir);
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  await storage.withTestIndexRun(async (run) => {
    for (const name of ['A_B.pdf', 'A1B.pdf', '10%.pdf', '100.pdf']) {
      const file = path.join(dir, name);
      writeFileSync(file, makePdf('Source text'));
      assert.equal(await indexFile(run, file, 512), 'indexed');
    }
  });
  assert.equal(resolveNotePath('wrong/A1B.pdf'), undefined);
  assert.equal(resolveNotePath('A%.pdf'), undefined);
  for (const name of ['A_B.pdf', '10%.pdf'])
    assert.deepEqual(resolveNotePath(name), { type: 'resolved', path: 'Library/' + name });
  rmSync(dir, { recursive: true });
});

it('clears the failed edition when the previously indexed PDF is restored', async () => {
  const { getIndexFailures } = await import('../src/storage/db.js');
  const { makePdf } = await import('./helpers/pdf.js');
  const file = path.join(vault, 'Restore.pdf');
  const original = makePdf('The original page contents.');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  await storage.withTestIndexRun(async (run) => {
    writeFileSync(file, original);
    assert.equal(await indexFile(run, file, 512), 'indexed');
    writeFileSync(file, 'Not a PDF');
    assert.equal(typeof (await indexFile(run, file, 512)), 'object');
    assert.equal(getIndexFailures()[0]?.path, 'Restore.pdf');
    writeFileSync(file, original);
    assert.equal(await indexFile(run, file, 512), 'skipped');
    assert.deepEqual(getIndexFailures(), []);
    assert.equal(embed.mock.calls.length, 1);
  });
  rmSync(file);
});

it.runIf(process.platform !== 'win32')(
  'keeps readable pages when Tesseract exits before reading stdin',
  async () => {
    const { makePdf } = await import('./helpers/pdf.js');
    const { pdfDocument } = await import('../src/content/pdf.js');
    const bin = mkdtempSync(path.join(tmpdir(), 'ohs-ocr-'));
    const original = process.env.PATH;
    try {
      writeFileSync(
        path.join(bin, 'tesseract'),
        "#!/bin/sh\necho 'Error opening data file eng.traineddata' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      process.env.PATH = bin;
      const mixed = await pdfDocument(
        makePdf('Readable', null),
        'Mixed',
        new AbortController().signal,
      );
      assert.equal(mixed.text.trim(), 'Readable');
      assert.equal(mixed.pdf?.[1]?.unreadable, true);
    } finally {
      if (original === undefined) delete process.env.PATH;
      else process.env.PATH = original;
      rmSync(bin, { recursive: true, force: true });
    }
  },
);

it('distinguishes an unreadable scan from a white page on an explicit read', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  const { readDocuments } = await import('../src/search/searcher.js');
  const file = path.join(vault, 'Partial.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  writeFileSync(file, makePdf('A readable page', null, ''));
  const original = process.env.PATH;
  try {
    process.env.PATH = '';
    await storage.withTestIndexRun(async (run) => {
      assert.equal(await indexFile(run, file, 512), 'indexed');
    });
    await assert.rejects(readDocuments(['Partial.pdf'], { page: 2 }), /OCR/);
    const [blank] = await readDocuments(['Partial.pdf'], { page: 3 });
    assert.ok(blank?.found);
    assert.equal(blank.content, '');
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    rmSync(file);
  }
});

it('ranks distinct locations in one exact document and restricts format before top K', async () => {
  const { makePdf } = await import('./helpers/pdf.js');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  const within = 'Книги/étude.pdf';
  mkdirSync(path.join(vault, 'Книги'), { recursive: true });
  writeFileSync(
    path.join(vault, within.normalize('NFD')),
    makePdf('ice evidence north', 'cats and dogs', 'south evidence ice'),
  );
  writeFileSync(
    path.join(vault, 'memo.md'),
    '# First\nThe ice evidence was clear.\n\n# Second\n' +
      'A separate passage about the evidence. '.repeat(16),
  );
  await storage.withTestIndexRun(async (run) => {
    for (const file of [within, 'memo.md'])
      assert.equal(await indexFile(run, path.join(vault, file.normalize('NFD')), 512), 'indexed');
  });
  const mode = 'fulltext';
  for (const ext of ['md', 'pdf'] as const)
    assert.ok((await search('evidence', { mode, ext, limit: 1 }))[0]?.path.endsWith('.' + ext));
  const hits = await search('evidence', { mode, within });
  assert.deepEqual(
    hits.map((h) => h.page).sort((a, b) => a! - b!),
    [1, 3],
  );
  assert.ok(
    hits.every((h) => h.path === within.normalize('NFD') && h.snippet.includes('evidence')),
  );
  const notes = await search('evidence', { mode, within: 'memo.md' });
  assert.ok(notes.length >= 2 && notes.every((h) => h.previewAnchors?.[0]));
  for (const file of ['étude.pdf', '../' + within, '', '/memo.md'])
    await assert.rejects(search('evidence', { mode, within: file }));
});

it('indexes a large scan below a selectable header with local WASM, without a PATH or CDN', async () => {
  const { PDFDocument, PDFName, PDFString } = await import('pdf-lib');
  const { PDFiumLibrary } = await import('@hyzyla/pdfium');
  const input = await PDFDocument.create();
  const surface = input.addPage([480, 600]);
  for (const [index, line] of [
    'This is a scanned reference.',
    'Reference QUARTZ 7319',
    'The buyer must send notice.',
    'Delivery within seven days.',
  ].entries())
    surface.drawText(line, { size: 23, x: 33, y: 495 - 60 * index });
  const lib = await PDFiumLibrary.init();
  const doc = await lib.loadDocument(await input.save());
  const source = doc.getPage(0);
  const { data, width, height } = await source.render({
    scale: 2,
    colorSpace: 'Gray',
    renderFormFields: false,
  });
  const pdf = await PDFDocument.create();
  const image = pdf.context.register(
    pdf.context.flateStream(data, {
      Type: 'XObject',
      Subtype: 'Image',
      ColorSpace: 'DeviceGray',
      BitsPerComponent: 8,
      Width: width,
      Height: height,
    }),
  );
  source.close();
  doc.destroy();
  lib.destroy();
  const header = 'North Harbor Consolidated Annual Report for the period ending in December 2024';
  for (let i = 0; i < 2; i++) {
    const page = pdf.addPage([500, 680]);
    if (i) page.drawText(header, { size: 10, x: 18, y: 650 });
    page.node.setXObject(PDFName.of('Scan'), image);
    page.node.addContentStream(
      pdf.context.register(pdf.context.flateStream('q 480 0 0 600 10 5 cm /Scan Do Q')),
    );
  }
  const page = pdf.addPage([500, 680]);
  page.drawText('An ordinary digital page without the keyword.');
  const memo = pdf.context.register(
    pdf.context.obj({
      Type: 'Annot',
      Subtype: 'Text',
      Rect: [30, 120, 45, 140],
      Contents: PDFString.of('Reader note JUNIPER 3970'),
    }),
  );
  page.node.addAnnot(memo);
  const file = path.join(vault, 'Mixed.pdf');
  vi.stubEnv('OBSIDIAN_PDF_REMOTE', 'true');
  const { readDocuments } = await import('../src/search/searcher.js');
  const { pdfCoverage } = await import('../src/storage/pdf-queries.js');
  const original = process.env.PATH;
  try {
    process.env.PATH = '';
    writeFileSync(file, await pdf.save());
    await storage.withTestIndexRun(async (run) => {
      assert.equal(await indexFile(run, file, 512), 'indexed');
      const mode = 'fulltext',
        within = 'Mixed.pdf';
      const rows = await search('QUARTZ 7319', { mode, within });
      assert.deepEqual(new Set(rows.map((r) => r.page)), new Set([1, 2]));
      assert.match(rows.find((r) => r.page === 2)!.snippet, /QUARTZ 7319/);
      const read = await readDocuments([within], { page: 2 });
      assert.equal(JSON.stringify(read).split('North Harbor').length, 2);
      assert.equal(JSON.stringify(pdfCoverage()).includes('"ocr_pages":2'), true);
      const [hit] = await search('JUNIPER', { mode });
      assert.equal(hit?.page, 3);
      assert.equal(hit?.annotation, String(memo.objectNumber) + 'R');
      assert.equal((await search('ordinary', { mode }))[0]?.annotation, undefined);
      page.node.removeAnnot(memo);
      writeFileSync(file, await pdf.save());
      assert.equal(await indexFile(run, file, 512), 'indexed');
      assert.deepEqual(await search('JUNIPER', { mode }), []);
    });
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
  }
}, 30000);
