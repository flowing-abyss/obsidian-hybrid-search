import assert from 'node:assert/strict';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { dbFile, parseCatalog, readJson } from './runtime.js';

export interface IndexStats {
  docs: number;
  chunks: number;
  vectors: number;
  digest: string;
  reused: boolean;
  generation: number;
  ms: number;
  peakRssKiB: number;
  sqlite: number;
  wal: number;
  markers?: string[];
  terms?: string;
  changed?: { indexed: number; skipped: number; errors: unknown[] };
}

// All timed mutations run on an isolated copy. The clean reference has the same
// six changes but has never seen the original database.
export function updateBatch(
  vault: string,
  build: (dir: string, action: 'incremental' | 'full') => IndexStats,
) {
  const [a, b, c, d, e, f] = [...parseCatalog(vault).keys()].sort((x, y) =>
    Buffer.compare(Buffer.from(x), Buffer.from(y)),
  );
  assert(a && b && c && d && e && f);
  const patch = { delete: [a, b], edit: [c, d], addFrom: [e, f] };
  const parent = path.dirname(vault);
  const original = readJson<IndexStats>(path.join(parent, 'index.json'));
  assert.equal(
    statSync(path.join(vault, dbFile + '-wal'), { throwIfNoEntry: false })?.size ?? 0,
    0,
    'Uncheckpointed source database',
  );
  const scratch = mkdtempSync(path.join(parent, '.batch-'));
  const dataset = path.join(scratch, 'dataset');
  try {
    copyFileSync(path.join(parent, 'manifest.json'), path.join(scratch, 'manifest.json'));
    cpSync(vault, dataset, { recursive: true, preserveTimestamps: true });
    // Copying changes ctime. Synchronize metadata before timing the six mutations.
    const synced = build(dataset, 'incremental');
    assert.deepEqual(synced.changed, { indexed: 0, skipped: original.docs, errors: [] });
    assert.equal(synced.digest, original.digest);
    for (const name of patch.delete) unlinkSync(path.join(dataset, name));
    for (const name of patch.edit)
      appendFileSync(path.join(dataset, name), '\nOhsbenchrevision v1.\n');
    for (const name of patch.addFrom)
      copyFileSync(path.join(dataset, name), path.join(dataset, 'added-' + name));
    const incremental = build(dataset, 'incremental');
    assert.deepEqual(incremental.changed, { indexed: 4, skipped: original.docs - 4, errors: [] });
    assert.equal(incremental.docs, original.docs);
    assert.deepEqual(incremental.markers, patch.edit);
    // A checkpoint was required before the worker closed SQLite.
    renameSync(path.join(dataset, dbFile), path.join(scratch, 'previous.db'));
    for (const suffix of ['-wal', '-shm'])
      rmSync(path.join(dataset, dbFile + suffix), { force: true });
    const clean = build(dataset, 'full');
    assert.equal(
      incremental.digest,
      clean.digest,
      'Incremental documents/chunks/vectors differ from a fresh build',
    );
    assert.deepEqual(incremental.markers, clean.markers);
    assert.equal(incremental.terms, clean.terms);
    return { patch, synced, incremental, clean };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
