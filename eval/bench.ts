import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { updateBatch, type IndexStats } from './bench/batch.js';
import { compareRuns } from './bench/compare.js';
import { capture, inputs, withSnapshot } from './bench/identity.js';
import type { BenchRun } from './bench/metrics.js';
import { benchEnv, readJson, save, sha } from './bench/runtime.js';

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    root: { type: 'string', default: 'fixtures/multilingual/data' },
    set: { type: 'string' },
    mode: { type: 'string' },
    size: { type: 'string', default: '20000' },
    json: { type: 'boolean' },
    offline: { type: 'boolean' },
    reverse: { type: 'boolean' },
    out: { type: 'string' },
    before: { type: 'string' },
    after: { type: 'string' },
    factor: { type: 'string' },
    help: { type: 'boolean' },
  },
});
const action = positionals[0];
if (flags.help) {
  console.log(
    'eval:bench <prepare|check|index|quick|work|xquad|load|probes|compare> [--set miracl|scifact|mldr|xquad] [--mode fulltext|semantic|hybrid|title|rerank] [--root DIR] [--out NEW_DIR] [--offline] [--json]\ncompare --before FILE --after FILE --factor mode|revision|queryLang',
  );
  process.exit(0);
}
assert(
  positionals.length === 1 &&
    action &&
    ['prepare', 'check', 'index', 'quick', 'work', 'xquad', 'load', 'probes', 'compare'].includes(
      action,
    ),
  'See npm run eval:bench -- --help',
);
const root = path.resolve(flags.root);
const stamp = new Date().toISOString();
const out = path.resolve(
  flags.out ?? path.join(root, 'runs', stamp.replaceAll(':', '-') + '-' + action),
);
const set = flags.set ?? (action === 'xquad' ? 'xquad' : 'all');
const size = flags.size;
assert(['all', 'scifact', 'miracl', 'xquad', 'mldr'].includes(set), 'Unknown benchmark set');
assert(
  size === '20000' ||
    (set === 'miracl' &&
      ['50000', '100000'].includes(size) &&
      ['prepare', 'check', 'load', 'index'].includes(action)),
  'Scale requires --set miracl and --size 50000 or 100000',
);
assert(!flags.reverse || action === 'prepare', 'Use prepare --reverse');
assert(!flags.mode || ['quick', 'work', 'xquad'].includes(action), '--mode requires a ranking run');
const modesFor = (action: string) =>
  action === 'quick'
    ? ['fulltext', 'semantic', 'hybrid', 'rerank', 'title']
    : action === 'work'
      ? ['fulltext', 'semantic', 'hybrid']
      : ['semantic', 'hybrid'];
if (flags.mode)
  assert(
    modesFor(action).includes(flags.mode) && !(flags.mode === 'title' && set === 'mldr'),
    'Unsupported mode for selection',
  );
assert(!existsSync(out), 'Choose a new --out directory');
mkdirSync(out, { recursive: true });

function git(...args: string[]) {
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- Git is a project prerequisite.
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}
const commit = git('rev-parse', 'HEAD');
const source = capture();
const { implementation, indexer, harness } = source;
const revision = commit + '+' + implementation;
const compiled = action === 'load' || action === 'probes';
let cwd = process.cwd();
const pkg = readJson<{ packages: Record<string, { version: string }> }>('package-lock.json');
const metadata = {
  stamp,
  revision,
  indexer,
  commit,
  committedTree: git('rev-parse', commit + ':src'),
  implementation,
  harness,
  dirty: Boolean(
    git(
      'status',
      '--porcelain',
      '--untracked-files=all',
      '--ignored=matching',
      '--',
      ...inputs,
      ':!**/__pycache__/**',
      ':!**/.DS_Store',
    ),
  ),
  compiled,
  environment: {
    node: process.version,
    npm: process.env.npm_config_user_agent,
    platform: platform(),
    arch: arch(),
    os: release(),
    cpu: cpus()[0]?.model,
    cores: cpus().length,
    ram: totalmem(),
    packages: Object.fromEntries(
      ['@huggingface/transformers', 'onnxruntime-node', 'sqlite-vec', 'better-sqlite3'].map((k) => [
        k,
        pkg.packages['node_modules/' + k]!.version,
      ]),
    ),
    lock: sha(readFileSync('package-lock.json')),
  },
  args: process.argv.slice(2),
  osCache: 'uncontrolled',
};
save(path.join(out, 'environment.json'), metadata);
const report: Record<string, unknown> = { out };

