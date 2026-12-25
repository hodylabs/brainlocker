/** Reads and writes the owner's rules of sso-rules.ts, for Settings > Sign-in: Sign-in rules, and the domains on the page of Google. */
import type { Env } from "../env";
import { domainName, ssoIssuerNow } from "../oidc/client";
import { adminEventStatement, IF_CHANGED, type AdminEvent } from "./admin-audit";
import { BESIDE_SSO_ROWS, endRefused, GOOGLE_DOMAINS, type BesideSso } from "./sso-rules";
import { TeamAdminError } from "./team-admin";
import { changeEvenUnlogged, holds, maySwitchSql, orNotLogged } from "./token-sign-in";

const MAX_DOMAINS = 20;
const WAYS = Object.keys(BESIDE_SSO_ROWS) as BesideSso[];
const list = (value: string) => value.split(",").filter(Boolean);

export async function ssoRules(env: Env): Promise<Record<BesideSso, boolean> & { google_domains: string[] }> {
  const { results } = await env.DB.prepare(`SELECT name, value FROM sign_in_state WHERE name IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify([...Object.values(BESIDE_SSO_ROWS), GOOGLE_DOMAINS])).all<{ name: string; value: string }>();
  const saved = new Map(results.map((r) => [r.name, r.value]));
  const may = (way: BesideSso) => saved.get(BESIDE_SSO_ROWS[way]) !== "off";
  return { passkey: may("passkey"), google: may("google"), email: may("email"), google_domains: list(saved.get(GOOGLE_DOMAINS) ?? "") };
}

export function domainsOf(value: unknown): string {
  if (!Array.isArray(value) || !value.every((d) => typeof d === "string")) throw new TeamAdminError(400, "google_domains must be a list of domains", "bad_domains");
  const typed = value.map((d: string) => d.trim().replace(/^@/, "")).filter(Boolean);
  const wrong = typed.find((d) => !domainName(d));
  if (wrong !== undefined) throw new TeamAdminError(400, `This is not a domain: ${wrong.slice(0, 80)}`, "bad_domains");
  const domains = [...new Set(typed.map(domainName))].sort();
  if (domains.length > MAX_DOMAINS) throw new TeamAdminError(400, `You can name at most ${MAX_DOMAINS} domains`, "too_many_domains");
  return domains.join(",");
}

/**
 * Changes one rule: `{ passkey | google | email: boolean }` or `{ google_domains: [...] }`. `logged`: whether it is in the activity log. A
 * stricter rule is saved without that line too, a looser one never (src/lib/token-sign-in.ts). The value read before is asked for again in
 * the write, so that nobody loosens a rule that was made stricter meanwhile and is called stricter themselves.
 */
export async function writeSsoRule(env: Env, actorId: string, body: Record<string, unknown>): Promise<{ logged: boolean }> {
  const [key, ...more] = Object.keys(body);
  const way = WAYS.find((w) => w === key);
  if (more.length || (!way && key !== "google_domains")) throw new TeamAdminError(400, "Send one of passkey, google, email or google_domains", "bad_rule");
  if (way && typeof body[way] !== "boolean") throw new TeamAdminError(400, `${way} must be true or false`, "bad_rule");
  const name = way ? BESIDE_SSO_ROWS[way] : GOOGLE_DOMAINS;
  const rules = await ssoRules(env);
  const [before, value] = way ? [rules[way] ? "on" : "off", body[way] ? "on" : "off"] : [rules.google_domains.join(","), domainsOf(body.google_domains)];
  if (before === value) return { logged: true };
  const stricter = way ? value === "off" : value !== "" && (before === "" || list(value).every((d) => list(before).includes(d)));

  const now = Date.now();
  const who = maySwitchSql("?");
  const whoArgs = Array(who.split("?").length - 1).fill(actorId);
  const event: AdminEvent = { actorId, event: "setting_changed", payload: { name, old: before, new: value } };
  const save = env.DB.prepare(
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT ?, ?, ?, ?
      WHERE ${who} AND COALESCE((SELECT NULLIF(b.value, '') FROM sign_in_state b WHERE b.name = ?), ?) = ?
     ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at RETURNING 1`,
  ).bind(name, value, actorId, now, ...whoArgs, name, way ? "on" : "", before);
  const ending = endRefused(env, await ssoIssuerNow(env));
  let done = { changed: false, logged: true };
  if (stricter) {
    // The rule stops these at once. Ended as well, for an older version that does not know it.
    done = await changeEvenUnlogged(env, [save, ...ending], event, ending);
  } else {
    const saved = (await env.DB.batch([...ending, save, adminEventStatement(env, event, IF_CHANGED), ...ending]).catch(orNotLogged))[ending.length];
    done.changed = !!saved.results?.length;
  }
  if (done.changed) return { logged: done.logged };
  if (!(await holds(env, { sql: who, args: whoArgs }))) throw new TeamAdminError(403, "Only the owner can change this setting", "owner_only");
  throw new TeamAdminError(409, "This changed meanwhile. Load the page again.", "changed");
}
