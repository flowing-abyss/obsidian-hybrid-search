import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';
import { parseAliasField, parseInlineTags, parseWikilinks } from '../src/content/note-extractor.js';

// ─── Vault setup (must precede any application module imports) ────────────────

const vaultDir = mkdtempSync(path.join(tmpdir(), 'ohs-indexer-test-'));
process.env.OBSIDIAN_VAULT_PATH = vaultDir;

// Dynamic imports so config reads the env var we just set
const { resolveWikilinks, getIndexingStatus } = await import('./helpers/owned-indexer.js');
const { closeDb, openDb, initVecTable, upsertNote, wipeDatabaseFiles } =
  await import('./helpers/owned-storage.js');

// ─── Shared helpers ───────────────────────────────────────────────────────────

const EMBED_DIM = 4;
const fakeEmbedding = new Float32Array([0.1, 0.2, 0.3, 0.4]);

function insertNote(opts: {
  path: string;
  title: string;
  content?: string;
  aliases?: string[];
}): void {
  upsertNote({
    path: opts.path,
    title: opts.title,
    tags: [],
    aliases: opts.aliases ?? [],
    content: opts.content ?? opts.title,
    mtime: Date.now(),
    hash: 'test-' + opts.path,
    chunks: [{ text: opts.content ?? opts.title, embedding: fakeEmbedding }],
  });
}

// ─── getIndexingStatus ────────────────────────────────────────────────────────

describe('getIndexingStatus', () => {
  it('returns correct shape with idle defaults when no indexing is running', () => {
    process.env.OBSIDIAN_VAULT_PATH = vaultDir;
    mkdirSync(vaultDir, { recursive: true });
    openDb();
    const status = getIndexingStatus();
    assert.equal(typeof status.queued, 'number');
    assert.equal(typeof status.total, 'number');
    assert.equal(typeof status.processed, 'number');
    assert.equal(typeof status.isRunning, 'boolean');
    assert.equal(status.isRunning, false);
    assert.equal(status.queued, 0);
    assert.equal(status.processed, 0);
  });
});

// ─── parseInlineTags ──────────────────────────────────────────────────────────

describe('parseInlineTags', () => {
  it('extracts simple inline tags', () => {
    const tags = parseInlineTags('Some text #pkm and #zettelkasten here');
    assert.ok(tags.includes('pkm'));
    assert.ok(tags.includes('zettelkasten'));
  });

  it('extracts hierarchical tags', () => {
    const tags = parseInlineTags('This is #note/basic/primary content');
    assert.ok(tags.includes('note/basic/primary'));
  });

  it('does not match tags inside code blocks', () => {
    const tags = parseInlineTags('Normal #real-tag\n```\n#fake-tag in code\n```');
    assert.ok(tags.includes('real-tag'));
    assert.ok(!tags.includes('fake-tag'), 'tags in code blocks should be ignored');
  });

  it('does not match tags starting with digits', () => {
    const tags = parseInlineTags('Number #123 and #42foo are not tags');
    assert.ok(!tags.includes('123'), '#123 should not be a tag (starts with digit)');
    assert.ok(!tags.includes('42foo'), '#42foo should not be a tag (starts with digit)');
  });

  it('deduplicates repeated tags', () => {
    const tags = parseInlineTags('#pkm first mention and #pkm second mention');
    assert.equal(tags.filter((t) => t === 'pkm').length, 1);
  });
});

// ─── parseWikilinks ───────────────────────────────────────────────────────────

