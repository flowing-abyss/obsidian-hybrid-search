import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import { afterEach, beforeEach, it } from 'vitest';
import type { PreparedIndexNote } from '../src/storage/db.js';
import { createIndexOwnership } from '../src/storage/index-ownership.js';

const vault = mkdtempSync(path.join(tmpdir(), 'ohs-schema-migration-'));
process.env.OBSIDIAN_VAULT_PATH = vault;
const storage = await import('../src/storage/db.js');
const rebuild = await import('../src/storage/index-rebuild.js');
const dbPath = path.join(vault, '.obsidian-hybrid-search.db');
const originalPath = 'cafe\u0301.md';
const original: PreparedIndexNote = {
  path: originalPath,
  title: 'Original',
  tags: ['retained'],
  aliases: ['old alias'],
  frontmatter: { status: 'published' },
  content: 'original searchable knowledge',
  mtime: 1,
  hash: 'original',
  chunks: [{ text: 'original searchable knowledge', embedding: new Float32Array([1, 0, 0, 0]) }],
};
const references = {
  links: ['target.md'],
  markdownLinks: ['target.md'],
  urls: ['https://example.com/retained'],
};

function claimWriter() {
  const request = randomUUID();
  storage.requestForegroundIndex(request);
  const lease = storage.claimIndexLease(request, 'foreground');
  storage.cancelForegroundIndexRequest(request);
  assert.ok(lease);
  return lease;
}

function rawConnection() {
  const db = new Database(dbPath);
  sqliteVec.load(db);
  return db;
}

function legacySnapshot(db: Database.Database) {
  return {
    schema: db
      .prepare(
        `SELECT sql FROM main.sqlite_schema
      WHERE tbl_name IN ('notes','chunks','notes_fts_bm25','notes_fts_fuzzy','vec_chunks')
      ORDER BY type,name`,
      )
      .all(),
    notes: db.prepare('SELECT * FROM notes ORDER BY id').all(),
    chunks: db.prepare('SELECT * FROM chunks ORDER BY id').all(),
    children: Object.fromEntries(
      [
        'note_aliases',
        'note_tags',
        'note_frontmatter_fields',
        'links',
        'markdown_links',
        'note_urls',
        'event_log',
        'main.index_rebuild',
        'main.index_rebuild_notes',
        'main.index_rebuild_chunks',
      ].map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    ),
    vectors: db
      .prepare('SELECT chunk_id,hex(embedding) AS bytes FROM vec_chunks ORDER BY chunk_id')
      .all(),
    settings: db.prepare('SELECT key,value FROM settings ORDER BY key').all(),
    fts: db.prepare("SELECT rowid FROM notes_fts_bm25 WHERE notes_fts_bm25 MATCH 'original'").all(),
  };
}

function columns(db: Database.Database, table: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (row) => row.name,
  );
}

