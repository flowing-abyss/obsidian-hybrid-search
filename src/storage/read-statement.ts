import type Database from 'better-sqlite3';

// Repeated filtered searches otherwise spend a significant fraction of their
// time compiling the same SELECT. Keep only SQL shapes on the owning connection.
// Bind all inputs at execution and never change pluck/raw modes on shared reads.
const statements = new WeakMap<Database.Database, Map<string, Database.Statement<unknown[]>>>();
export function prepareRead<Row = unknown>(db: Database.Database, sql: string) {
  let batch = statements.get(db);
  if (!batch) {
    batch = new Map();
    statements.set(db, batch);
  }
  let read = batch.get(sql);
  if (!read || read.busy) {
    read = db.prepare(sql);
    if (batch.size >= 24) batch.clear();
    batch.set(sql, read);
  }
  return read as Pick<Database.Statement<unknown[], Row>, 'get' | 'all' | 'iterate'>;
}