describe('parseWikilinks', () => {
  it('extracts a plain wikilink', () => {
    const links = parseWikilinks('See [[my note]] for details.');
    assert.deepEqual(links, ['my note']);
  });

  it('extracts display-text wikilink [[target|display]] — returns target only', () => {
    const links = parseWikilinks('Read [[alpha|Alpha Note]] first.');
    assert.deepEqual(links, ['alpha']);
  });

  it('extracts heading wikilink [[target#heading]] — returns target only', () => {
    const links = parseWikilinks('Jump to [[note#Introduction]].');
    assert.deepEqual(links, ['note']);
  });

  it('extracts heading + display wikilink [[target#heading|display]]', () => {
    const links = parseWikilinks('See [[note#section|label]].');
    assert.deepEqual(links, ['note']);
  });

  it('extracts wikilink with a folder path', () => {
    const links = parseWikilinks('[[notes/sub/deep note]]');
    assert.deepEqual(links, ['notes/sub/deep note']);
  });

  it('extracts multiple wikilinks from one string', () => {
    const links = parseWikilinks('[[alpha]] links to [[beta]] and [[gamma]].');
    assert.ok(links.includes('alpha'));
    assert.ok(links.includes('beta'));
    assert.ok(links.includes('gamma'));
    assert.equal(links.length, 3);
  });

  it('deduplicates repeated wikilinks', () => {
    const links = parseWikilinks('[[alpha]] and then [[alpha]] again.');
    assert.equal(links.filter((l) => l === 'alpha').length, 1);
  });

  it('returns empty array when there are no wikilinks', () => {
    const links = parseWikilinks('Plain text with no wikilinks here.');
    assert.deepEqual(links, []);
  });

  it('does not match standard Markdown links [text](url)', () => {
    const links = parseWikilinks('[click here](https://example.com)');
    assert.deepEqual(links, []);
  });

  it('trims whitespace from the target', () => {
    const links = parseWikilinks('[[ spaced note ]]');
    assert.deepEqual(links, ['spaced note']);
  });
});

// ─── resolveWikilinks ─────────────────────────────────────────────────────────

describe('background failure diagnostics', () => {
  it('commits a good note and reports each rejected path and error count', async () => {
    const embedder = await import('../src/inference/embedder.js');
    const { startBackgroundIndexing, resetIndexingState } =
      await import('./helpers/owned-indexer.js');
    const { getNoteByPath } = await import('./helpers/owned-storage.js');
    wipeDatabaseFiles();
    openDb();
    initVecTable(4);
    resetIndexingState();
    const good = path.join(vaultDir, 'background-good.md');
    const bad = path.join(vaultDir, 'background-bad.md');
    writeFileSync(good, 'Good body with enough text to index.');
    writeFileSync(bad, 'Bad body with enough text to index.');
    const model = vi.spyOn(embedder, 'activeModelName').mockReturnValue('model-A');
    const policy = vi
      .spyOn(embedder, 'getDocumentTokenPolicy')
      .mockResolvedValue({ limit: 508, count: (text) => text.length / 4 });
    const embedding = vi.spyOn(embedder, 'embedDetailed').mockImplementation((texts) =>
      Promise.resolve(
        texts.map((text) => ({
          ok: true as const,
          embedding: new Float32Array(text.includes('Bad body') ? [1, 0, 0] : [1, 0, 0, 0]),
        })),
      ),
    );
    let output = '';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    try {
      await startBackgroundIndexing(512);
      assert.ok(getNoteByPath('background-good.md'));
      assert.equal(getNoteByPath('background-bad.md'), undefined);
      assert.match(output, /background-bad\.md/);
      assert.match(output, /dimension/i);
      assert.match(output, /Indexing complete.*1 errors/);
    } finally {
      model.mockRestore();
      policy.mockRestore();
      embedding.mockRestore();
      stderr.mockRestore();
      rmSync(good);
      rmSync(bad);
      resetIndexingState();
    }
  });
});

