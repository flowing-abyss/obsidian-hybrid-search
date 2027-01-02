import { expect, it } from 'vitest';
import { watchSearchSql } from '../eval/bench/sql.js';

it('rejects swallowed SQL errors even if a different search stage succeeded', () => {
  class Query {
    constructor(readonly source: string) {}
    all() {
      return [1, 2];
    }
    get() {
      throw new Error('failed read');
    }
  }
  const db = {
    prepare(sql: string) {
      if (sql === 'bad') throw new Error('failed prepare');
      return new Query(sql);
    },
  };
  const sql = watchSearchSql(db);
  db.prepare('embedding MATCH ?').all();
  expect(sql.vectorRows).toBe(2);
  expect(() => db.prepare('bad')).toThrow('failed prepare');
  expect(() => sql.check('id')).toThrow('SQL search failed');
  sql.reset();
  expect(sql.vectorRows).toBe(0);
  expect(() => db.prepare('read').get()).toThrow('failed read');
  expect(() => sql.check('id')).toThrow('SQL search failed');
});