beforeEach(() => {
  mkdirSync(vault, { recursive: true });
  // Written independently of today's bootstrap, including external-content FTS
  // and a persistent staging area left behind by a crashed legacy writer.
  const db = rawConnection();
  try {
    db.exec(`
      CREATE TABLE notes(id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, title TEXT,
        tags TEXT, content TEXT, mtime REAL, hash TEXT, aliases TEXT,
        frontmatter TEXT NOT NULL DEFAULT '', embedding_context TEXT);
      CREATE TABLE chunks(id INTEGER PRIMARY KEY, note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL, text TEXT NOT NULL, heading_path TEXT,
        embedding_status TEXT NOT NULL DEFAULT 'ok', char_start INTEGER, char_end INTEGER, source_spans TEXT);
      CREATE TABLE links(from_path TEXT, to_path TEXT, PRIMARY KEY(from_path,to_path));
      CREATE TABLE markdown_links(from_path TEXT, to_path TEXT, PRIMARY KEY(from_path,to_path));
      CREATE TABLE note_urls(from_path TEXT, url TEXT, position INTEGER, PRIMARY KEY(from_path,url));
      CREATE TABLE note_aliases(note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE, alias TEXT, alias_norm TEXT, PRIMARY KEY(note_id,alias));
      CREATE TABLE note_tags(note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE, tag TEXT, tag_norm TEXT, PRIMARY KEY(note_id,tag));
      CREATE TABLE note_frontmatter_fields(note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE,
        field TEXT, value TEXT, value_norm TEXT, PRIMARY KEY(note_id,field,value));
      CREATE TABLE event_log(id INTEGER PRIMARY KEY, action TEXT NOT NULL, path TEXT NOT NULL, timestamp TEXT NOT NULL);
      CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
      INSERT INTO settings VALUES ('index_schema_version','1'),('index_ownership_schema','1'),
        ('fts_schema_version','3'),('db_version','42'),('embedding_dim','4'),('embedding_model','model-A'),
        ('ignore_patterns','["private/**"]'),('custom','retained');
      CREATE VIRTUAL TABLE vec_chunks USING vec0(chunk_id INTEGER PRIMARY KEY,embedding float[4]);
      CREATE VIRTUAL TABLE notes_fts_bm25 USING fts5(title, aliases, content, content='notes', content_rowid='id',
        tokenize = "unicode61 tokenchars '+#'");
      CREATE VIRTUAL TABLE notes_fts_fuzzy USING fts5(title, aliases, content='notes', content_rowid='id', tokenize='trigram');
      CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts_bm25(rowid,title,aliases,content) VALUES(new.id,new.title,new.aliases,new.content);
        INSERT INTO notes_fts_fuzzy(rowid,title,aliases) VALUES(new.id,new.title,new.aliases);
      END;
      INSERT INTO notes VALUES(1,'target.md','Target','[]','target',1,'target',NULL,'',NULL),
        (2,'${originalPath}','Original','["retained"]','original searchable knowledge',1,'original','["old alias"]','status: published',NULL);
      INSERT INTO chunks(id,note_id,chunk_index,text) SELECT id,id,0,content FROM notes;
      INSERT INTO vec_chunks VALUES(1,'[0,1,0,0]'),(2,'[1,0,0,0]');
      INSERT INTO note_aliases VALUES(2,'old alias','old alias');
      INSERT INTO note_tags VALUES(2,'retained','retained');
      INSERT INTO note_frontmatter_fields VALUES(2,'status','published','published');
      INSERT INTO links VALUES('${originalPath}','target.md');
      INSERT INTO markdown_links SELECT * FROM links;
      INSERT INTO note_urls VALUES('${originalPath}','https://example.com/retained',0);
      INSERT INTO event_log VALUES(1,'added','${originalPath}','2026-01-01');
      CREATE TABLE index_rebuild(run_id TEXT PRIMARY KEY, target_json TEXT NOT NULL);
      CREATE TABLE index_rebuild_notes(run_id TEXT REFERENCES index_rebuild(run_id) ON DELETE CASCADE,
        path TEXT, note_json TEXT, frontmatter_raw TEXT, mtime REAL, size INTEGER,
        references_json TEXT, PRIMARY KEY(run_id,path));
      CREATE TABLE index_rebuild_chunks(run_id TEXT,path TEXT,ordinal INTEGER,
        chunk_json TEXT,embedding BLOB,PRIMARY KEY(run_id,path,ordinal),
        FOREIGN KEY(run_id,path) REFERENCES index_rebuild_notes(run_id,path) ON DELETE CASCADE);
      INSERT INTO index_rebuild VALUES ('old','{}');
      INSERT INTO index_rebuild_notes VALUES ('old','abandoned.md','{"content":"abandoned"}','',1,9,NULL);
      INSERT INTO index_rebuild_chunks VALUES ('old','abandoned.md',0,'{"text":"abandoned"}',X'00');
    `);
    createIndexOwnership(db);
  } finally {
    db.close();
  }
});

afterEach(() => {
  storage.closeDb();
  rmSync(vault, { recursive: true, force: true });
});