describe('resolveWikilinks', () => {
  beforeAll(() => {
    wipeDatabaseFiles();
    openDb();
    initVecTable(EMBED_DIM);

    // Root-level note — resolved by exact path or basename
    insertNote({ path: 'alpha.md', title: 'Alpha Note' });

    // Nested note — basename is 'beta.md', path is 'notes/beta.md'
    insertNote({ path: 'notes/beta.md', title: 'Beta Note' });

    // Deeply nested — for suffix path matching via [[sub/gamma]]
    insertNote({ path: 'notes/sub/gamma.md', title: 'Gamma Note' });

    // Note whose filename uses different case than wikilinks may use
    insertNote({ path: 'mixed-case.md', title: 'Mixed Case Note' });

    // Note with explicit aliases
    insertNote({
      path: 'delta.md',
      title: 'Delta Note',
      aliases: ['alternate name', 'alt'],
    });

    // Note whose title contains NFC characters (as produced by frontmatter on
    // non-macOS systems). U+00E9 = precomposed é (NFC);
    // NFD form = e + U+0301 (combining acute accent).
    const nfcTitle = 'R\u00e9sum\u00e9';
    insertNote({ path: 'resume.md', title: nfcTitle });

    // Note whose alias contains an NFC character
    const nfcAlias = 'caf\u00e9';
    insertNote({ path: 'cafe.md', title: 'Cafe Note', aliases: [nfcAlias] });

    // Two notes sharing a basename in different folders
    insertNote({ path: 'chains/twin.md', title: 'twin' });
    insertNote({ path: 'documents/twin.md', title: 'twin' });
  });

  // ── ambiguous basenames ─────────────────────────────────────────────────────

  it.each([
    { from: 'documents/source.md', expected: 'documents/twin.md' },
    { from: 'chains/source.md', expected: 'chains/twin.md' },
  ])(
    'resolves an ambiguous [[twin]] from $from to the note in the same folder',
    ({ from, expected }) => {
      const result = resolveWikilinks('[[twin]]', from);
      assert.deepEqual(result, [expected]);
    },
  );

  afterAll(() => {
    closeDb();
    rmSync(vaultDir, { recursive: true, force: true });
  });

  // ── exact path / partial path / case-insensitive basename ──────────────────

  it.each([
    {
      name: 'resolves plain note name (exact basename without extension)',
      wikilink: '[[alpha]]',
      expected: 'alpha.md',
    },
    {
      name: 'resolves exact vault-relative path [[notes/beta]]',
      wikilink: '[[notes/beta]]',
      expected: 'notes/beta.md',
    },
    {
      name: 'resolves note with .md extension explicit in wikilink',
      wikilink: '[[alpha.md]]',
      expected: 'alpha.md',
    },
    {
      name: 'resolves partial path [[sub/gamma]] → notes/sub/gamma.md',
      wikilink: '[[sub/gamma]]',
      expected: 'notes/sub/gamma.md',
    },
    {
      name: 'resolves longer partial path [[notes/sub/gamma]] → notes/sub/gamma.md',
      wikilink: '[[notes/sub/gamma]]',
      expected: 'notes/sub/gamma.md',
    },
    {
      name: 'resolves [[Alpha]] case-insensitively to alpha.md',
      wikilink: '[[Alpha]]',
      expected: 'alpha.md',
    },
    {
      name: 'resolves [[MIXED-CASE]] case-insensitively to mixed-case.md',
      wikilink: '[[MIXED-CASE]]',
      expected: 'mixed-case.md',
    },
  ])('$name', ({ wikilink, expected }) => {
    const result = resolveWikilinks(wikilink, 'source.md');
    assert.ok(result.includes(expected), `expected ${expected} in ${JSON.stringify(result)}`);
  });

  // ── alias matching ───────────────────────────────────────────────────────────

  it('resolves a wikilink that matches a note alias', () => {
    const result = resolveWikilinks('[[alternate name]]', 'source.md');
    assert.ok(result.includes('delta.md'), `expected delta.md in ${JSON.stringify(result)}`);
  });

  it('resolves a short alias case-insensitively', () => {
    const result = resolveWikilinks('[[Alt]]', 'source.md');
    assert.ok(result.includes('delta.md'), `expected delta.md in ${JSON.stringify(result)}`);
  });

  // ── title matching ───────────────────────────────────────────────────────────

  it('resolves by note title (case-insensitive)', () => {
    const result = resolveWikilinks('[[alpha note]]', 'source.md');
    assert.ok(result.includes('alpha.md'), `expected alpha.md in ${JSON.stringify(result)}`);
  });

  // ── NFC / NFD normalization ──────────────────────────────────────────────────

  it('resolves NFC title via NFD-normalised wikilink target', () => {
    // Wikilink written with NFD form of é (e + combining accent)
    const nfdWikilink = '[[Re\u0301sume\u0301]]';
    const result = resolveWikilinks(nfdWikilink, 'source.md');
    assert.ok(result.includes('resume.md'), `expected resume.md in ${JSON.stringify(result)}`);
  });

  it('resolves NFC title via NFC wikilink target', () => {
    const nfcWikilink = '[[R\u00e9sum\u00e9]]';
    const result = resolveWikilinks(nfcWikilink, 'source.md');
    assert.ok(result.includes('resume.md'), `expected resume.md in ${JSON.stringify(result)}`);
  });

  it('resolves NFC alias via NFD-normalised wikilink', () => {
    // 'café' written with NFD é
    const nfdWikilink = '[[cafe\u0301]]';
    const result = resolveWikilinks(nfdWikilink, 'source.md');
    assert.ok(result.includes('cafe.md'), `expected cafe.md in ${JSON.stringify(result)}`);
  });

  // ── display-text syntax ──────────────────────────────────────────────────────

  it('resolves [[target|display text]] using the target, not the display text', () => {
    const result = resolveWikilinks('[[alpha|some label]]', 'source.md');
    assert.ok(result.includes('alpha.md'), `expected alpha.md in ${JSON.stringify(result)}`);
  });

  it('resolves [[path/to/note|display]] correctly', () => {
    const result = resolveWikilinks('[[notes/beta|show this]]', 'source.md');
    assert.ok(
      result.includes('notes/beta.md'),
      `expected notes/beta.md in ${JSON.stringify(result)}`,
    );
  });

  // ── self-links & integrity ───────────────────────────────────────────────────

  it('does not include the source note itself in resolved links', () => {
    const result = resolveWikilinks('[[alpha]]', 'alpha.md');
    assert.ok(!result.includes('alpha.md'), 'self-links must be excluded');
  });

  it('returns empty array when no wikilinks are present', () => {
    const result = resolveWikilinks('Plain text content.', 'source.md');
    assert.deepEqual(result, []);
  });

  it('skips wikilinks that cannot be resolved to any indexed note', () => {
    const result = resolveWikilinks('[[nonexistent note xyz]]', 'source.md');
    assert.deepEqual(result, []);
  });

  it('deduplicates when the same note is referenced multiple times', () => {
    const result = resolveWikilinks('[[alpha]] and [[alpha]] again.', 'source.md');
    assert.equal(
      result.filter((p) => p === 'alpha.md').length,
      1,
      'same note should appear only once',
    );
  });

  it('resolves multiple distinct links from one note body', () => {
    const result = resolveWikilinks('[[alpha]] plus [[notes/beta]] and [[delta]].', 'source.md');
    assert.ok(result.includes('alpha.md'));
    assert.ok(result.includes('notes/beta.md'));
    assert.ok(result.includes('delta.md'));
    assert.equal(result.length, 3);
  });
});

