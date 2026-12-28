/** Workers AI, Vectorize and the rest of the internet, for every version at once. Vectors are kept in a D1 of their own. */
import { WorkerEntrypoint } from "cloudflare:workers";
import ai from "./ai.mjs";

export class AI extends WorkerEntrypoint {
  /** The texts that are turned into vectors are written down, since each costs AI units. */
  async run(model, opts) {
    if (model.includes("embeddinggemma")) {
      await this.env.VECTORS.exec("CREATE TABLE IF NOT EXISTS embedded (at INTEGER, texts TEXT)");
      await this.env.VECTORS.prepare("INSERT INTO embedded VALUES (?, ?)").bind(Date.now(), JSON.stringify(opts.input)).run();
    }
    return ai().run(model, opts);
  }
}
const has = (v, filter) => Object.entries(filter ?? {}).every(([key, want]) => {
  const have = v.metadata?.[key];
  if (!want || typeof want !== "object") return have === want;
  return !("$eq" in want && have !== want.$eq) && !("$in" in want && !want.$in.includes(have)) && !("$ne" in want && have === want.$ne);
});
export class Vectorize extends WorkerEntrypoint {
  get db() { return this.env.VECTORS; }
  async upsert(list) {
    await this.db.exec("CREATE TABLE IF NOT EXISTS v (id TEXT PRIMARY KEY, body TEXT)");
    if (list.length) await this.db.batch(list.map((v) => this.db.prepare("INSERT OR REPLACE INTO v VALUES (?, ?)").bind(v.id, JSON.stringify({ ...v, values: Array.from(v.values) }))));
    return { mutationId: "m", ids: list.map((v) => v.id), count: list.length };
  }
  insert(list) { return this.upsert(list); }
  async all() {
    await this.db.exec("CREATE TABLE IF NOT EXISTS v (id TEXT PRIMARY KEY, body TEXT)");
    return (await this.db.prepare("SELECT body FROM v ORDER BY id").all()).results.map((r) => JSON.parse(r.body));
  }
  async deleteByIds(ids) { await this.all(); for (const id of ids) await this.db.prepare("DELETE FROM v WHERE id = ?").bind(id).run(); return { mutationId: "m", ids, count: ids.length }; }
  async getByIds(ids) { return (await this.all()).filter((v) => ids.includes(v.id)); }
  async describe() { return { dimensions: 512, vectorsCount: (await this.all()).length }; }
  async query(vector, o = {}) {
    const q = Array.from(vector), matches = (await this.all()).filter((v) => has(v, o.filter))
      .map((v) => ({ id: v.id, score: v.values.reduce((n, x, i) => n + x * q[i], 0), ...(o.returnMetadata && { metadata: v.metadata }), ...(o.returnValues && { values: v.values }) }))
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, o.topK ?? 5);
    return { matches, count: matches.length };
  }
}
/**
 * A sign-in provider for each host below, which spells its own address in one way only, as real ones do. The browser's part is played by
 * the test, so the code it brings back is what to sign.
 */
export const ISSUERS = { "saved.example.test": "https://saved.example.test", "plain.example.test": "https://plain.example.test", "slash.example.test": "https://slash.example.test/", "case.example.test": "https://case.example.test/Tenants/ACME", "accounts.google.com": "https://accounts.google.com" };
const base64url = (x) => btoa(String.fromCharCode(...new Uint8Array(typeof x === "string" ? new TextEncoder().encode(x) : x))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
let signer;
async function provider(url, body) {
  const issuer = ISSUERS[url.host], at = issuer.replace(/\/$/, "");
  if (url.pathname.endsWith("/.well-known/openid-configuration")) return Response.json({ issuer, authorization_endpoint: `${at}/authorize`, token_endpoint: `${at}/token`, jwks_uri: `${at}/keys` });
  signer ??= await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  if (url.pathname.endsWith("/keys")) return Response.json({ keys: [{ ...(await crypto.subtle.exportKey("jwk", signer.publicKey)), kid: "k", alg: "RS256", use: "sig", key_ops: undefined }] });
  const now = Math.floor(Date.now() / 1000), claims = { iss: issuer, iat: now, exp: now + 300, ...JSON.parse(new URLSearchParams(body).get("code")) };
  const text = `${base64url(JSON.stringify({ alg: "RS256", kid: "k" }))}.${base64url(JSON.stringify(claims))}`;
  const id_token = `${text}.${base64url(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer.privateKey, new TextEncoder().encode(text)))}`;
  return Response.json({ access_token: "x", token_type: "Bearer", id_token });
}

/** Every address outside answers that it worked, and is written down. */
export class Internet extends WorkerEntrypoint {
  async fetch(request) {
    const url = new URL(request.url), body = await request.text();
    await this.db.exec("CREATE TABLE IF NOT EXISTS sent (at INTEGER, url TEXT, body TEXT)");
    await this.db.prepare("INSERT INTO sent VALUES (?, ?, ?)").bind(Date.now(), url.href, body).run();
    if (url.host === "api.notion.com" && url.pathname.endsWith("/users/me")) return Response.json({ object: "user", id: "bot", type: "bot", bot: { workspace_name: "Notion" } });
    if (url.host === "gateway.macro.com") return Response.json(url.pathname === "/auth/user/me" ? { user_id: "macro|a@example.com", permissions: [] } : { error: false, data: { documents: [], total: 0, next_offset: null } });
    if (url.host === "api.notion.com") return Response.json({ results: [], has_more: false, next_cursor: null });
    if (ISSUERS[url.host]) return provider(url, body);
    if (url.host === "api.resend.com") return Response.json({ id: "mail" });
    if (url.host === "push.example.com") return new Response(null, { status: 201 });
    return Response.json({ ok: true, text: "Success", code: 0, errors: false });
  }
  get db() { return this.env.VECTORS; }
}
export default { fetch: () => new Response() };
