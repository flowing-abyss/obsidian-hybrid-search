import Database from 'better-sqlite3';
import { withSqliteNativeBinding } from '../runtime/sqlite-binding.js';
import { asciiSnippet } from './prefix-snippet.js';

// SQLite may prefer a later window containing more distinct terms.
// Locate its marked hits, discounting the delimiters on earlier pages.
function windowOffset(marked: string, snippet: string, start: string, end: string): number {
  const window = snippet.replace(/^\.\.\.|\.\.\.$/g, '');
  const index = marked.indexOf(window);
  if (index < 0 || !window.includes(start)) return -1;
  let first = -1;
  let removed = 0;
  for (let pos = marked.indexOf(start); pos >= 0 && pos < index + window.length;) {
    const close = marked.indexOf(end, pos + start.length);
    if (close < 0) break;
    if (pos >= index) {
      if (first < 0) first = pos - removed;
      const hit = marked.slice(pos, close + end.length);
      if (marked.indexOf(hit) === marked.lastIndexOf(hit)) return pos - removed;
    }
    removed += start.length + end.length;
    pos = marked.indexOf(start, close + end.length);
  }
  return first;
}

// Match the entire selected window. Its opening words can occur in an
// unrelated chunk. Indices in JS and in the projection are both UTF-16.
function firstHit(text: string, snippet: string, start: string, end: string) {
  const window = snippet.replace(/^\.\.\.|\.\.\.$/g, '');
  const hit = window.indexOf(start);
  if (hit < 0) return -1;
  if (!snippet.startsWith('...')) return hit;
  const plain = window.replaceAll(start, '').replaceAll(end, '');
  const pos = text.indexOf(plain);
  // A repeated plain window may begin inside an unrelated token. Ask FTS
  // for the original token boundaries only in that ambiguous case.
  if (pos < 0 || text.indexOf(plain, pos + 1) >= 0) return;
  return pos + hit;
}

// Contentless FTS returns NULL for snippet(). Use the same tokenizer and
// auxiliary functions over the selected row. Only terms and positions survive
// a call. The external-content view sees the verified projection synchronously.
function createRenderer() {
  const db = withSqliteNativeBinding((options) => new Database(':memory:', options));
  let current: string | null = null;
  db.function('projection', () => current);
  db.exec(`CREATE TABLE ids(id INTEGER PRIMARY KEY);
    CREATE VIEW source AS SELECT id,'' AS title,'' AS aliases,projection() AS content FROM ids;
    CREATE VIRTUAL TABLE fragment USING fts5(title,aliases,content,content='source',content_rowid='id',tokenize="unicode61 tokenchars '+#'")`);
  const add = db.prepare('INSERT INTO ids VALUES(?)');
  const write = db.prepare('INSERT INTO fragment(rowid,title,aliases,content) VALUES(?,?,?,?)');
  const render = db
    .prepare(
      "SELECT snippet(fragment,2,?,?,'...',?) FROM fragment WHERE rowid=? AND fragment MATCH ?",
    )
    .pluck();
  const highlight = db
    .prepare('SELECT highlight(fragment,2,?,?) FROM fragment WHERE rowid=? AND fragment MATCH ?')
    .pluck();
  const positions = new Map<string, bigint>();
  let size = 0;
  function clear() {
    db.exec("INSERT INTO fragment(fragment) VALUES('delete-all');DELETE FROM ids");
    positions.clear();
    size = 0;
  }
  function match(
    row: { title: string; aliases: string | null },
    hash: string,
    text: string,
    query: string,
    start: string,
    end: string,
    tokens: number,
    locate = false,
  ) {
    const key = JSON.stringify([hash, row.title, row.aliases]);
    const length = text.length + key.length;
    // Keep the same bounded working set as the burst of verified
    // projections. Only token positions live here, never Markdown.
    const budget = 6 * 1024 * 1024;
    let id = positions.get(key);
    if (id === undefined) {
      if (positions.size >= 128 || size + length > budget) clear();
      // A JS number binds as REAL. FTS5 needs an INTEGER for rowid equality.
      id = BigInt(positions.size + 1);
      add.run(id);
      write.run(id, row.title, row.aliases, text);
      positions.set(key, id);
      size += length;
    }
    current = text;
    try {
      const snippet = (render.get(start, end, tokens, id, query) as string | undefined) ?? '';
      const offset = locate ? undefined : firstHit(text, snippet, start, end);
      if (offset !== undefined) return { snippet, offset };
      const marked = highlight.get(start, end, id, query) as string | undefined;
      if (!marked) return { snippet, offset: -1 };
      if (locate) return { snippet, offset: windowOffset(marked, snippet, start, end) };

      // Even the marked window can recur with a different sentence bonus.
      // FTS5 scores token positions from the index. Prefix each highlighted
      // token in the temporary view with its UTF-16 position, preserving
      // token counts and sentence boundaries. Never expose the tagged text.
      let removed = 0;
      current = marked.replaceAll(end, '').replaceAll(start, (_match, pos: number) => {
        const at = pos - removed;
        removed += start.length;
        return `q${at}q`;
      });
      const tagged = render.get(start, end, tokens, id, query) as string;
      const from = tagged.indexOf(start) + start.length;
      const position = /^q(\d+)q/.exec(tagged.slice(from));
      return { snippet, offset: position ? Number(position[1]) : -1 };
    } finally {
      current = null;
      if (size > budget) clear();
    }
  }
  return { db, match };
}
let renderer: ReturnType<typeof createRenderer> | undefined;
export function closeRenderer() {
  renderer?.db.close();
  renderer = undefined;
}
export function renderMatch(...args: Parameters<ReturnType<typeof createRenderer>['match']>) {
  const [, , text, query, start, end, tokens, paged] = args;
  if (!paged) {
    const match = asciiSnippet(text, query, start, end, tokens);
    if (match) return match;
  }
  renderer ??= createRenderer();
  return renderer.match(...args);
}
