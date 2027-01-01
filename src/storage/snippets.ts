import Database from 'better-sqlite3';
import { withSqliteNativeBinding } from '../runtime/sqlite-binding.js';

// Contentless FTS returns NULL for snippet(). Re-run just the selected row on
// the same SQLite build, with the same columns and tokenizer. Rollback keeps
// the scratch index empty between calls. It never lives in the vault.
function createRenderer() {
  const db = withSqliteNativeBinding((options) => new Database(':memory:', options));
  db.exec(
    `CREATE VIRTUAL TABLE fragment USING fts5(title,aliases,content,tokenize="unicode61 tokenchars '+#'")`,
  );
  const write = db.prepare('INSERT INTO fragment(rowid,title,aliases,content) VALUES(1,?,?,?)');
  const render = db
    .prepare("SELECT snippet(fragment,2,?,?,'...',?) FROM fragment WHERE fragment MATCH ?")
    .pluck();
  const highlight = db
    .prepare('SELECT highlight(fragment,2,?,?) FROM fragment WHERE fragment MATCH ?')
    .pluck();
  return { db, write, render, highlight };
}
let renderer: ReturnType<typeof createRenderer> | undefined;
export function closeRenderer() {
  renderer?.db.close();
  renderer = undefined;
}
export function renderMatch(
  row: { title: string; aliases: string | null },
  text: string,
  query: string,
  start: string,
  end: string,
  tokens: number,
  locate = false,
) {
  const { db, write, render, highlight } = (renderer ??= createRenderer());
  db.exec('BEGIN');
  try {
    write.run(row.title, row.aliases, text);
    const snippet = render.get(start, end, tokens, query) as string | undefined;
    const marked = locate ? (highlight.get(start, end, query) as string | undefined) : undefined;
    return { snippet: snippet ?? '', offset: marked?.indexOf(start) ?? -1 };
  } finally {
    db.exec('ROLLBACK');
  }
}