function stageOriginal(lease: ReturnType<typeof claimWriter>) {
  const id = rebuild.beginRebuild(lease, {
    modelName: 'model-A',
    embeddingDim: 4,
    metadata: { vaultPath: vault, apiBaseUrl: '', apiModel: '' },
  });
  const target: PreparedIndexNote = {
    path: 'target.md',
    title: 'Target',
    tags: [],
    content: 'target',
    hash: 'target',
    mtime: 1,
    chunks: [{ text: 'target', embedding: new Float32Array([0, 1, 0, 0]) }],
  };
  rebuild.stageRebuildNote(lease, id, target, '', { mtimeMs: 1, size: 6 }, 'none');
  rebuild.setRebuildReferences(lease, id, target.path, { links: [], markdownLinks: [], urls: [] });
  rebuild.stageRebuildNote(
    lease,
    id,
    original,
    '\nstatus: published',
    { mtimeMs: 1, size: 29 },
    'none',
  );
  rebuild.setRebuildReferences(lease, id, original.path, references);
  return id;
}

function makeUnversioned(db: Database.Database): void {
  db.exec(`ALTER TABLE notes DROP COLUMN embedding_context;
    ALTER TABLE chunks DROP COLUMN source_spans;
    DELETE FROM settings WHERE key='index_schema_version'`);
}

