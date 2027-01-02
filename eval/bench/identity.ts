import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { indexFingerprint, sha } from './runtime.js';

const inputs = [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'src',
  'eval/bench.ts',
  'eval/bench-index.ts',
  'eval/bench-search.ts',
  'eval/bench',
  'fixtures/multilingual/checksums.json',
];
function omitted(name: string) {
  return name === '__pycache__' || name === '.DS_Store';
}

export function dirtyInputs(root = process.cwd()) {
  const changes = execFileSync(
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- Git is a benchmark prerequisite.
    'git',
    ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching', '--', ...inputs],
    { cwd: root, encoding: 'utf8' },
  );
  // Negative pathspecs with --ignored=matching can also list unrelated
  // ignored directories. Filter the two non-input names after Git.
  return changes.split('\0').some((line) => line && !line.split('/').some(omitted));
}

const platform = JSON.stringify([process.platform, process.arch, process.version]);

// Unknown engine files count towards the index by default. Keep shared
// normalization, embedding, storage and schema code in that set.
function queryOnly(file: string) {
  return /^src\/(search\/|transports\/|(?:cli|server)\.ts$|inference\/reranker(?:-.*)?\.ts$|storage\/(?:search-queries|snippets|prefix-snippet)\.ts$)/.test(
    file,
  );
}

// Pre-fingerprint records included the lock and only .ts sources. Accept
// them once, only under the original package.json + tsconfig.json (11e4db4).
function legacyIndexer(files: Map<string, Buffer>, names: string[]) {
  const defaults = sha(Buffer.concat([files.get('package.json')!, files.get('tsconfig.json')!]));
  if (defaults !== '4d9410084df477ebb4eb65582ba9093524d8868da966ab45939798ba7ba9e25a') return;
  const hash = createHash('sha256').update(platform).update(files.get('package-lock.json')!);
  for (const file of names) {
    if (!file.startsWith('src/') || /^src\/(search|transports)\//.test(file)) continue;
    if (!file.endsWith('.ts')) return;
    hash.update(file.slice(4)).update(files.get(file)!);
  }
  return hash.digest('hex');
}

export function capture(root = process.cwd()) {
  const files = new Map<string, Buffer>();
  function collect(name: string) {
    const full = path.join(root, name);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      for (const child of readdirSync(full)) {
        if (omitted(child)) continue;
        collect(name + '/' + child);
      }
    } else {
      assert(stat.isFile(), 'Expected a regular benchmark input: ' + name);
      files.set(name, readFileSync(full));
    }
  }
  inputs.forEach(collect);
  const names = [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const entries = names.map((name) => [name, sha(files.get(name)!)] as const);
  const engine = entries.filter(([name]) => name.startsWith('src/') || !name.includes('/'));
  const harness = entries.filter(
    ([name]) => name.startsWith('eval/') || name.startsWith('fixtures/'),
  );
  return {
    files,
    implementation: sha(JSON.stringify(engine)),
    harness: sha(JSON.stringify(harness)),
    indexer: sha(JSON.stringify([platform, engine.filter(([name]) => !queryOnly(name))])),
    legacyIndexer: legacyIndexer(files, names),
  };
}

export function matchesIndex(
  source: ReturnType<typeof capture>,
  key: string,
  manifest: string,
  weights: string,
) {
  return [source.indexer, source.legacyIndexer].some(
    (id) => id && key === indexFingerprint(manifest, weights, id),
  );
}

// A manually invoked dist worker must not attribute old JavaScript to
// current TypeScript. Only a fresh private build has a matching stamp.
export function workerSource() {
  const source = capture();
  if (import.meta.filename.endsWith('.js')) {
    const stamp = readFileSync(new URL('../../bench-source', import.meta.url), 'utf8');
    assert.equal(stamp, source.implementation + source.harness, 'Stale benchmark build');
  }
  return source;
}

// tsx keys its transform cache by path as well as contents. Allocate the
// same empty directory for sequential runs, never trust an existing one.
function snapshotDirectory() {
  mkdirSync('dist', { recursive: true });
  const dir = path.resolve('dist/.bench');
  try {
    mkdirSync(dir);
    return dir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return mkdtempSync(dir + '-');
  }
}

// Each child sees the same bytes, even during a long run in an edited
// checkout. The empty output directory cannot contain an old CLI.
export function withSnapshot(
  source: ReturnType<typeof capture>,
  compile: boolean,
  run: (dir: string) => void,
) {
  const dir = snapshotDirectory();
  try {
    for (const [name, bytes] of source.files) {
      const file = path.join(dir, name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, bytes, { flag: 'wx' });
    }
    if (compile) {
      execFileSync(
        process.execPath,
        [
          path.resolve('node_modules/typescript/bin/tsc'),
          '--noCheck',
          '--rootDir',
          '.',
          '--outDir',
          'dist',
        ],
        { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] },
      );
      writeFileSync(path.join(dir, 'dist/bench-source'), source.implementation + source.harness, {
        flag: 'wx',
      });
    }
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
