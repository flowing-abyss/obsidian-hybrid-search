interface Statement {
  source: string;
  all: (...params: unknown[]) => unknown[];
  get: (...params: unknown[]) => unknown;
}

// Install once in the disposable search worker. The engine can recover
// from a failed FTS query and still return plausible vector hits.
export function watchSearchSql(db: { prepare(sql: string): object }) {
  const state = {
    vectorRows: 0,
    reset() {
      state.vectorRows = 0;
      failure = undefined;
    },
    check(id: string) {
      if (failure) throw new Error('SQL search failed for ' + id, { cause: failure });
    },
  };
  let failure: unknown;
  function observe<T>(read: () => T) {
    try {
      return read();
    } catch (error) {
      failure = error;
      throw error;
    }
  }
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1')) as Statement;
  const { all, get } = proto;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => observe(() => prepare(sql));
  proto.get = function (...params) {
    return observe(() => get.apply(this, params));
  };
  proto.all = function (...params) {
    const rows = observe(() => all.apply(this, params));
    if (this.source.includes('embedding MATCH')) state.vectorRows += rows.length;
    return rows;
  };
  return state;
}
