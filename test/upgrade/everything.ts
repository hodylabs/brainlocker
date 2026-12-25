/** Everything 0.4.0 added, switched on through its routes in an install that an older version filled. */
import { as, bearer, must, type Version, type Who } from "./versions";
import type { Filled } from "./fill";

const DSN = "https://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/42";

export async function switchOn(v: Version, f: Filled) {
  const { owner, ada, bo, cy, eve } = f.people, { field } = f.lockers;
  const call = async (who: Who, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), `${method} ${path}`).body;
  const post = (path: string, body: unknown) => call(owner, "POST", path, body), put = (path: string, body: unknown) => call(owner, "PUT", path, body);
  await call(owner, "PATCH", "/config", { ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on", ACCESS_LOG_DAYS: 7, SENSITIVE_CHECK: "block", LOCKER_WORDS: "work" });
  await post("/siem/streams", { kind: "generic", url: "https://siem.example.com" });
  await put("/settings/secrets/SENTRY_DSN", { value: DSN });
  await call(owner, "PATCH", "/warnings", { on: true });
  await put("/backup-storage", { endpoint: "s3.example.com", region: "eu", bucket: "backups", folder: "", key_id: "K", secret_key: "S", lockers: [field], my_locker: true, every: "day" });
  await post("/retention", { team: field, days: 30 });

  const scim = async (method: string, path: string, body?: unknown) => must(await bearer(v, f.sync, method, `/scim/v2${path}`, body), path).body;
  const group = (await scim("POST", "/Groups", { externalId: "g", displayName: "Sales", members: [{ value: f.ids.ann }] })).id as string;
  await put(`/settings/scim/groups/${group}`, { locker: field, role: "member" });
  // An older version did not note who made an account, so the owner confirms it first.
  const { waiting } = await call(owner, "GET", "/settings/scim/groups");
  if (waiting.length !== 1 || waiting[0].since !== "unknown") throw new Error(`expected one person to wait: ${JSON.stringify(waiting)}`);
  await post("/settings/scim/groups/confirm", { id: waiting[0].id, seen: waiting[0].seen });

  // ── Lockers that are merged: one rests, one is half way, and one is half way back ──
  const move = async (name: string) => {
    const [from, to] = [(await post("/team/workspaces", { name })).team.id as string, (await post("/team/workspaces", { name: `${name} all` })).team.id as string];
    for (const team of [from, to]) await post("/team/workspaces/members", { team, id: bo.id });
    for (let i = 0; i < 24; i++) await call(i % 2 ? bo : owner, "POST", "/capture", { content: `${name}, page ${i} of the plan about subject ${i}.`, workspace: "company", team: from });
    const { seen } = await call(owner, "GET", `/moves/preview?from=${from}&to=${to}`);
    const started = await post("/moves", { from, to, leave: [], seen });
    return { from, to, id: started.id as string, answer: started };
  };
  const onward = async (path: string, id: string) => { for (let i = 0; i < 20; i++) { if (must(await as(v, owner, "POST", path, { id })).status === 200) return; } throw new Error(`${path} does not end`); };
  const rests = await move("Blue"); await onward("/moves/continue", rests.id);
  const half = await move("Red");
  const back = await move("Gold"); await onward("/moves/continue", back.id);
  await post("/moves/undo", { id: back.id });

  // ── People who left: one My Locker waits, one was shared ──
  await post("/leavers/settings", { on: true });
  for (const who of [cy, eve]) await as(v, owner, "POST", "/team/members/remove", { id: who.id });
  const { seen } = await call(owner, "GET", `/leavers/preview?id=${eve.id}&to=&people=${bo.id}`);
  await post("/leavers/share", { id: eve.id, to: "", name: "From Eve", people: [bo.id], seen });

  // ── What closes something, last ──
  await put("/app-rules", { app: "claude.ai", rule: "blocked" });
  const hold = (scope: string, target?: string) => post("/holds", { name: scope, reason: "r", scope, target });
  await hold("locker", field);
  await hold("person", ada.id);
  await put("/networks", { on: true, networks: [{ range: "203.0.113.0/24", note: "Office" }] });
  return { rests, half, back };
}
