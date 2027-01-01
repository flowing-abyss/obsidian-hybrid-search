import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { asciiSnippet } from '../src/storage/prefix-snippet.js';

it('matches native FTS5 windows across sentence bonuses, ties, prefixes, and the token cap', () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      `CREATE VIRTUAL TABLE f USING fts5(title, aliases, content, tokenize="unicode61 tokenchars '+#'")`,
    );
    const insert = db.prepare('INSERT INTO f(title, content) VALUES (?, ?)');
    const native = db
      .prepare("SELECT snippet(f,2,'[',']','...',?) FROM f WHERE rowid=? AND f MATCH ?")
      .pluck();
    for (const width of [10, 11, 63, 64, 75, 100]) {
      const gap = 'xx '.repeat(width + 20);
      for (const [text, word] of [
        ['foo ' + gap + ' foo. x foo foo', 'foo'],
        [gap + '. foo ' + gap + ' foo. foo foo', 'foo'],
        ['foo '.repeat(2 * width) + '. x foo foo', 'foo'],
        [' #+FOO '.repeat(2 * width) + gap + ' #+foo', '#+F'],
        ['C++ A+B '.repeat(width) + ' ++foo', 'c++'],
        [gap + '.\r\n   Foo: +foo #foo Foo', '+'],
        ['xfoo _bar no match ' + gap, 'foo'],
        ['---' + gap + 'foo2 ' + gap + ' foo...', 'foo'],
        ['  ', 'heading'],
      ] as const) {
        const id = BigInt(insert.run(word, text).lastInsertRowid);
        const query = `"${word}"*`;
        const actual = asciiSnippet(text, query, '[', ']', width);
        assert.equal(actual?.snippet, native.get(width, id, query));
        if (actual && actual.offset >= 0)
          assert.ok(text.slice(actual.offset).toLowerCase().startsWith(word.toLowerCase()));
      }
    }
    for (const [text, query] of [
      ['café', '"cafe"*'],
      ['x\0y', '"x"*'],
      ['foo', '"foo"* OR "x"*'],
      ['foo bar', '"foo-bar"*'],
    ] as const)
      assert.equal(asciiSnippet(text, query, '[', ']', 10), undefined);
  } finally {
    db.close();
  }
});
