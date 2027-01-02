import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it, vi } from 'vitest';

// Capture the `ignored` predicate handed to chokidar without spawning a real
// watcher. The predicate lives inline in startWatcher(); this is the only way
// to exercise the exact function chokidar v5 calls.
vi.mock('chokidar', () => ({
  watch: vi.fn().mockReturnValue({
    close: vi.fn().mockResolvedValue(undefined),
    on: vi.fn().mockReturnThis(),
    add: vi.fn().mockReturnThis(),
  }),
}));

const vaultDir = mkdtempSync(path.join(tmpdir(), 'ohs-selection-contract-'));
const previousVault = process.env.OBSIDIAN_VAULT_PATH;
process.env.OBSIDIAN_VAULT_PATH = vaultDir;
// Include-pattern rescue is the only override that can pull a note back out of
// .gitignore. Keep it explicit so the matrix below is self-describing.
const prevInclude = process.env.OBSIDIAN_INCLUDE_PATTERNS;
process.env.OBSIDIAN_INCLUDE_PATTERNS = 'keep/**,wide/n*es/*.md';

// Full ignore matrix. `indexed` is the ground truth: does this .md note belong
// in the index (and therefore must the watcher watch it)?
const MATRIX: { rel: string; body: string; indexed: boolean; why: string }[] = [
  { rel: 'note.md', body: '# Note', indexed: true, why: 'plain note at root' },
  { rel: 'sub/nested.md', body: '# Nested', indexed: true, why: 'nested note' },
  { rel: '.obsidian/config.md', body: '# Cfg', indexed: false, why: 'operational: .obsidian/**' },
  {
    rel: 'templates/t.md',
    body: '# T',
    indexed: false,
    why: 'OBSIDIAN_IGNORE default templates/**',
  },
  { rel: 'archive/old.md', body: '# Old', indexed: false, why: 'gitignored dir archive/' },
  { rel: 'keep/rescued.md', body: '# Keep', indexed: true, why: 'gitignored but include-rescued' },
  {
    rel: 'a/cache/keep.md',
    body: '# Blocked',
    indexed: false,
    why: 'nested file negation cannot reopen an ignored parent',
  },
  {
    rel: 'open/cache/keep.md',
    body: '# Open',
    indexed: true,
    why: 'nested directory negation reopens the parent',
  },
  {
    rel: 'wide/nothing/x.md',
    body: '# Blocked',
    indexed: false,
    why: 'include wildcard only matches notes',
  },
  { rel: 'wide/notes/x.md', body: '# Kept', indexed: true, why: 'include wildcard matches notes' },
  ...['txt', 'html', 'htm', 'fb2', 'epub', 'mobi', 'prc', 'azw3', 'DOC', 'docx'].map((ext) => ({
    rel: 'library/File.' + ext,
    body: 'test',
    indexed: true,
    why: 'supported format',
  })),
];

// Unsupported files: never indexed, and the watcher must not watch them either
// (except .gitignore, handled as a documented exception below).
const UNSUPPORTED = ['readme.rtf', 'diagram.canvas'];

const abs = (rel: string): string => path.join(vaultDir, rel);
const toRel = (full: string): string => path.relative(vaultDir, full).split(path.sep).join('/');

let ignored: (p: string) => boolean;
let scanSet: Set<string>;
let storage: typeof import('../src/storage/db.js');
let watcher: import('../src/indexing/indexer.js').WatcherHandle | undefined;

beforeAll(async () => {
  // .gitignore: hide archive/ and keep/ (keep/ is rescued via include pattern).
  writeFileSync(abs('.gitignore'), 'archive/\nkeep/\ncache\n');
  for (const { rel, body } of MATRIX) {
    mkdirSync(path.dirname(abs(rel)), { recursive: true });
    writeFileSync(abs(rel), body);
  }
  writeFileSync(abs('a/.gitignore'), '!keep.md\n');
  writeFileSync(abs('open/.gitignore'), '!cache/\n');
  writeFileSync(abs('wide/.gitignore'), '*\n');
  writeFileSync(abs('wide/nothing/.gitignore'), '!x.md\n');
  for (const rel of UNSUPPORTED) writeFileSync(abs(rel), 'x');

  vi.resetModules();
  storage = await import('../src/storage/db.js');
  storage.openDb();
  const { startWatcher, scanVault } = await import('./helpers/owned-indexer');
  watcher = startWatcher(512, true);
  await new Promise((r) => setTimeout(r, 50));

  const chokidar = await import('chokidar');
  const watchMock = chokidar.watch as ReturnType<typeof vi.fn>;
  const options = watchMock.mock.calls.at(-1)?.[1] as { ignored: (p: string) => boolean };
  ignored = options.ignored;

  scanSet = new Set(scanVault().map(toRel));
});

