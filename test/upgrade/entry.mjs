/** In front of a real deploy bundle: counts what D1 is asked, and fails one call when a test wants that. */
import real from "./index.js";
export * from "./index.js";

const fresh = () => ({ calls: 0, statements: 0, written: 0, read: 0, sql: [], failed: [] });
let bill = fresh();
// What a job says when it fails, because the run itself still counts as "ok".
const say = console.error;
console.error = (...x) => { if (/failed/i.test(String(x[0]))) bill.failed.push(x.join(" ").slice(0, 200)); say(...x); };
/** { slow?: ms for each call, at?: n-th call | match?: text in the SQL, after?: the database took it and the answer was lost, dead?: every later call fails too } */
let cut = null, seen = 0, broken = false;

async function call(sqls, run) {
  bill.calls++;
  bill.statements += sqls.length;
  bill.sql.push(...sqls.map((s) => s.replace(/\s+/g, " ").trim().slice(0, 160)));
  if (broken) throw new Error("D1_ERROR: cut off by the test");
  if (cut?.slow) await new Promise((done) => setTimeout(done, cut.slow));
  const now = cut && (cut.match ? sqls.some((s) => s.includes(cut.match)) : ++seen === cut.at);
  if (now && !cut.after) { broken = !!cut.dead; throw new Error("D1_ERROR: cut off by the test"); }
  const out = await run();
  for (const r of Array.isArray(out) ? out : [out]) { bill.written += r?.meta?.rows_written ?? 0; bill.read += r?.meta?.rows_read ?? 0; }
  if (now) { broken = !!cut.dead; throw new Error("D1_ERROR: cut off by the test"); }
  return out;
}
const statement = (sql, inner) => ({
  sql, inner,
  bind: (...args) => statement(sql, inner.bind(...args)),
  all: () => call([sql], () => inner.all()),
  run: () => call([sql], () => inner.run()),
  raw: (o) => call([sql], () => inner.raw(o)),
  first: async (column) => { const row = (await call([sql], () => inner.all())).results?.[0] ?? null; return column && row ? row[column] : row; },
});
let mine;
const metered = (env) => mine ??= { ...env, DB: {
  prepare: (sql) => statement(sql, env.DB.prepare(sql)),
  batch: (list) => call(list.map((s) => s.sql), () => env.DB.batch(list.map((s) => s.inner))),
  exec: (sql) => call([sql], () => env.DB.exec(sql)),
} };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/__bill") { const was = bill; bill = fresh(); return Response.json(was); }
    if (url.pathname === "/__cut") { cut = await request.json(); seen = 0; broken = false; return new Response(); }
    // Miniflare itself refuses an Origin that is not on this machine, so it travels under another name.
    const origin = request.headers.get("X-Test-Origin");
    if (origin) { request = new Request(request); request.headers.set("Origin", origin); request.headers.delete("X-Test-Origin"); }
    return real.fetch(request, metered(env), ctx);
  },
  scheduled: (event, env, ctx) => real.scheduled(event, metered(env), ctx),
};
