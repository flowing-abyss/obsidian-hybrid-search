import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { SearchResult } from '../../src/search/searcher.js';
import { E5 } from './runtime.js';

interface CliOutput {
  status: number | null;
  stderr: string;
  stdout: string;
  error?: Error;
}

// Transformers.js 4.4 tries to refresh this one versioned asset even when
// the four files prepared by CI are intact. Only the offline guard can emit
// this exact reason. A second diagnostic on the same line must still fail.
const cachedTokenizer =
  'Unable to refresh "https://huggingface.co/' +
  E5 +
  '/resolve/main/tokenizer_config.json", using the previously cached copy: "Error: Offline benchmark"';

export function cliDiagnostics(stderr: string, offline = false) {
  let peakRssKiB = 0;
  let cacheWarning = false;
  for (const line of stderr.split(/\r?\n/)) {
    if (!line) continue;
    if (offline && line === cachedTokenizer) {
      cacheWarning = true;
      continue;
    }
    const rss = /^peakRssKiB=(\d+)$/.exec(line);
    assert(rss && !peakRssKiB, 'Unexpected CLI diagnostic: ' + line);
    peakRssKiB = Number(rss[1]);
  }
  assert(Number.isSafeInteger(peakRssKiB) && peakRssKiB > 0, 'Missing CLI memory measurement');
  return { peakRssKiB, cacheWarning };
}

export function checkCli(result: CliOutput, expected: SearchResult[], offline: boolean) {
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const diagnostics = cliDiagnostics(result.stderr, offline);
  const rows = JSON.parse(result.stdout) as SearchResult[];
  assert(
    Array.isArray(rows) && rows.some((r) => Number.isFinite(r.scores?.semantic)),
    'Missing CLI semantic results',
  );
  // Compare as serialized, including individual scores, anchors and matchedBy.
  assert(
    isDeepStrictEqual(rows, JSON.parse(JSON.stringify(expected))),
    'CLI and API results differ',
  );
  return { ...diagnostics, rows };
}
