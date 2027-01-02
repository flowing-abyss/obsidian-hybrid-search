import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { BenchQuery } from './metrics.js';

export const E5 = 'Xenova/multilingual-e5-small';
export const GTE = 'onnx-community/gte-multilingual-reranker-base';
export const dbFile = '.obsidian-hybrid-search.db';

// NODE_OPTIONS also reaches the reranker fork (which replaces execArgv) and fresh CLI.
const guard =
  '--import=data:text/javascript,' +
  encodeURIComponent("globalThis.fetch=()=>Promise.reject(new Error('Offline benchmark'))");
export const rssPreload =
  'data:text/javascript,' +
  encodeURIComponent(
    "import {writeSync} from 'node:fs';process.once('exit',()=>writeSync(2,'\\npeakRssKiB='+process.resourceUsage().maxRSS+'\\n'))",
  );
export function benchEnv(vault: string, source = process.env, offline = false): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const k of Object.keys(env))
    if (
      /^(OBSIDIAN_|OPENAI_|LOCAL_EMBEDDING_|RERANKER_|HF_|HUGGING_FACE_|NODE_OPTIONS$|VAULT_PATH$)/i.test(
        k,
      )
    )
      delete env[k];
  return {
    ...env,
    OBSIDIAN_VAULT_PATH: vault,
    OBSIDIAN_RESPECT_GITIGNORE: 'false',
    OBSIDIAN_IGNORE_PATTERNS: '',
    LOCAL_EMBEDDING_MODEL: E5,
    RERANKER_MODEL: GTE,
    XDG_CACHE_HOME: path.join(path.dirname(vault), '.local'),
    ...(offline ? { NODE_OPTIONS: guard, HF_HUB_OFFLINE: '1' } : {}),
  };
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}
export function save(file: string, obj: unknown) {
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj) + '\n', { flag: 'wx' });
  renameSync(tmp, file);
}
export function sha(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}
export async function modelDigest(model: string, precision: 'quantized' | 'int8' | 'fp16') {
  const digest = createHash('sha256');
  for (const name of [
    'config.json',
    'tokenizer.json',
    'tokenizer_config.json',
    'onnx/model_' + precision + '.onnx',
  ]) {
    const file = path.join(homedir(), '.cache/huggingface', model, name);
    if (!existsSync(file)) return null;
    for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer);
  }
  return digest.digest('hex');
}
export function indexFingerprint(manifest: string, weights: string, indexer: string) {
  return sha(
    JSON.stringify({ manifest, model: E5, weights, indexer, ignore: [], respectGitignore: false }),
  );
}
export function selectQueries(queries: BenchQuery[], split: string, language: string) {
  const ids = new Set<string>(),
    counts = new Map<string, number>();
  const picked = queries.filter((q) => {
    const key = JSON.stringify([q.lang, q.id]);
    assert(
      !ids.has(key) && q.text.trim() && q.judgments.some((x) => x.grade > 0),
      'Invalid or duplicate query ' + key,
    );
    ids.add(key);
    if (language !== 'mixed' && q.lang !== language) return false;
    const n = (counts.get(q.lang) ?? 0) + 1;
    counts.set(q.lang, n);
    return split !== 'quick' || n <= 20;
  });
  assert(picked.length, 'Empty benchmark split');
  return picked;
}
export function timing(observations: number[]) {
  const data = [...observations].sort((a, b) => a - b);
  const n = data.length;
  assert(n && data.every((x) => Number.isFinite(x) && x >= 0));
  const p50 = (data[Math.floor((n - 1) / 2)]! + data[Math.floor(n / 2)]!) / 2;
  return n < 100 ? { n, p50, observations } : { n, p50, p95: data[Math.ceil(0.95 * n) - 1]! };
}

export function requireVault(dataset: string) {
  assert.equal(path.basename(dataset), 'dataset');
  assert(existsSync(path.join(dataset, '../manifest.json')), 'Use a prepared benchmark directory');
}

export function parseCatalog(dataset: string) {
  const files = readJson<import('./metrics.js').DocumentRef[]>(
    path.join(dataset, '../documents.json'),
  );
  const catalog = new Map(files.map((doc) => [doc.path, doc]));
  assert.equal(catalog.size, files.length);
  assert(files.every((doc) => /^d-[0-9a-f]{64}\.md$/.test(doc.path)));
  return catalog;
}

export function indexerFingerprint() {
  const digest = createHash('sha256')
    .update(JSON.stringify([process.platform, process.arch, process.version]))
    .update(readFileSync('package-lock.json'));
  for (const name of readdirSync('src', { recursive: true, encoding: 'utf8' }).sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )) {
    const normalized = name.replaceAll('\\', '/');
    if (!normalized.endsWith('.ts') || /^(search|transports)\//.test(normalized)) continue;
    digest.update(normalized).update(readFileSync(path.join('src', name)));
  }
  return digest.digest('hex');
}
