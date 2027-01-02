import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { it } from 'vitest';
import {
  benchEnv,
  indexFingerprint,
  queryFile,
  selectQueries,
  timing,
} from '../eval/bench/runtime.js';

it('isolates benchmark workers from private settings', () => {
  const env = benchEnv('/fixture/dataset', {
    OBSIDIAN_VAULT_PATH: 'private',
    OBSIDIAN_CHUNK_TOKENS: '4',
    OPENAI_BASE_URL: 'https://invalid.example',
    openai_api_key: 'key',
    LOCAL_EMBEDDING_MODEL: 'elsewhere',
    NODE_OPTIONS: '--require=untrusted',
    PATH: '/bin',
  });
  assert.equal(env.OBSIDIAN_VAULT_PATH, '/fixture/dataset');
  for (const k of ['OBSIDIAN_CHUNK_TOKENS', 'OPENAI_BASE_URL', 'openai_api_key', 'NODE_OPTIONS'])
    assert.equal(env[k], undefined);
  assert.equal(env.PATH, '/bin');
  assert.match(env.LOCAL_EMBEDDING_MODEL!, /e5-small/);
});

it('keeps new Node processes offline even with fresh execArgv', () => {
  const env = benchEnv('/fixture/dataset', process.env, true);
  const output = execFileSync(
    process.execPath,
    [
      '-e',
      "fetch('data:text/plain,unexpected').then(()=>process.exit(1),e=>console.log(e.message))",
    ],
    { env, encoding: 'utf8' },
  );
  assert.match(output, /Offline benchmark/);
});

it('requires the same corpus, model and indexer to reuse a database', () => {
  const key = indexFingerprint('one', 'weights', 'policy');
  assert.notEqual(key, indexFingerprint('two', 'weights', 'policy'));
  assert.notEqual(key, indexFingerprint('one', 'different', 'policy'));
  assert.notEqual(key, indexFingerprint('one', 'weights', 'different'));
});
it('keeps the first 20 working examples per language, without sorting numeric IDs', () => {
  const qs = ['en', 'ru'].flatMap((lang) =>
    Array.from({ length: 25 }, (_, i) => ({
      id: String(25 - i),
      lang,
      text: 'q',
      judgments: [{ id: 'a', grade: 1 }],
    })),
  );
  const sample = selectQueries(qs, 'quick', 'mixed');
  assert.deepEqual(sample, [...qs.slice(0, 20), ...qs.slice(25, 45)]);
  assert.equal(selectQueries(qs, 'work', 'mixed').length, 50);
  assert.equal(selectQueries(qs, 'xquad', 'ru').length, 25);
  assert.throws(() => selectQueries([...qs, ...qs], 'work', 'mixed'));
});
it('uses nearest ranks for tails and reports small samples without a p95', () => {
  assert.deepEqual(timing([3, 1]), { n: 2, p50: 2, observations: [3, 1] });
  assert.deepEqual(timing(Array.from({ length: 100 }, (_, i) => i + 1)), {
    n: 100,
    p50: 50.5,
    p95: 95,
  });
});
it('only scores held-out examples on an explicit control run', () => {
  const fixtures = { 'golden-set.json': 'work example', 'control.json': 'sealed example' };
  for (const action of ['quick', 'work', 'load', 'xquad']) {
    assert.equal(fixtures[queryFile(action)], 'work example');
  }
  assert.equal(fixtures[queryFile('control')], 'sealed example');
});
