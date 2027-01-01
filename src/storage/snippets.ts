import Database from 'better-sqlite3';
import { withSqliteNativeBinding } from '../runtime/sqlite-binding.js';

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
    const budget = 2 * 1024 * 1024;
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
      const snippet = render.get(start, end, tokens, id, query) as string | undefined;
      const marked = locate
        ? (highlight.get(start, end, id, query) as string | undefined)
        : undefined;
      return { snippet: snippet ?? '', offset: marked?.indexOf(start) ?? -1 };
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
  renderer ??= createRenderer();
  return renderer.match(...args);
}
