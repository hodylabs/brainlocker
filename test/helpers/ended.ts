/**
 * A run that Cloudflare ends in the middle: after `left` calls to the database, KV, the index or the AI nothing is answered
 * any more. It does not throw, so no catch and no finally of the code under test runs, as in the real thing. A call that was
 * made is done. With `refuse` the run goes on, and every database query after the first `left` is refused instead.
 */
export async function endedAfter<E extends object>(env: E, left: number, work: (env: E) => Promise<unknown>, refuse = false): Promise<{ ended: boolean; calls: string[] }> {
  const calls: string[] = [];
  /** What the calls that were made answer. */
  const under: unknown[] = [];
  let ended = false;
  let end!: () => void;
  const over = new Promise<void>(r => { end = r; });
  let queries = 0;
  const step = (what: string, call: () => any, size = 0): any => {
    if (refuse) {
      if (size && (queries += size) > left) { ended = true; return Promise.reject(new Error("D1_ERROR: too many queries in one run")); }
      calls.push(what.replace(/\s+/g, " ").trim());
      return call();
    }
    if (!ended && calls.length < left) {
      calls.push(what.replace(/\s+/g, " ").trim());
      const answer = call();
      under.push(answer);
      return answer;
    }
    ended = true;
    end();
    return new Promise(() => {});
  };
  const statement = (sql: string, real: any): any => ({
    sql, real, bind: (...a: unknown[]) => statement(sql, real.bind(...a)),
    ...Object.fromEntries(["all", "run", "raw", "first"].map(m => [m, (...a: unknown[]) => step(sql, () => real[m](...a), 1)])),
  });
  const db = (real: any) => ({
    prepare: (sql: string) => statement(sql, real.prepare(sql)),
    batch: (list: any[]) => step(list.map(s => s.sql).join("; "), () => real.batch(list.map(s => s.real)), list.length),
    exec: (sql: string) => step(sql, () => real.exec(sql), 1),
  });
  const other = (name: string, real: any) => new Proxy(real, {
    get: (on, m) => typeof on[m] !== "function" ? on[m] : (...a: any[]) => step(`${name}.${String(m)}`, () => on[m](...a)),
  });
  const real = env as any;
  const theirs = { ...real, DB: db(real.DB), OAUTH_KV: other("kv", real.OAUTH_KV), VECTORIZE: other("vectorize", real.VECTORIZE), AI: other("ai", real.AI) };
  await Promise.race([work(theirs), over]);
  // What was asked before the end, side by side, still gets done.
  await Promise.allSettled(under);
  return { ended, calls };
}
