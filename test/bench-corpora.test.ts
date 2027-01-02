import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

it('builds and verifies multilingual fixtures offline without PyArrow', () => {
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const run = spawnSync(python, ['-B', '-S', 'eval/bench/test_corpora.py'], { encoding: 'utf8' });
  expect(run.status, run.error?.message ?? run.stderr).toBe(0);
});
