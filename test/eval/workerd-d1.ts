/**
 * The local D1 of workerd, asked from node. Wrangler's getPlatformProxy sends prepare(), bind() and all() one by one, and node waits
 * for each: about 5 ms a statement. Here a Worker beside the databases gets the whole statement in one request, and does what the
 * code under test would do itself: it calls prepare, bind and the rest on the real binding. What that answers comes back as it
 * is, meta and errors too. test/eval/d1.workerd.test.ts compares both ways.
 */
import { Agent, request } from "node:http";
import { createRequire } from "node:module";

const BESIDE = `
const value = (v) => v && typeof v === "object" ? Uint8Array.from(atob(v.base64), (c) => c.charCodeAt(0)) : v;
export default { async fetch(request, env) {
  const { name, how, list, column } = await request.json(), db = env[name];
  try {
    if (how === "exec") return Response.json({ answer: await db.exec(list[0].sql) });
    const statements = list.map(({ sql, args }) => args ? db.prepare(sql).bind(...args.map(value)) : db.prepare(sql));
    const answer = how === "batch" ? await db.batch(statements) : how === "first" ? await statements[0].first(...column) : await statements[0][how](...column);
    return Response.json({ answer });
  } catch (e) { return Response.json({ error: { name: e.name, message: e.message, cause: e.cause?.message } }); }
} };`;

interface Sent { sql: string; args?: unknown[] }

/** As D1's own bind() does: it refuses at once what it cannot store. */
function sendable(value: unknown): unknown {
  if (value === null || typeof value === "number" || typeof value === "string" || typeof value === "boolean") return value;
  if (value instanceof ArrayBuffer) return { base64: Buffer.from(value).toString("base64") };
  if (ArrayBuffer.isView(value)) return { base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  const why = `Type '${typeof value}' not supported for value '${String(value)}'`;
  throw new Error(`D1_TYPE_ERROR: ${why}`, { cause: new Error(why) });
}

/** The Miniflare that wrangler brings, not the one in package.json: that one has an older workerd, which plans and counts some reads in another way. */
export const wranglersMiniflare = () => createRequire(createRequire(import.meta.url).resolve("wrangler")).resolve("miniflare");

export interface WorkerdD1s { db(name: string): D1Database; /** What is still asked of this one afterwards fails. */ close(name: string): void; dispose(): Promise<void> }

/** Starts one workerd with a database for each name, empty, under `dir`. */
export async function startWorkerdD1(names: string[], dir: string, compatibilityDate: string): Promise<WorkerdD1s> {
  // Version 5 takes its options in another form. Wrangler too writes the old form and has it converted.
  const { Miniflare, convertV4MiniflareOptions } = (await import(wranglersMiniflare())) as typeof import("miniflare") & { convertV4MiniflareOptions<T>(options: T): T };
  // Miniflare leaves a folder in TMPDIR, also after dispose(). It reads the name once, here.
  const temp = process.env.TMPDIR;
  let mf: InstanceType<typeof Miniflare>;
  process.env.TMPDIR = dir;
  try {
    mf = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", port: 0, modules: true as const, script: BESIDE, compatibilityDate, d1Databases: names, d1Persist: `${dir}/state` }));
  } finally { if (temp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = temp; }
  const agent = new Agent({ keepAlive: true });
  const dispose = async () => { agent.destroy(); await mf.dispose(); };
  let url: URL;
  try { url = await mf.ready; } catch (e) { await dispose().catch(() => {}); throw e; }

  const closed = new Set<string>();
  const open = (name: string) => { if (closed.has(name)) throw new Error("The database is closed"); };
  const send = async (name: string, how: string, list: Sent[], column: unknown[]): Promise<any> => {
    open(name);
    const text = await new Promise<string>((done, fail) => {
      const out = request(url.href, { method: "POST", agent }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (part) => parts.push(part)).on("error", fail).on("end", () => done(Buffer.concat(parts).toString("utf8")));
      });
      out.on("error", fail).end(JSON.stringify({ name, how, list, column }));
    });
    open(name);
    const { answer, error } = JSON.parse(text);
    if (error) throw Object.assign(new Error(error.message, error.cause === undefined ? undefined : { cause: new Error(error.cause) }), { name: error.name });
    return answer;
  };
  // One after the other for each database, in the order they were asked. Two requests at once may overtake each other, and D1 answers one at a time anyway.
  const turn = new Map<string, Promise<unknown>>();
  const ask = (name: string, how: string, list: Sent[], column: unknown[] = []): Promise<any> => {
    const mine = (turn.get(name) ?? Promise.resolve()).then(() => send(name, how, list, column));
    turn.set(name, mine.catch(() => {}));
    return mine;
  };
  const statement = (name: string, sent: Sent) => ({
    sent,
    bind: (...args: unknown[]) => statement(name, { sql: sent.sql, args: args.map(sendable) }),
    all: () => ask(name, "all", [sent]), run: () => ask(name, "run", [sent]),
    first: (column?: string) => ask(name, "first", [sent], column === undefined ? [] : [column]), raw: (...options: unknown[]) => ask(name, "raw", [sent], options),
  });
  return {
    dispose, close: (name) => { closed.add(name); },
    db: (name) => ({
      prepare: (sql: string) => statement(name, { sql }), exec: (sql: string) => ask(name, "exec", [{ sql }]),
      batch: (list: { sent: Sent }[]) => ask(name, "batch", list.map((s) => s.sent)),
    }) as unknown as D1Database,
  };
}