// ─── parseAliasField ──────────────────────────────────────────────────────────

describe('parseAliasField', () => {
  it('returns elements from a proper YAML array', () => {
    assert.deepEqual(parseAliasField(['alias one', 'alias two']), ['alias one', 'alias two']);
  });

  it('filters empty strings from an array', () => {
    assert.deepEqual(parseAliasField(['valid', '', '  ']), ['valid']);
  });

  it('parses a JSON-stringified array string (Obsidian legacy format)', () => {
    const raw = '["системы Лумана", "ЗК", "Zettelkasten"]';
    assert.deepEqual(parseAliasField(raw), ['системы Лумана', 'ЗК', 'Zettelkasten']);
  });

  it('parses a JSON-stringified array with escaped quotes', () => {
    const raw = String.raw`["alias a", "alias b"]`;
    assert.deepEqual(parseAliasField(raw), ['alias a', 'alias b']);
  });

  it('wraps a plain non-JSON string as a single alias', () => {
    assert.deepEqual(parseAliasField('My Alias'), ['My Alias']);
  });

  it('returns empty array for null', () => {
    assert.deepEqual(parseAliasField(null), []);
  });

  it('returns empty array for undefined', () => {
    assert.deepEqual(parseAliasField(undefined), []);
  });

  it('returns empty array for empty string', () => {
    assert.deepEqual(parseAliasField(''), []);
    assert.deepEqual(parseAliasField('   '), []);
  });

  it('returns empty array for non-string non-array values', () => {
    assert.deepEqual(parseAliasField(42), []);
    assert.deepEqual(parseAliasField({}), []);
  });
});

describe('queue shape after background indexing start', () => {
  it('reports zero queued files when no vault files exist', () => {
    process.env.OBSIDIAN_VAULT_PATH = vaultDir;
    mkdirSync(vaultDir, { recursive: true });
    openDb();
    const status = getIndexingStatus();
    assert.equal(status.queued, 0);
    assert.equal(status.isRunning, false);
    assert.equal(status.processed, 0);
  });
});
