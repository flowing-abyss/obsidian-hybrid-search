import { describe, expect, it } from 'vitest';
import { checkCli } from '../eval/bench/cli.js';
import type { SearchResult } from '../src/search/searcher.js';

const hit: SearchResult = {
  path: 'a.md',
  title: 'a',
  tags: [],
  aliases: [],
  rank: 1,
  snippet: 'note',
  score: 0.91,
  matchedBy: ['semantic'],
  scores: { semantic: 0.7, bm25: null, fuzzy_title: null, hybrid: 0.91 },
  links: [],
  backlinks: [],
  markdownLinks: [],
  markdownBacklinks: [],
  urls: [],
};
const warning =
  'Unable to refresh "https://huggingface.co/Xenova/multilingual-e5-small/resolve/main/tokenizer_config.json", using the previously cached copy: "Error: Offline benchmark"';
const rss = 'peakRssKiB=1234\n';
const cli = { status: 0, stdout: JSON.stringify([hit]), stderr: rss };

describe('offline CLI validation', () => {
  it('accepts tagged and untagged E5 caches with verified semantic output', () => {
    for (const stderr of [rss, warning + '\n\n' + rss, warning + '\r\n' + rss]) {
      expect(checkCli({ ...cli, stderr }, [hit], true).peakRssKiB).toBe(1234);
    }
  });
  it('keeps failures alongside the fallback warning fatal', () => {
    for (const error of [
      'Error: Offline benchmark',
      'SQLITE_ERROR: malformed MATCH',
      'Vector search failed',
      'unexpected fallback',
      'model missing',
      'Error: tokenizer',
      warning.replace('tokenizer_config', 'other'),
      warning + ' extra',
    ]) {
      expect(() =>
        checkCli({ ...cli, stderr: warning + '\n' + error + '\n' + rss }, [hit], true),
      ).toThrow();
    }
    expect(() => checkCli({ ...cli, stderr: warning + '\n' + rss }, [hit], false)).toThrow();
  });
  it('requires a valid process, JSON and memory measurement', () => {
    for (const change of [
      { error: new Error('timeout') },
      { status: 3 },
      { status: null },
      { stdout: 'broken' },
      { stdout: '{}' },
      { stdout: '[]' },
      { stderr: '' },
    ]) {
      expect(() => checkCli({ ...cli, ...change }, [hit], true)).toThrow();
    }
  });
  it('rejects silent model fallback even with matching ranks and snippets', () => {
    const fallback = { ...hit, scores: { ...hit.scores, semantic: null } };
    const result = { ...cli, stdout: JSON.stringify([fallback]) };
    expect(() => checkCli(result, [hit], true)).toThrow();
    expect(() => checkCli(result, [fallback], true)).toThrow();
  });
  it('compares the entire wire response against the API', () => {
    for (const change of [
      { score: 0.8 },
      { scores: { ...hit.scores, semantic: 0.1 } },
      { matchedBy: ['bm25'] },
      { rank: 2 },
      { snippet: 'wrong' },
      { path: 'b.md' },
      { primaryAnchorIndex: 1 },
    ]) {
      expect(() =>
        checkCli({ ...cli, stdout: JSON.stringify([{ ...hit, ...change }]) }, [hit], true),
      ).toThrow();
    }
  });
});
