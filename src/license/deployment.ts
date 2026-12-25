import type { Env } from "../env";

/**
 * The ID of this deployment, which its license names: made once at random, kept in the database and nowhere else. It is no address and
 * says nothing about anybody. A new domain, a new version or another deploy on the same database keeps it, a new database gets a new one.
 * No export and no backup has it: they hold notes, links, projects and skills.
 */
export const DEPLOYMENT_ROW = "DEPLOYMENT_ID";
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Makes it the first time somebody wants to see it. Two at once get the same one. */
export async function deploymentId(env: Env): Promise<string> {
  const read = env.DB.prepare(`SELECT value FROM sign_in_state WHERE name = '${DEPLOYMENT_ROW}'`);
  const there = await read.first<{ value: string }>();
  if (there) return there.value;
  const made = `D-${[...crypto.getRandomValues(new Uint8Array(16))].map((byte) => LETTERS[byte % 32]).join("")}`;
  const [, kept] = await env.DB.batch<{ value: string }>([
    env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('${DEPLOYMENT_ROW}', ?1, '', ?2) ON CONFLICT DO NOTHING`).bind(made, Date.now()),
    read,
  ]);
  return kept.results[0].value;
}
