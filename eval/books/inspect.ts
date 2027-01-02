import type { Database } from 'better-sqlite3';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { sha } from '../bench/runtime.js';
import { manifest, verifyVault } from './corpus.js';

interface Page {
  text: string;
  ocr: boolean;
  unreadable?: boolean;
}

// Run in a separate process to avoid warming any search preview cache.
export async function inspect(vault: string, url: (name: string) => string) {
  const data = await verifyVault(vault);
  assert(data.mixed);
  const { openDb, closeDb } = (await import(
    url('storage/db')
  )) as typeof import('../../src/storage/db.js');
  const { readPdf } = (await import(url('search/pdf'))) as {
    readPdf: (name: string, page: number) => Promise<string>;
  };
  const { extractPdf } = (await import(url('content/pdf'))) as {
    extractPdf: (bytes: Uint8Array, signal: AbortSignal) => Promise<{ pages: Page[] }>;
  };
  const db = openDb();
  const results = [];
  try {
    for (const [id, book] of Object.entries(manifest)) {
      const name = id + '.pdf';
      const page = Math.ceil(book.pages / 2);
      const start = performance.now();
      await readPdf(name, page);
      const second = performance.now();
      await readPdf(name, page);
      const finish = performance.now();
      const bytes = await readFile(path.join(vault, name));
      const decoded = performance.now();
      const { pages } = await extractPdf(bytes, new AbortController().signal);
      const ms = performance.now() - decoded;
      assert.equal(pages.length, book.pages);
      const mismatches = verifyPages(db, name, pages);
      results.push({
        name,
        page,
        pages: pages.length,
        readMs: second - start,
        repeatMs: finish - second,
        binaryMs: decoded - finish,
        extractMs: ms,
        ocr: pages.filter((p) => p.ocr).length,
        unreadable: pages.filter((p) => p.unreadable).length,
        mismatches,
      });
    }
  } finally {
    closeDb();
  }
  return results;
}

function verifyPages(db: Database, name: string, pages: Page[]) {
  const stored = db
    .prepare(
      'SELECT p.page,p.hash FROM pdf_pages p JOIN notes n ON n.id=p.note_id WHERE n.path=? ORDER BY p.page',
    )
    .all(name) as { page: number; hash: string }[];
  assert.equal(stored.length, pages.length);
  return stored.filter((row) => sha(pages[row.page - 1]!.text) !== row.hash).map((row) => row.page);
}
