/**
 * One install with everything switched on at once, at the size where each part has more to do than one run may, and a
 * meter around it. The same people and notes with nothing switched on are the install to compare with. Everything is
 * switched on through the routes, so the same file also runs on a version that does not have them yet.
 */
import { vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { makeApprovalTeam, type Person } from "./approval-team";
import { makeFakeOidc } from "./fake-oidc";

export const HOUR = 3600_000, DAY = 24 * HOUR;
export const DESIGN = "ws-design", FIELD = "ws-field", OLD = "ws-old";
const ORIGIN = "https://brain.example", OFFICE = "203.0.113.5";
const P256DH = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", AUTH = "BTBZMqHH6r4Tts7J_aSIgg";
const DSN = "https://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/42";
const VERIFIER = "v".repeat(64);

export interface Bill { d1: number; statements: number; read: number; written: number; kv: number; vectorize: number; ai: number; fetches: number; sql: string[]; hosts: Record<string, number>; dbMs: number }
const empty = (): Bill => ({ d1: 0, statements: 0, read: 0, written: 0, kv: 0, vectorize: 0, ai: 0, fetches: 0, sql: [], hosts: {}, dbMs: 0 });
const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** Counts what the free plan counts. `d1`: calls, a batch as one. `statements`: each of a batch too. `breaks` fails a statement before it runs. */
class Meter {
  bill = empty();
  breaks: ((sql: string) => boolean) | null = null;
  /** Fails after the database took the write, as a lost answer does. */
  loses: ((sql: string) => boolean) | null = null;

  private async call(list: { sql: string; real: any }[], run: () => Promise<any>): Promise<any> {
    this.bill.d1++;
    this.bill.statements += list.length;
    this.bill.sql.push(...list.map(s => flat(s.sql)));
    if (list.some(s => this.breaks?.(s.sql))) throw new Error("D1_ERROR: broken by the test");
    const at = performance.now();
    const answer = run();
    this.bill.dbMs += performance.now() - at;
    const results = await answer;
    for (const r of Array.isArray(results) ? results : [results]) { this.bill.read += r?.meta?.rows_read ?? 0; this.bill.written += r?.meta?.rows_written ?? 0; }
    if (list.some(s => this.loses?.(s.sql))) throw new Error("D1_ERROR: the answer was lost");
    return results;
  }

  db(db: D1Database): D1Database {
    const wrap = (sql: string, real: any): any => ({
      sql, real,
      bind: (...args: unknown[]) => wrap(sql, real.bind(...args)),
      all: () => this.call([{ sql, real }], () => real.all()),
      run: () => this.call([{ sql, real }], () => real.run()),
      raw: async () => (await this.call([{ sql, real }], () => real.all())).results.map(Object.values),
      first: async (column?: string) => { const row = (await this.call([{ sql, real }], () => real.all())).results?.[0] ?? null; return column && row ? row[column] : row; },
    });
    return {
      prepare: (sql: string) => wrap(sql, db.prepare(sql)),
      batch: (list: any[]) => this.call(list, () => db.batch(list.map(s => s.real))),
      exec: (sql: string) => this.call([{ sql, real: null }], () => db.exec(sql)),
    } as unknown as D1Database;
  }

  count<T extends object>(on: T, as: "kv" | "vectorize" | "ai"): T {
    return new Proxy(on, { get: (target: any, name) => typeof target[name] !== "function" ? target[name] : (...args: unknown[]) => { this.bill[as]++; return target[name](...args); } });
  }

  async measure<T>(work: () => Promise<T>): Promise<Bill & { cpuMs: number }> {
    this.bill = empty();
    const cpu = () => { const u = (process as any).threadCpuUsage(); return (u.user + u.system) / 1000; };
    const at = cpu();
    await work();
    return { ...structuredClone(this.bill), cpuMs: Math.max(0, cpu() - at - this.bill.dbMs) };
  }
}

const page = (id: string, n: number) => ({ object: "page", id, last_edited_time: new Date(1_700_000_000_000 + n * 1000).toISOString(), url: `https://notion.so/${id}`, properties: {} });
/** A Notion workspace that has more new pages than a run takes, for ever: each run spends the 35 requests it may. */
function notion() {
  let pages = 0, children = 0;
  return (url: string): Response => {
    if (url.includes("/v1/search")) {
      pages++;
      return Response.json({ results: [page(`page-${pages}`, pages)], has_more: pages % 5 !== 0, next_cursor: pages % 5 ? `c${pages}` : null });
    }
    if (url.includes("start_cursor=")) return Response.json({ results: [], has_more: false });
    children++;
    return Response.json({
      results: Array.from({ length: 4 }, (_, i) => ({ id: `block-${children}-${i}`, type: "paragraph", has_children: true, paragraph: { rich_text: [{ plain_text: `Text ${children} ${i}` }] } })), has_more: true, next_cursor: "c",
    });
  };
}

export async function makeEverything({ on, family = false, db, notes = 60, devices = 5 }: { on: boolean; family?: boolean; db: D1Database; notes?: number; devices?: number }) {
  const meter = new Meter();
  const w = await makeApprovalTeam({ db: meter.db(db) as Env["DB"] });
  const kv = w.env.OAUTH_KV as any, get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  w.env.OAUTH_KV = meter.count(w.env.OAUTH_KV as object, "kv") as KVNamespace;
  w.env.VECTORIZE = meter.count(w.env.VECTORIZE as object, "vectorize") as unknown as VectorizeIndex;
  w.env.AI = meter.count(w.env.AI as object, "ai") as Ai;
  Object.assign(w.env, { NOTIFY_KEY: "k".repeat(43), RESEND_API_KEY: "re_x" });

  // ── The other side ──
  const provider = await makeFakeOidc();
  const fromNotion = notion();
  /** What left the app, by host. A test can put its own answer for one. */
  const sent: { host: string; url: string; body: string }[] = [];
  const answers: Record<string, ((url: string, init?: RequestInit) => Response | Promise<Response>) | undefined> = {};
  const text = (body: unknown) => typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : "";
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input), { host } = new URL(url);
    meter.bill.fetches++;
    meter.bill.hosts[host] = (meter.bill.hosts[host] ?? 0) + 1;
    sent.push({ host, url, body: text(init?.body) });
    const own = await answers[host]?.(url, init);
    if (own) return own;
    if (host === "api.notion.com") return fromNotion(url);
    if (host === "id.example.test") return provider.fetch(input, init);
    if (host === "push.example.com") return new Response(null, { status: 201 });
    if (host === "api.resend.com") return Response.json({ id: "m" });
    return Response.json({ text: "Success", code: 0, errors: false });
  }));

  const pending: Promise<unknown>[] = [];
  const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} }) as unknown as ExecutionContext;
  const settle = async () => { while (pending.length) await Promise.allSettled(pending.splice(0)); };
  const cron = async (at: string) => { await worker.scheduled({ cron: at, scheduledTime: Date.now() } as ScheduledEvent, w.env, ctx()); await settle(); };
  const send = async (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) => {
    const res = await worker.fetch(new Request(new URL(path, ORIGIN), { method, headers: { "CF-Connecting-IP": OFFICE, ...headers }, body, redirect: "manual" }), w.env, ctx());
    const answer = await res.text();
    await settle();
    return { status: res.status, headers: res.headers, text: answer, get body(): any { try { return JSON.parse(answer.split("\n").find(l => l.startsWith("data: "))?.slice(6) ?? answer); } catch { return null; } } };
  };
  const cookies = new Map<string, string>();
  const { createSession } = await import("../../src/lib/session");
  /** A request from the dashboard, signed in once through the identity provider. */
  const as = async (who: { id: string }, method: string, path: string, body?: unknown) => {
    if (!cookies.has(who.id)) {
      await w.run(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`, who.id);
      cookies.set(who.id, (await createSession(w.env, who.id, "oidc"))!.cookie.split(";")[0]);
    }
    return send(method, path, { Cookie: cookies.get(who.id)!, "X-SB-Session": "1", Origin: ORIGIN, "Content-Type": "application/json" }, body === undefined ? undefined : JSON.stringify(body));
  };
  const must = async (answer: Promise<{ status: number; text: string }>) => {
    const got = await answer;
    if (got.status >= 400) throw new Error(`${got.status} ${got.text.slice(0, 300)}`);
    return got as Awaited<ReturnType<typeof send>>;
  };

  // ── People, lockers and notes: the same whether anything is on ──
  const now = Date.now(), owner = w.admin;
  for (const [i, [id, name]] of [[DESIGN, "Design"], [FIELD, "Field"], [OLD, "Old"]].entries()) await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, now + i + 1);
  await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'on', 'x', 1), ('COMPANY_LOCKER', 'on', 'x', 1)`);
  const [ada, bo, kid, cy] = [await w.person("Ada"), await w.person("Bo"), await w.person("Kid"), await w.person("Cy")];
  const member = (who: { id: string }, team: string, role = "member") => w.run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, team, role);
  for (const team of [DESIGN, FIELD, OLD]) { await member(owner, team, "owner"); await member(ada, team, "owner"); await member(bo, team); }
  await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, owner.id);
  await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com", TEAM_INSIGHTS: "on", NOTICE_CONTRADICTIONS: "on" }));

  /** Many rows at once, as a test on workerd pays for each call. */
  const fill = async (table: string, rows: Record<string, unknown>[]) => {
    const columns = Object.keys(rows[0]);
    for (let i = 0; i < rows.length; i += 200) {
      await w.run(`INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map(c => `value ->> '${c}'`).join(", ")} FROM json_each(?)`, JSON.stringify(rows.slice(i, i + 200)));
    }
  };
  const note = (id: string, workspace: string, who: Person, extra: Record<string, unknown> = {}) => ({
    id, content: `Note ${id}: the venue for the ${id} meeting is booked.`, tags: "[]", source: "api", created_at: now - 200 * DAY, updated_at: now - 200 * DAY, vector_ids: `["v-${id}"]`, workspace_id: workspace, actor_id: who.id, when_at: null, when_kind: null, ...extra,
  });
  const each = (n: number, make: (i: number) => Record<string, unknown>) => Array.from({ length: n }, (_, i) => make(i));
  await fill("entries", [
    // Enough with the same tag for a digest.
    ...[w.team, DESIGN, FIELD, ada.personal, owner.personal].flatMap((ws, l) => each(notes, i => note(`n${l}-${i}`, ws, l === 4 ? owner : ada, { tags: JSON.stringify([`topic-${i % 3}`]) }))),
    ...each(2 * notes, i => note(`old-${i}`, OLD, bo)),
    ...each(5, i => note(`held-${i}`, DESIGN, bo, { tags: '["quarantine:instruction","status:draft"]' })),
    ...each(5, i => note(`cy-${i}`, DESIGN, cy)),
    ...each(3, i => note(`due-${i}`, bo.personal, bo, { when_at: now - (i + 1) * 1000, when_kind: "due" })),
  ]);
  await fill("entries_trash", each(50, i => ({
    id: `gone-${i}`, workspace_id: DESIGN, actor_id: bo.id, content: "c", row_json: JSON.stringify({ id: `gone-${i}`, workspace_id: DESIGN, created_at: 1 }), edges_json: "[]", vector_ids: "[]", deleted_at: now - 40 * DAY, deleted_by: bo.id, channel: "api", reason: "forget", nonce: `x${i}`,
  })));
  await fill("push_subscriptions", each(devices, i => ({
    id: `sub-${i}`, workspace_id: bo.personal, endpoint_hash: `h${i}`, subscription_json: JSON.stringify({ endpoint: `https://push.example.com/${i}`, keys: { p256dh: P256DH, auth: AUTH } }), content_free: 0, created_at: now, fail_count: 0,
  })));
  await w.env.OAUTH_KV.put("integrations:notion", JSON.stringify({
    provider: "notion", authKind: "token", credentials: { token: "notion-token" }, config: {}, status: "connected", workspaceName: "Notion", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 0, updatedAt: 0,
  }));
  const sync = (await must(as(owner, "POST", "/settings/scim"))).body.token as string;
  const scim = (method: string, path: string, body?: unknown) => send(method, `/scim/v2${path}`, { Authorization: `Bearer ${sync}` }, body === undefined ? undefined : JSON.stringify(body));
  const people: string[] = [];
  for (const name of ["ann", "ben", "cat"]) people.push((await must(scim("POST", "/Users", { userName: `${name}@x.test`, externalId: name, displayName: name, active: true }))).body.id);
  await must(as(owner, "POST", "/team/delete", { team: OLD, confirmName: "Old", to: "authors" }));

  // An AI app that somebody connected.
  const claude = "https://claude.ai/api/mcp/auth_callback";
  const form = (fields: Record<string, string>) => new URLSearchParams(fields);
  const client_id = (await must(send("POST", "/oauth/register", { "Content-Type": "application/json" }, JSON.stringify({ redirect_uris: [claude], client_name: "Claude", token_endpoint_auth_method: "none" })))).body.client_id as string;
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))).toString("base64url");
  const query = form({ response_type: "code", client_id, redirect_uri: claude, state: "s", scope: "read", code_challenge: challenge, code_challenge_method: "S256" });
  const approved = await must(send("POST", `/oauth/authorize?${query}`, {}, form({ password: ada.token })));
  const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
  const token = (await must(send("POST", "/oauth/token", {}, form({ client_id, grant_type: "authorization_code", code, redirect_uri: claude, code_verifier: VERIFIER })))).body.access_token as string;
  const mcp = (name: string, args: unknown) => send("POST", "/mcp", { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }));

  /** All of a sign-in through the identity provider. */
  const signIn = async () => {
    const start = await must(send("GET", "/sign-in/start"));
    const jar = start.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
    const back = provider.signIn(start.headers.get("Location")!, { sub: owner.id });
    return must(send("GET", back.pathname + back.search, { Cookie: jar }));
  };

  const world = { holdAll: async (): Promise<unknown> => null, w, meter, sent, answers, cron, send, as, must, mcp, scim, signIn, fill, note, member, ada, bo, kid, cy, owner, people, group: "" };
  if (!on) return world;

  // ── Everything on ──
  const put = (path: string, body: unknown) => must(as(owner, "PUT", path, body));
  await must(as(owner, "PATCH", "/config", { ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on", ACCESS_LOG_DAYS: 7, SENSITIVE_CHECK: "warn" }));
  for (const [i, kind] of ["splunk", "generic", "elastic"].entries()) {
    const url = `https://siem-${i}.example.com`;
    await must(as(owner, "POST", "/siem/streams", kind === "splunk" ? { kind, name: "A", url, token: "T" } : kind === "generic" ? { kind, url } : { kind, url, api_key: "K", index: "brain" }));
  }
  await put("/settings/secrets/SENTRY_DSN", { value: DSN });
  await put("/app-rules", { app: "@computer", rule: "read-only" });
  await put("/networks", { on: true, networks: [{ range: "203.0.113.0/24", note: "Office" }] });
  await must(as(owner, "PATCH", "/warnings", { on: true }));
  await w.run(`UPDATE sign_in_state SET value = json_set(value, '$.on', 1, '$.kinds', json('{"reading":1,"deleting":1,"export":1,"new_access":1,"failed_sign_ins":1,"new_admin":1}')) WHERE name = 'WARNINGS'`);
  await put("/backup-storage", { endpoint: "s3.example.com", region: "eu", bucket: "backups", folder: "", key_id: "K", secret_key: "S", lockers: [w.team, DESIGN, FIELD], my_locker: true, every: "day" });
  for (const team of [w.team, DESIGN, FIELD]) await must(as(owner, "POST", "/retention", { team, days: 30 }));
  await w.run(`UPDATE workspaces SET retention_from = 1 WHERE retention_days > 0`);
  world.group = (await must(scim("POST", "/Groups", { externalId: "g", displayName: "Sales", members: people.map(value => ({ value })) }))).body.id;
  await put(`/settings/scim/groups/${world.group}`, { locker: DESIGN, role: "member" });
  // A hold on one locker and on one person. The third kind stops every deletion there is, so a test asks for it.
  const hold = (scope: string, target?: string) => must(as(owner, "POST", "/holds", { name: scope, reason: "r", scope, target }));
  await hold("locker", FIELD);
  await hold("person", cy.id);
  world.holdAll = () => hold("all");
  if (family) {
    // As before 0.6.0: a family that chose it then keeps what it has on. Now one cannot be chosen beside these.
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', ?, 1) ON CONFLICT(name) DO UPDATE SET value = 'family'`, owner.id);
    await put(`/family/people/${owner.id}`, { as: "parent" });
    await put(`/family/people/${ada.id}`, { as: "parent" });
    await put(`/family/people/${kid.id}`, { as: "child" });
    await must(as(kid, "POST", "/family/me/answer", { yes: true }));
  }
  return world;
}
export type Everything = Awaited<ReturnType<typeof makeEverything>>;
