import type { Env } from "../env";
import { sendOne, type PushSubscriptionRow } from "../push/send";
import { requestLimits, resultOf } from "./request";
import { describe, unlinked } from "./text";
import type { Notice, SendResult } from "./types";

/** A subscription and the person it belongs to. */
export type Device = PushSubscriptionRow & { user_id: string };

/** Subscriptions of active people, by their own IDs or by their owners'. */
export async function loadDevices(env: Env, by: "device" | "user", ids: string[]): Promise<Device[]> {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.endpoint_hash, p.subscription_json, p.content_free, p.fail_count, u.id AS user_id
       FROM push_subscriptions p
       JOIN workspaces w ON w.id = p.workspace_id AND w.kind = 'personal'
       JOIN memberships m ON m.workspace_id = w.id
       JOIN users u ON u.id = m.user_id AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
      WHERE ${by === "device" ? "p.id" : "u.id"} IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids)).all<Device>();
  return results ?? [];
}

/** "gone" means the browser ended this subscription. */
export async function sendPush(env: Env, device: Device, notice: Notice): Promise<SendResult | "gone"> {
  const link = notice.url ? new URL(notice.url) : null;
  const outcome = await sendOne(env, device, {
    title: "Brain Locker",
    body: device.content_free ? "Something is waiting for you. Tap to see it." : describe(notice, unlinked),
    ...(link ? { path: link.pathname + link.search + link.hash } : {}),
  }, requestLimits());
  return outcome.result === "gone" ? "gone" : resultOf(outcome.httpStatus);
}
