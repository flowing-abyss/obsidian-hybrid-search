import type Database from 'better-sqlite3';
import type { PreparedIndexNote } from './db.js';
import { digest, withProjection } from './document-text.js';

type DB = Database.Database;

// This optional extension is created under the existing publication lease.
// A Markdown-only index needs no migration or repair.
export function hasPages(db: DB) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pdf_pages'").get();
}

export function publishPages(db: DB, noteId: number, note: PreparedIndexNote) {
  if (!note.pdf) return;
  if (!hasPages(db))
    db.exec(`
    CREATE TABLE pdf_pages(
      id INTEGER PRIMARY KEY,note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      page INTEGER NOT NULL,start INTEGER NOT NULL,end INTEGER NOT NULL,
      hash TEXT NOT NULL,ocr INTEGER NOT NULL,unreadable INTEGER NOT NULL,parts TEXT,
      UNIQUE(note_id,page));
    CREATE TABLE pdf_inputs(
      chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
      digest TEXT NOT NULL);
    CREATE VIRTUAL TABLE pdf_fts USING fts5(content,content='',contentless_delete=1,
      tokenize="unicode61 tokenchars '+#'");
    CREATE TRIGGER pdf_ai AFTER INSERT ON pdf_pages BEGIN
      INSERT INTO pdf_fts(rowid,content) VALUES(new.id,ohs_projection());
    END;
    CREATE TRIGGER pdf_ad AFTER DELETE ON pdf_pages BEGIN
      DELETE FROM pdf_fts WHERE rowid=old.id;
    END;
  `);
  db.prepare('DELETE FROM pdf_pages WHERE note_id=?').run(noteId);
  const add = db.prepare(
    'INSERT INTO pdf_pages(note_id,page,start,end,hash,ocr,unreadable,parts) VALUES(?,?,?,?,?,?,?,?)',
  );
  for (const [i, span] of note.pdf.entries()) {
    const text = note.content.slice(span.start, span.end);
    withProjection(db, text, () =>
      add.run(
        noteId,
        i + 1,
        span.start,
        span.end,
        digest(text),
        Number(span.ocr),
        Number(!!span.unreadable),
        span.parts ? JSON.stringify(span.parts) : null,
      ),
    );
  }
}