it.each(['1', 'unversioned'])(
  'requires an explicit full rebuild for %s and preserves a pinned reader',
  (version) => {
    const raw = rawConnection();
    if (version === 'unversioned') makeUnversioned(raw);
    const before = legacySnapshot(raw);
    assert.equal(before.vectors.length, 2);
    assert.deepEqual(before.children.links, [{ from_path: originalPath, to_path: 'target.md' }]);
    raw.close();
    const bytes = readFileSync(dbPath);
    assert.throws(() => storage.openDb(), /ohs reindex --force/);
    assert.deepEqual(readFileSync(dbPath), bytes);

    const db = storage.openDb({ rebuild: true });
    const lease = claimWriter();
    const reader = rawConnection();
    try {
      reader.exec('BEGIN');
      const id = stageOriginal(lease);
      assert.deepEqual(legacySnapshot(reader), before);
      rebuild.publishRebuild(lease, id);
      assert.deepEqual(legacySnapshot(reader), before);
      reader.exec('COMMIT');
      assert.equal(
        reader.prepare("SELECT value FROM settings WHERE key='index_schema_version'").pluck().get(),
        '2',
      );
    } finally {
      reader.close();
    }
    assert.equal(storage.getDbVersion(), 43);
    assert.equal(storage.readIndexOwner().token, lease.token);
    assert.equal(
      db.prepare("SELECT value FROM settings WHERE key='custom'").pluck().get(),
      'retained',
    );
    assert.equal(
      db.prepare("SELECT value FROM settings WHERE key='ignore_patterns'").pluck().get(),
      '["private/**"]',
    );
    assert.deepEqual(
      db.prepare("SELECT name FROM main.sqlite_schema WHERE name LIKE 'index_rebuild%'").all(),
      [],
    );
    for (const table of [
      'links',
      'markdown_links',
      'note_urls',
      'note_aliases',
      'note_tags',
      'note_frontmatter_fields',
      'event_log',
    ]) {
      assert.deepEqual(
        db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
        before.children[table],
      );
    }
    assert.deepEqual(
      db
        .prepare(
          "SELECT path FROM notes WHERE id IN (SELECT rowid FROM notes_fts_bm25 WHERE notes_fts_bm25 MATCH 'knowledge') ORDER BY path",
        )
        .pluck()
        .all(),
      [originalPath],
    );
    assert.deepEqual(
      db.prepare('SELECT chunk_id,hex(embedding) AS bytes FROM vec_chunks ORDER BY chunk_id').all(),
      before.vectors,
    );
    assert.deepEqual(
      db.prepare('SELECT path,title,tags,aliases,mtime,hash FROM notes ORDER BY id').all(),
      [
        { path: 'target.md', title: 'Target', tags: '[]', aliases: null, mtime: 1, hash: 'target' },
        {
          path: originalPath,
          title: 'Original',
          tags: '["retained"]',
          aliases: '["old alias"]',
          mtime: 1,
          hash: 'original',
        },
      ],
    );
    assert.ok(columns(db, 'notes').includes('embedding_context'));
    assert.ok(columns(db, 'chunks').includes('source_spans'));
    const added: PreparedIndexNote = {
      ...original,
      path: 'added.md',
      content: 'text',
      hash: 'added',
      embeddingContext: 'context',
      chunks: [
        {
          text: 'text',
          embedding: new Float32Array([0, 1, 0, 0]),
          charStart: 0,
          charEnd: 4,
          sourceSpans: [[0, 4]],
        },
      ],
    };
    storage.commitIndexedNote(lease, added, { modelName: 'model-A' }, references);
    assert.equal(
      db.prepare("SELECT embedding_context FROM notes WHERE path='added.md'").pluck().get(),
      'context',
    );
    assert.equal(
      db
        .prepare(
          "SELECT source_spans FROM chunks JOIN notes n ON n.id=note_id WHERE n.path='added.md'",
        )
        .pluck()
        .get(),
      '[[0,4]]',
    );

    const id = rebuild.beginRebuild(lease, {
      modelName: 'model-A',
      embeddingDim: 4,
      metadata: { vaultPath: vault, apiBaseUrl: '', apiModel: '' },
    });
    rebuild.stageRebuildNote(lease, id, added, '', { mtimeMs: 1, size: 4 }, 'none');
    rebuild.setRebuildReferences(lease, id, added.path, references);
    rebuild.publishRebuild(lease, id);
    assert.deepEqual(db.prepare('SELECT path FROM notes').all(), [{ path: 'added.md' }]);
    assert.equal(db.prepare('SELECT count(*) FROM vec_chunks').pluck().get(), 1);
    assert.equal(
      db
        .prepare("SELECT count(*) FROM notes_fts_bm25 WHERE notes_fts_bm25 MATCH 'text'")
        .pluck()
        .get(),
      1,
    );
    assert.equal(db.prepare('PRAGMA integrity_check').pluck().get(), 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    storage.releaseIndexLease(lease);

    db.exec(`CREATE TRIGGER reject_repeat_migration BEFORE INSERT ON settings
    WHEN new.key='index_schema_version'
    BEGIN SELECT RAISE(ABORT, 'migration repeated'); END`);
    storage.openDb();
    assert.equal(storage.getNoteByPath('added.md')?.hash, 'added');
  },
);

it.each(['index_schema_version', 'embedding_model'])(
  'rolls back the old schema and active rows on a failed %s write, then retries',
  (key) => {
    const raw = rawConnection();
    if (key === 'index_schema_version') makeUnversioned(raw);
    const before = legacySnapshot(raw);
    raw.exec(`CREATE TRIGGER reject_migration BEFORE INSERT ON settings
    WHEN new.key='${key}'
    BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END`);
    try {
      storage.openDb({ rebuild: true });
      const lease = claimWriter();
      const id = stageOriginal(lease);
      assert.throws(() => rebuild.publishRebuild(lease, id), /injected migration failure/);
      storage.releaseIndexLease(lease);
      storage.closeDb();
      assert.deepEqual(legacySnapshot(raw), before);
      assert.equal(raw.prepare('SELECT token FROM index_owner').pluck().get(), null);
      raw.exec('DROP TRIGGER reject_migration');
      assert.throws(() => storage.openDb(), /ohs reindex --force/);
      storage.openDb({ rebuild: true });
      const retry = claimWriter();
      rebuild.publishRebuild(retry, stageOriginal(retry));
      storage.releaseIndexLease(retry);
      assert.equal(storage.getDbVersion(), 43);
      assert.equal(storage.getNoteByPath(originalPath)?.title, 'Original');
    } finally {
      raw.close();
    }
  },
);

it('refuses even a forced rebuild of an unknown schema before enabling WAL or ownership', () => {
  const raw = rawConnection();
  raw.exec(
    "UPDATE settings SET value='99' WHERE key='index_schema_version'; DROP TABLE index_owner; DROP TABLE index_waiters",
  );
  raw.close();
  const bytes = readFileSync(dbPath);
  for (const rebuild of [true, false]) {
    assert.throws(() => storage.openDb({ rebuild }), /unsupported index schema/i);
    assert.deepEqual(readFileSync(dbPath), bytes);
  }
});

it('rejects a stale publisher and rechecks the schema inside publication', () => {
  const db = storage.openDb({ rebuild: true });
  const lease = claimWriter();
  const id = stageOriginal(lease);
  const before = legacySnapshot(db);
  storage.releaseIndexLease(lease);
  const successor = claimWriter();
  assert.throws(() => rebuild.publishRebuild(lease, id), /ownership/i);
  assert.deepEqual(legacySnapshot(db), before);
  db.exec("UPDATE settings SET value='99' WHERE key='index_schema_version'");
  assert.throws(() => rebuild.publishRebuild(successor, id), /unsupported index schema/i);
  db.exec("UPDATE settings SET value='1' WHERE key='index_schema_version'");
  assert.deepEqual(legacySnapshot(db), before);
  storage.releaseIndexLease(successor);
});

it('does not authorize a later schema transition on a regular connection', () => {
  storage.openDb({ rebuild: true });
  const writer = claimWriter();
  rebuild.publishRebuild(writer, stageOriginal(writer));
  storage.releaseIndexLease(writer);

  const db = storage.openDb();
  const next = claimWriter();
  const id = stageOriginal(next);
  db.exec("UPDATE settings SET value='1' WHERE key='index_schema_version'");
  assert.throws(() => rebuild.publishRebuild(next, id), /ohs reindex --force/);
  assert.equal(storage.getDbVersion(), 43);
  storage.releaseIndexLease(next);
});

it.each(['background', 'foreground'] as const)(
  'waits for an active %s owner before upgrading the old schema',
  (mode) => {
    const raw = rawConnection();
    const owner = createIndexOwnership(raw);
    const request = randomUUID();
    if (mode === 'foreground') owner.requestForeground(request);
    const lease = owner.claim(request, mode);
    owner.cancelForegroundRequest(request);
    assert.ok(lease);
    const before = legacySnapshot(raw);
    try {
      assert.throws(() => storage.openDb({ rebuild: true }), storage.IndexInitializationBusyError);
      assert.deepEqual(legacySnapshot(raw), before);
      assert.equal(owner.read().token, lease.token);
      owner.release(lease);
      storage.openDb({ rebuild: true });
      assert.deepEqual(legacySnapshot(storage.getDb()), before);
      const writer = claimWriter();
      rebuild.publishRebuild(writer, stageOriginal(writer));
      storage.releaseIndexLease(writer);
      assert.equal(storage.getDbVersion(), 43);
    } finally {
      owner.release(lease);
      raw.close();
    }
  },
);

it('scrubs active legacy bodies and abandoned rebuild rows before freeing their pages', () => {
  const marker = 'legacy document with intermittent punctuation: '.repeat(400);
  const db = rawConnection();
  db.prepare('UPDATE notes SET content=?').run(marker);
  db.prepare('UPDATE index_rebuild_notes SET note_json=?').run(JSON.stringify({ content: marker }));
  db.close();
  const contains = () => readFileSync(dbPath).includes(marker.slice(0, 800));
  assert.ok(contains());
  storage.openDb({ rebuild: true });
  const writer = claimWriter();
  rebuild.publishRebuild(writer, stageOriginal(writer));
  storage.releaseIndexLease(writer);
  storage.closeDb();
  assert.ok(!contains());
});
