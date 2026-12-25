/** A team's webhooks, as its owners manage them. An address goes in here and never comes out again: only its host does. */
import type { Env } from "../env";
import { MAX_WEBHOOKS_PER_TEAM } from "../constants";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { changedRows, TeamAdminError, teamOwnerSql } from "../lib/team-admin";
import { toBase64Url } from "../push/base64url";
import { KEY_CHANGED } from "../settings/secrets";
import { dashboardLink } from "./link";
import { mayTest, recordTest } from "./outbox";
import { plain } from "./text";
import type { SendResult } from "./types";
import { loadWebhooks, sealWebhook, sendWebhook, type WebhookFormat } from "./webhooks";

export interface TeamWebhook {
  id: string; format: WebhookFormat; name: string; host: string;
  /** What became of the newest message to it, a test or a notice. Null before the first, or after 30 quiet days. */
  last: { ok: boolean; at: number; error?: string } | null;
}

const NOT_FOUND = () => new TeamAdminError(404, "No webhook found with that ID", "already_gone");

export async function listWebhooks(env: Env, teamId: string): Promise<TeamWebhook[]> {
  const { results } = await env.DB.prepare(
    `SELECT h.id, h.format, h.name, h.url_hint AS host,
            (SELECT json_array(o.status, o.last_error, o.created_at) FROM notification_outbox o
              WHERE o.channel = 'webhook' AND o.target = h.id AND (o.status IN ('sent', 'failed') OR o.last_error IS NOT NULL) ORDER BY o.created_at DESC LIMIT 1) AS last
       FROM team_webhooks h WHERE h.team_id = ? ORDER BY h.created_at, h.rowid`,
  ).bind(teamId).all<{ id: string; format: WebhookFormat; name: string; host: string; last: string | null }>();
  return (results ?? []).map(({ last, ...hook }) => {
    if (!last) return { ...hook, last: null };
    const [status, error, at] = JSON.parse(last) as [string, string | null, number];
    return { ...hook, last: { ok: status === "sent", at, ...(status === "sent" ? {} : { error: error ?? "No answer" }) } };
  });
}

/** `signingKey` is returned once, for "generic": no other format has a place for it. */
export async function addWebhook(
  env: Env, teamId: string, actorId: string, hook: { format: WebhookFormat; name: string; url: string },
): Promise<{ webhook: TeamWebhook; signingKey?: string }> {
  const id = crypto.randomUUID();
  const signingKey = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const sealed = await sealWebhook(env, id, { url: hook.url, signingKey }, hook.format);
  const name = plain(hook.name) || sealed.url_hint;
  const [made] = await env.DB.batch([env.DB.prepare(
    `INSERT INTO team_webhooks (id, team_id, format, name, url_sealed, url_hint, signing_key_sealed, created_by, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
      WHERE ${teamOwnerSql("?2", "= ?8")} AND (SELECT COUNT(*) FROM team_webhooks WHERE team_id = ?2) < ?10
        AND (?11 IS NULL OR EXISTS (SELECT 1 FROM app_settings_key WHERE id = ?11))`,
  ).bind(id, teamId, hook.format, name, sealed.url_sealed, sealed.url_hint, sealed.signing_key_sealed, actorId, Date.now(), MAX_WEBHOOKS_PER_TEAM, sealed.key_id),
    adminEventStatement(env, { actorId, workspaceId: teamId, event: "team_webhook_added", payload: { teamId, webhookId: id, format: hook.format, host: sealed.url_hint } }, IF_CHANGED)]);
  if (!changedRows(made)) {
    const why = await env.DB.prepare(`SELECT ${teamOwnerSql("?1", "= ?2")} AS owner, (SELECT COUNT(*) FROM team_webhooks WHERE team_id = ?1) >= ?3 AS full`)
      .bind(teamId, actorId, MAX_WEBHOOKS_PER_TEAM).first<{ owner: number; full: number }>();
    if (why?.owner && !why.full) throw new TeamAdminError(409, KEY_CHANGED, "changed");
    throw why?.owner
      ? new TeamAdminError(400, `A team can have at most ${MAX_WEBHOOKS_PER_TEAM} webhooks. Remove one first`, "too_many_webhooks")
      : new TeamAdminError(404, "No team found with that ID", "locker_gone");
  }
  return {
    webhook: { id, format: hook.format, name, host: sealed.url_hint, last: null },
    ...(hook.format === "generic" ? { signingKey } : {}),
  };
}

/** With its line in the activity log, from the row while it is there. */
export async function removeWebhook(env: Env, teamId: string, actorId: string, id: string): Promise<void> {
  const theirs = `id = ?1 AND team_id = ?2 AND ${teamOwnerSql("?2", "= ?3")}`;
  const [, gone] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?4, ?3, '', ?2, 'team_webhook_removed', json_object('teamId', ?2, 'webhookId', ?1, 'format', format, 'host', url_hint), ?5 FROM team_webhooks WHERE ${theirs}`,
    ).bind(id, teamId, actorId, crypto.randomUUID(), Date.now()),
    env.DB.prepare(`DELETE FROM team_webhooks WHERE ${theirs}`).bind(id, teamId, actorId),
  ]);
  if (!changedRows(gone)) throw NOT_FOUND();
}

/** One message that says it is a test, at most one a minute for each webhook. */
export async function testWebhook(env: Env, teamId: string, teamName: string, id: string): Promise<SendResult> {
  const hook = (await loadWebhooks(env, "id", [id])).find(h => h.team_id === teamId);
  if (!hook) throw NOT_FOUND();
  if (!await mayTest(env, "webhook", id)) throw new TeamAdminError(429, "Wait a minute before sending another test", "too_soon");
  const result = await sendWebhook(env, hook, { type: "test", teamId, teamName, url: await dashboardLink(env, "#review") }, crypto.randomUUID());
  await recordTest(env, id, result);
  return result;
}
