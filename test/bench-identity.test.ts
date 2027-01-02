import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { capture, dirtyInputs, matchesIndex, withSnapshot } from '../eval/bench/identity.js';
import { indexFingerprint } from '../eval/bench/runtime.js';

it('ignores build artifacts but reports Git-ignored source changes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'bench-git-'));
  try {
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- Git is a benchmark prerequisite.
    execFileSync('git', ['init', '-q'], { cwd: root });
    writeFileSync(path.join(root, '.gitignore'), 'dist/\ndataset*\n');
    mkdirSync(path.join(root, 'dist'));
    writeFileSync(path.join(root, 'dist', 'cli.js'), 'stale');
    mkdirSync(path.join(root, 'src', 'search'), { recursive: true });
    expect(dirtyInputs(root)).toBe(false);
    writeFileSync(path.join(root, 'src/search/dataset.ts'), 'edit');
    expect(dirtyInputs(root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function checkout() {
  const root = mkdtempSync(path.join(tmpdir(), 'bench-identity-'));
  const put = (name: string, text = 'initial') => {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  for (const name of [
    'src/search/rank.ts',
    'src/content/chunker.ts',
    'package.json',
    'tsconfig.json',
    'package-lock.json',
    'eval/bench.ts',
    'eval/bench-index.ts',
    'eval/bench-search.ts',
    'eval/bench/metrics.ts',
    'fixtures/multilingual/checksums.json',
  ])
    put(name);
  return { root, put };
}

it('fingerprints edited and new query files by path and contents without invalidating the index', () => {
  const { root, put } = checkout();
  try {
    const before = capture(root);
    let current = before;
    for (const name of [
      'src/search/rank.ts',
      'src/search/untracked.ts',
      'src/storage/search-queries.ts',
      'src/inference/reranker.ts',
      'src/transports/cli.ts',
    ]) {
      put(name, 'edit');
      const next = capture(root);
      expect(next.implementation).not.toBe(current.implementation);
      expect(next.indexer).toBe(before.indexer);
      current = next;
    }
    renameSync(path.join(root, 'src/search/untracked.ts'), path.join(root, 'src/search/moved.ts'));
    expect(capture(root).implementation).not.toBe(current.implementation);
    expect(capture(root).indexer).toBe(before.indexer);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('rejects a stale index even when bypassing the index worker', () => {
  const { root, put } = checkout();
  try {
    const before = capture(root);
    const key = indexFingerprint('manifest', 'weights', before.indexer);
    put('src/search/rank.ts', 'ranking edit');
    expect(matchesIndex(capture(root), key, 'manifest', 'weights')).toBe(true);
    put('src/content/chunker.ts', 'index edit');
    expect(matchesIndex(capture(root), key, 'manifest', 'weights')).toBe(false);
    expect(
      matchesIndex(
        { ...before, legacyIndexer: 'old' },
        indexFingerprint('manifest', 'weights', 'old'),
        'manifest',
        'weights',
      ),
    ).toBe(true);
    expect(
      matchesIndex(
        { ...before, legacyIndexer: 'old' },
        indexFingerprint('manifest', 'weights', 'old'),
        'manifest',
        'other',
      ),
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('invalidates for new index inputs and keeps evaluator changes separate', () => {
  const { root, put } = checkout();
  try {
    let previous = capture(root);
    for (const name of [
      'src/content/chunker.ts',
      'src/inference/embedder.ts',
      'src/storage/db.ts',
      'src/indexing/rule.json',
      'tsconfig.json',
      'package-lock.json',
    ]) {
      put(name, 'edit');
      const next = capture(root);
      expect(next.indexer).not.toBe(previous.indexer);
      expect(next.implementation).not.toBe(previous.implementation);
      previous = next;
    }
    put('eval/bench/metrics.ts', 'different');
    const edited = capture(root);
    expect(edited.harness).not.toBe(previous.harness);
    expect(edited.indexer).toBe(previous.indexer);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('builds the worker and CLI from one snapshot even with stale checkout output', () => {
  const { root, put } = checkout();
  try {
    put('package.json', '{"type":"module"}');
    put('tsconfig.json', '{"compilerOptions":{"module":"ESNext","target":"ES2022"}}');
    put('src/search/rank.ts', 'export const id="captured";');
    put('src/cli.ts', 'import { id } from "./search/rank.js"; console.log(id);');
    put('dist/src/cli.js', 'throw new Error("stale");');
    put('eval/bench/runtime.ts', readFileSync('eval/bench/runtime.ts', 'utf8'));
    put(
      'eval/bench-search.ts',
      [
        'import { id } from "../src/search/rank.js";',
        'import { nodeEntry } from "./bench/runtime.js";',
        'console.log(JSON.stringify({id,entry:nodeEntry()}));',
      ].join('\n'),
    );
    const source = capture(root);
    put('src/search/rank.ts', 'throw new Error("edited");');
    withSnapshot(source, true, (dir) => {
      const invoke = (args: string[]) =>
        execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8' }).trim();
      const worker = JSON.parse(invoke([path.join(dir, 'dist/eval/bench-search.js')])) as {
        id: string;
        entry: string[];
      };
      expect(worker.id).toBe('captured');
      expect(invoke(worker.entry)).toBe(worker.id);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('runs captured bytes even if sources change and discards the snapshot on failure', () => {
  const { root, put } = checkout();
  let directory = '';
  try {
    put('dist/src/cli.js', 'stale');
    const first = capture(root);
    put('src/search/rank.ts', 'later');
    expect(() =>
      withSnapshot(first, false, (dir) => {
        directory = dir;
        expect(capture(dir).implementation).toBe(first.implementation);
        expect(readFileSync(path.join(dir, 'src/search/rank.ts'), 'utf8')).toBe('initial');
        expect(existsSync(path.join(dir, 'dist/src/cli.js'))).toBe(false);
        throw new Error('test interruption');
      }),
    ).toThrow('test interruption');
    expect(directory).toBeTruthy();
    expect(existsSync(directory)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