afterAll(async () => {
  await watcher?.close();
  storage?.closeDb();
  rmSync(vaultDir, { recursive: true, force: true });
  if (previousVault === undefined) delete process.env.OBSIDIAN_VAULT_PATH;
  else process.env.OBSIDIAN_VAULT_PATH = previousVault;
  if (prevInclude === undefined) delete process.env.OBSIDIAN_INCLUDE_PATTERNS;
  else process.env.OBSIDIAN_INCLUDE_PATTERNS = prevInclude;
});

describe('scanVault selects exactly the intended notes', () => {
  for (const { rel, indexed, why } of MATRIX) {
    it(`${indexed ? 'includes' : 'excludes'} ${rel} (${why})`, () => {
      assert.equal(scanSet.has(rel), indexed, `${rel} scanVault membership (${why})`);
    });
  }

  it('excludes unsupported files', () => {
    for (const rel of UNSUPPORTED) {
      assert.equal(scanSet.has(rel), false, `${rel} must not be scanned`);
    }
  });
});

describe('watcher ignored() predicate matches scanVault (no silent divergence)', () => {
  // This is the invariant the chokidar v5 regression broke: whatever the
  // indexer would index, the watcher MUST watch, and vice versa. If these ever
  // diverge, the index silently goes stale — exactly issue #31.
  for (const { rel, indexed, why } of MATRIX) {
    it(`${rel}: watched ⟺ indexed (${why})`, () => {
      const isWatched = ignored(abs(rel)) === false;
      assert.equal(isWatched, indexed, `${rel}: watcher/indexer must agree (${why})`);
      // And both must agree with scanVault.
      assert.equal(isWatched, scanSet.has(rel), `${rel}: predicate must track scanVault`);
    });
  }

  it('unsupported files are not watched', () => {
    for (const rel of UNSUPPORTED) {
      assert.equal(ignored(abs(rel)), true, `${rel} must be ignored by the watcher`);
    }
  });
});

describe('watcher ignored() predicate: directory & root handling', () => {
  it('never ignores the vault root (chokidar v5 asks about the root itself)', () => {
    assert.equal(ignored(vaultDir), false, 'vault root must never be ignored');
  });

  it('prunes operational and ignored directories', () => {
    assert.equal(ignored(abs('.obsidian')), true, '.obsidian/ must be pruned');
    assert.equal(ignored(abs('templates')), true, 'templates/ must be pruned');
    assert.equal(ignored(abs('archive')), true, 'gitignored archive/ must be pruned');
    assert.equal(ignored(abs('a/cache')), true, 'blocked cache/ must be pruned');
  });

  it('descends into normal and include-rescued directories', () => {
    assert.equal(ignored(abs('sub')), false, 'sub/ must be watched');
    assert.equal(ignored(abs('keep')), false, 'include-rescued keep/ must be watched');
    assert.equal(ignored(abs('open/cache')), false, 'reopened cache/ must be watched');
    assert.equal(ignored(abs('wide/notes')), false, 'included notes/ must be watched');
  });
});

describe('watcher ignored() predicate: documented exceptions', () => {
  it('watches .gitignore even though it is never indexed', () => {
    // The watcher intentionally watches .gitignore (to re-evaluate the policy
    // on change) while scanVault never indexes it (not a .md). This is the one
    // path where "watched" and "indexed" legitimately differ.
    assert.equal(ignored(abs('.gitignore')), false, '.gitignore must be watched');
    assert.equal(scanSet.has('.gitignore'), false, '.gitignore must never be indexed');
  });
});