function child<T>(cmd: string, args: string[], vault: string) {
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: args.includes('eval/bench/prepare.py')
      ? { ...benchEnv(vault), XDG_CACHE_HOME: process.env.XDG_CACHE_HOME }
      : benchEnv(vault, process.env, flags.offline),
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0 || /Vector search failed|Reranking failed/.test(result.stderr))
    throw new Error('Invalid run ' + args.join(' ') + ' status ' + String(result.status));
  return JSON.parse(result.stdout) as T;
}
function worker<T>(name: string, vault: string, ...args: string[]) {
  const entry = compiled
    ? ['dist/eval/bench-' + name + '.js']
    : ['--import', 'tsx', 'eval/bench-' + name + '.ts'];
  const result = child<T>(
    process.execPath,
    [...entry, ...args, ...(flags.offline ? ['--offline'] : [])],
    vault,
  );
  if (name === 'search') {
    const { config } = result as BenchRun;
    assert.equal(config.revision, revision, 'Search implementation changed');
    assert.equal(config.harness, harness, 'Benchmark implementation changed');
  }
  return result;
}
function index(vault: string, operation: string) {
  return worker<IndexStats>('index', vault, operation, indexer);
}
function prepare(source: string) {
  const args = ['-B', 'eval/bench/prepare.py', '--root', root, '--set', source, '--size', size];
  if (action === 'check') args.push('--check');
  if (flags.reverse) args.push('--reverse');
  if (flags.offline) args.push('--offline');
  const start = performance.now();
  const data = child<{
    inputBytes: number;
    downloadedBytes: number;
    vaults: Record<string, { documents: number }>;
  }>(process.platform === 'win32' ? 'python' : 'python3', args, path.join(root, 'dataset'));
  console.error(source, data.inputBytes, 'input bytes,', data.downloadedBytes, 'downloaded');
  report[source + '-input'] = { ...data, ms: performance.now() - start };
  return data.vaults;
}
function compare(before: BenchRun, after: BenchRun, factor: string, file: string) {
  const comparison = compareRuns(before, after, factor);
  save(path.join(out, file + '.json'), comparison);
  const { rows: _, ...summary } = comparison;
  report[file] = summary;
}
function measure(name: string, vault: string, titled: number) {
  const diagnostic = action === 'xquad';
  const defaults = modesFor(action!).filter((mode) => mode !== 'title' || titled);
  const modes = flags.mode ? [flags.mode] : defaults;
  const langs = diagnostic
    ? ['en', 'ru']
    : [name === 'miracl' ? 'mixed' : name === 'mldr' ? 'ru' : 'en'];
  for (const mode of modes) {
    assert(defaults.includes(mode), 'Unsupported mode for ' + name + ': ' + mode);
    const runs = langs.map((lang) => {
      const file = [name, lang, mode].join('-');
      const run = worker<BenchRun & { peakRssKiB: number }>(
        'search',
        vault,
        action!,
        mode,
        lang,
        commit,
      );
      save(path.join(out, file + '.json'), run);
      report[file] = { ...run.summary, peakRssKiB: run.peakRssKiB };
      if (!flags.json) console.error(file, run.summary.overall.ndcg10, 'nDCG@10');
      return run;
    });
    if (diagnostic) compare(runs[0]!, runs[1]!, 'queryLang', name + '-paired-' + mode);
  }
}
function load(vault: string, name: string) {
  const lang = name.startsWith('miracl') ? 'mixed' : name === 'scifact' ? 'en' : 'ru';
  for (const anchors of [false, true]) {
    const file = name + (anchors ? '-anchors' : '-default');
    const run = worker<{
      openMs: number;
      first: { ms: number };
      uncached: { p50: number; p95: number };
      repeat: { p50: number; p95: number };
      cli: { observations: number[] };
      peakRssKiB: number;
    }>('search', vault, 'load', 'hybrid', lang, commit, ...(anchors ? ['--anchors'] : []));
    save(path.join(out, file + '.json'), run);
    const pair = (sample: { p50: number; p95: number }) => ({ p50: sample.p50, p95: sample.p95 });
    report[file] = {
      openMs: run.openMs,
      firstMs: run.first.ms,
      uncached: pair(run.uncached),
      repeat: pair(run.repeat),
      cliMs: run.cli.observations,
      peakRssKiB: run.peakRssKiB,
    };
  }
  const batch = updateBatch(vault, index);
  save(path.join(out, name + '-batch.json'), batch);
  report[name + '-batch'] = batch;
}
function runCorpus(source: string) {
  const vaults = prepare(source);
  for (const [name, info] of Object.entries(vaults)) {
    const vault = path.join(root, name, 'dataset');
    const start = performance.now();
    const parsed = worker<{ titled: number; documents: number }>('index', vault, 'parse');
    assert.equal(parsed.documents, info.documents);
    report[name + '-parsed'] = { ...parsed, ms: performance.now() - start };
    if (action === 'prepare' || action === 'check') continue;
    const built = index(vault, 'ensure');
    assert.equal(built.docs, info.documents);
    report[name + '-index'] = built;
    if (built.reused)
      report[name + '-initial'] = readJson<IndexStats>(path.join(root, name, 'index.json'));
    save(path.join(out, name + '-index.json'), built);
    console.error(
      name,
      built.reused ? 'reused' : 'built',
      built.docs,
      'notes,',
      built.chunks,
      'chunks',
    );
    if (action === 'load') load(vault, name);
    else if (action !== 'index') measure(name, vault, parsed.titled);
  }
}
function run(directory: string) {
  cwd = directory;
  if (action === 'compare') {
    assert(
      flags.before && flags.after && flags.factor,
      'compare requires --before, --after and --factor',
    );
    compare(readJson(flags.before), readJson(flags.after), flags.factor, 'comparison');
  } else if (action === 'probes') {
    report.probes = child(
      process.execPath,
      ['dist/eval/bench/probes.js'],
      path.join(root, 'dataset'),
    );
  } else {
    const choices = action === 'xquad' ? ['xquad'] : ['miracl', 'scifact', 'mldr'];
    if (['check', 'prepare', 'index'].includes(action!)) choices.push('xquad');
    assert(set === 'all' || choices.includes(set), 'Use xquad for the translation diagnostic');
    for (const source of set === 'all' ? choices : [set]) {
      if (source === 'mldr' && flags.mode === 'title') continue;
      runCorpus(source);
    }
  }
}
if (action === 'compare') run(cwd);
else withSnapshot(source, compiled, run);
save(path.join(out, 'report.json'), report);
console.log(flags.json ? JSON.stringify(report) : 'Results in ' + out);
