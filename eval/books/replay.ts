import type { Database } from 'better-sqlite3';
import type { Question } from './corpus.js';
import { compare, type score } from './metrics.js';

// The only observable choice is between the product's first lexical page
// and its existing jump. Search order, inputs and candidates remain fixed.
export function evidenceChoice(db: Database) {
  const match = db.prepare(`SELECT 1 FROM pdf_fts
    JOIN pdf_pages p ON p.id=pdf_fts.rowid JOIN notes n ON n.id=p.note_id
    WHERE pdf_fts MATCH ? AND n.path=? AND p.page=? LIMIT 1`);
  const common = db.prepare('SELECT 1 FROM pdf_fts WHERE pdf_fts MATCH ? LIMIT 1 OFFSET 5');
  return (query: string, path: string, page: number) => {
    const words = query.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const [i, word] of words.entries()) {
      const term = '"' + word + '"';
      const identifier = word.length >= 3 && (/\p{N}/u.test(word) || /\p{Lu}.*\p{Lu}/u.test(word));
      if (identifier && !common.get(term) && match.get(term, path, page)) return 'identifier';
      const prev = words[i - 1];
      if (
        prev &&
        Math.min(prev.length, word.length) >= 3 &&
        Math.max(prev.length, word.length) >= 5 &&
        match.get('"' + prev + ' ' + word + '"', path, page)
      )
        return 'phrase';
    }
    return undefined;
  };
}

export function replay(
  check: ReturnType<typeof evidenceChoice>,
  q: Question,
  top?: { path: string; page?: number },
  lexical?: number,
) {
  if (!top?.page || !lexical) return;
  const start = performance.now();
  const reason = lexical === top.page ? 'same' : check(q.text, top.path, lexical);
  const ms = performance.now() - start;
  const chosen = reason ? lexical : top.page;
  return { lexical, chosen, reason: reason ?? 'default', ms };
}

type Observed = ReturnType<typeof score> & { replay?: ReturnType<typeof replay> };
export function replaySummary(rows: Observed[]) {
  const books = rows.filter((r) => r.query.path.endsWith('.pdf') && r.query.kind !== 'visual');
  function choose(key: 'lexical' | 'chosen') {
    const changed = books.map((row) => {
      const page = row.replay?.[key];
      const page1 = page
        ? Number(row.hit1 === 1 && Object.hasOwn(row.query.markers, page))
        : row.page1;
      return { ...row, page1 };
    });
    return { page1: changed.reduce((n, r) => n + r.page1, 0), ...compare(books, changed).page1 };
  }
  return {
    n: books.length,
    candidates: books.filter((r) => r.replay).length,
    default: books.reduce((n, r) => n + r.page1, 0),
    lexical: choose('lexical'),
    chosen: choose('chosen'),
  };
}
