import type { Env } from "../env";
import { WARNING_ON_SQL } from "./known";

const HOUR_MS = 3600_000;
/** Counting stops here, so guessing at the door costs at most this many rows written an hour, 4,800 of the free plan's 100,000 a day. */
export const MOST_FAILED_SIGN_INS = 200;

/**
 * Counts something no other record has: a new AI app, an export of shared lockers, a failed sign-in. One row per person and
 * hour, only while its warning is on. A failed sign-in has no person, and nothing about who tried or with what is kept.
 * One statement, which reads one row and writes none while the warning is off. Never fails what it counts.
 */
export async function noteSign(env: Env, kind: "new_access" | "export" | "failed_sign_ins", personId = "", count = 1): Promise<void> {
  try {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO warning_signs (kind, person_id, hour, at, count) SELECT ?1, ?2, ?3, ?4, ?5 WHERE ${WARNING_ON_SQL}
       ON CONFLICT(kind, person_id, hour) DO UPDATE SET count = count + excluded.count, at = excluded.at
        WHERE kind <> 'failed_sign_ins' OR count < ${MOST_FAILED_SIGN_INS}`,
    ).bind(kind, personId, Math.floor(now / HOUR_MS), now, count).run();
  } catch (e) {
    console.error("a sign of odd activity could not be counted (non-fatal):", e);
  }
}
