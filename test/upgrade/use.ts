/** What people and programs do with an install, the same way on every version, so that two answers can be compared. */
import type { Filled } from "./fill";
import { as, bearer, mcp, refresh, signIn, tool, type Answer, type Version, type Who } from "./versions";

export type Seen = Record<string, { status: number; body: unknown }>;

/** Every read the 0.3.2 dashboard makes. */
const READS = ["/team/me", "/team/roster", "/team/members", "/team/workspaces", "/team/activity?limit=200", "/lockers", "/list?n=100", "/list?n=100&workspace=personal", "/list?n=100&workspace=company",
  "/count", "/tags", "/tags?counts=1", "/projects?counts=1&include_archived=1", "/stats", "/due", "/loops?direction=all&limit=20&offset=0", "/patterns?limit=20&offset=0", "/stale?limit=20&offset=0",
  "/standing", "/decisions?state=open", "/decisions/calibration?source=all", "/trash?limit=50", "/approvals/count", "/approvals?view=to_review", "/approvals?view=mine", "/skills", "/skills?archived=1",
  "/graph", "/config", "/health", "/ai-usage", "/integrations", "/export", "/export-tokens", "/script-keys", "/settings/secrets", "/settings/scim", "/sign-in/apps", "/sign-in/token-status", "/sign-in/passkey/list",
  "/notifications/email", "/notifications/me", "/migration/status", "/brief?reveal_held=1", "/digest?tag=home", "/team/webhooks", "/recall?query=spare+key+garden&synthesize=0", "/recall?query=passport&synthesize=0"];

/** Without the receipt of a search, which is another one each time. */
const seen = (a: Answer) => ({ status: a.status, body: a.body ? JSON.parse(JSON.stringify(a.body).replace(/receipt: [0-9a-f]+/g, "")) : a.text.slice(0, 300) });

export async function look(v: Version, f: Filled): Promise<Seen> {
  const out: Seen = {};
  for (const who of Object.values(f.people)) {
    for (const path of READS) out[`${who.name} GET ${path}`] = seen(await as(v, who, "GET", path));
    for (const [name, id] of Object.entries(f.ids)) {
      const paths = name.startsWith("skill") ? [`/skills/${id}`, `/skills/${id}/versions`] : [`/entry?id=${id}&history=1`, `/connections?id=${id}`];
      for (const path of paths) out[`${who.name} GET ${path.replace(id, name)}`] = seen(await as(v, who, "GET", path));
    }
  }
  for (const [name, key] of Object.entries(f.keys)) for (const path of ["/list?n=100", "/recall?query=spare+key&synthesize=0", "/health", "/export", "/team/me"])
    out[`key ${name} GET ${path}`] = seen(await bearer(v, key, "GET", path));
  for (const who of [f.people.ada, f.people.bo, f.people.cy].filter(Boolean)) {
    out[`${who.name} app tools`] = seen(await mcp(v, who.access!, "tools/list"));
    for (const [name, args] of [["recall", { query: "spare key garden" }], ["list_recent", {}], ["list_teams", {}], ["list_projects", {}], ["brief", {}]] as const)
      out[`${who.name} app ${name}`] = seen(await tool(v, who.access!, name, args));
  }
  out["account sync Users"] = seen(await bearer(v, f.sync, "GET", "/scim/v2/Users"));
  // Last, because these change something: a new sign-in with each passkey, and a new token for each app.
  for (const [name, device] of Object.entries(f.devices)) out[`${name} passkey`] = { status: (await signIn(v, device)).status, body: null };
  for (const who of [f.people.ada, f.people.bo, f.people.cy].filter(Boolean)) out[`${who.name} app refresh`] = { status: (await refresh(v, who as { client: string; refresh: string })).status, body: null };
  return out;
}

type Step = [label: string, who: Who, method: string, path: string, body?: unknown];

/** Every write a 0.3.2 page makes, with the body that page sends. `last` is the answer to a read just before. */
export async function openTab(v: Version, f: Filled): Promise<Seen> {
  const out: Seen = {}, { owner, ada, bo, cy, eve } = f.people, { ids, lockers } = f;
  const go = async (...[label, who, method, path, body]: Step) => { const a = await as(v, who, method, path, body); out[label] = seen(a); return a.body; };
  const get = async (who: Who, path: string) => (await as(v, who, "GET", path)).body;

  const made = await go("save a note", bo, "POST", "/capture", { content: "A page that was open saves this.", tags: ["open"], source: "web-ui", workspace: "personal" });
  await go("save to a shared locker", bo, "POST", "/capture", { content: "The tyres of the van are new.", tags: [], source: "web-ui", workspace: "company", team: lockers.field });
  await go("save where somebody approves", bo, "POST", "/capture", { content: "Bo proposes a blue logo.", tags: [], source: "web-ui", workspace: "company", team: lockers.design });
  await go("append", bo, "POST", "/append", { id: made.id, addition: "And this." });
  await go("edit", bo, "POST", "/update", { id: made.id, content: "A page that was open changes this.", tags: ["open", "two"] });
  await go("undo", bo, "POST", "/undo", { id: made.id });
  await go("status", bo, "POST", "/status", { id: made.id, status: "canonical" });
  await go("share", bo, "POST", "/share", { id: made.id, workspace: "company", team: lockers.field });
  await go("take back", bo, "POST", "/share", { id: made.id, workspace: "personal" });
  await go("link", owner, "POST", "/link", { source_id: ids.decision, target_id: ids.b, type: "relates_to" });
  await go("unlink", owner, "POST", "/unlink", { source_id: ids.decision, target_id: ids.b, type: "relates_to" });
  await go("done", bo, "POST", "/loops/resolve", { id: ids.due, action: "done" });
  await go("snooze", bo, "POST", "/due/snooze", { id: ids.due, until: "2027-04-01" });
  await go("clear a date", bo, "POST", "/due/clear", { id: ids.due });
  await go("how a decision went", owner, "POST", "/decisions/outcome", { id: ids.decision, result: "right", note: "Good." });
  await go("stop a standing one", owner, "POST", "/standing/stop", { id: ids.standing });
  await go("not now", owner, "POST", "/resurface/dismiss", { id: ids.a });
  await go("release a held one", bo, "POST", "/status", { id: ids.held, status: "canonical" });
  await go("bin", bo, "POST", "/forget", { id: made.id });
  const trash = (await get(bo, "/trash?limit=50"))?.items ?? [], thrown = trash.find((t: any) => t.id === made.id), old = trash.find((t: any) => t.id === ids.trash);
  await go("restore", bo, "POST", "/restore", { id: made.id, ...(thrown?.nonce && { nonce: thrown.nonce }) });
  await go("delete for good", bo, "POST", "/forget", { id: ids.trash, permanent: true, confirm: ids.trash, nonce: old?.nonce });
  await go("chat", bo, "POST", "/chat", { query: "Where is the van?", memories: [] });

  const waiting = (await get(ada, "/approvals?view=to_review"))?.requests ?? [];
  await go("approve a note", ada, "POST", `/approvals/${waiting[0]?.id}/approve`, { version: waiting[0]?.version });
  await go("refuse a note", ada, "POST", `/approvals/${waiting[1]?.id}/reject`, { reason: "Not this one." });
  await go("clear the answer", bo, "POST", `/approvals/${waiting[1]?.id}/dismiss`, {});

  if (ids.skill) {
    const at = (id: string, path: string) => `/skills/${id}${path}`;
    let s = await get(ada, at(ids.skill, ""));
    await go("change a skill draft", ada, "PUT", at(ids.skill, `/versions/${s.my_draft.number}`), { hash: s.my_draft.hash, description: "Use this every Friday.", text: "1. Write.\n2. Send.", base_version: 1 });
    s = await get(ada, at(ids.skill, ""));
    await go("publish a skill draft", ada, "POST", at(ids.skill, `/versions/${s.my_draft.number}/publish`), { hash: s.my_draft.hash, base_version: s.my_draft.base_version });
    await go("a new skill version", ada, "POST", at(ids.skill, "/versions"), { description: "Use this on Fridays.", text: "1. Send.", base_version: (await get(ada, at(ids.skill, ""))).current.number, action: "publish" });
    await go("copy a skill", ada, "POST", at(ids.skill, "/copy"), { locker: { kind: "team", team_id: lockers.design }, name: "weekly-copy", hash: (await get(ada, at(ids.skill, ""))).current.hash });
    await go("a skill off", ada, "POST", at(ids.skill, "/off"), { off: true });
    const wait = async (id: string) => (await get(ada, at(id, "")))?.waiting;
    let w = await wait(ids.skillWaits);
    await go("approve a skill", ada, "POST", at(ids.skillWaits, `/versions/${w.number}/approve`), { hash: w.hash, base_version: w.base_version });
    const second = await go("a skill for review", bo, "POST", "/skills", { locker: { kind: "team", team_id: lockers.design }, name: "colour-check", description: "Use this for colours.", text: "1. Look.", action: "publish" });
    w = await wait(second.id);
    await go("refuse a skill", ada, "POST", at(second.id, `/versions/${w.number}/refuse`), { hash: w.hash, reason: "Too short." });
    await go("throw a skill draft away", cy, "DELETE", at(ids.skillDraft, "/draft"), { hash: (await get(cy, at(ids.skillDraft, ""))).my_draft.hash });
    await go("archive a skill", ada, "POST", at(ids.skill, "/archive"), {});
  }

  out["a script saves"] = seen(await bearer(v, f.keys.save, "POST", "/capture", { content: "A script says that the van was washed." }));
  await go("a project", ada, "POST", "/projects", { name: "Garden house", description: "The new shed." });
  await go("profile", bo, "POST", "/team/profile", { name: "Bo B" });
  await go("own mail", bo, "POST", "/notifications/me", { email: false });
  await go("default locker", bo, "POST", "/lockers/default", { id: "personal" });
  await go("push check", bo, "POST", "/push/check", { endpoint: "https://push.example.com/bo" });
  await go("script key", bo, "POST", "/script-keys", { name: "Open tab", scopes: ["read"], locker: "personal", days: 30 });
  await go("backup key", owner, "POST", "/export-tokens", { name: "Open tab", teams: [lockers.field] });
  for (const who of [owner, ada]) {
    await go(`${who.name}: a setting`, who, "PATCH", "/config", { TIMEZONE: "Europe/Paris" });
    await go(`${who.name}: words`, who, "PATCH", "/config", { LOCKER_WORDS: "work" });
    await go(`${who.name}: a setting back`, who, "DELETE", "/config/TIMEZONE");
    await go(`${who.name}: words back`, who, "DELETE", "/config/LOCKER_WORDS");
    await go(`${who.name}: the daily limit`, who, "PATCH", "/config", { AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: 9000 });
    await go(`${who.name}: a secret`, who, "PUT", "/settings/secrets/RESEND_API_KEY", { value: "re_again" });
    await go(`${who.name}: a person`, who, "POST", "/team/members", { name: `New by ${who.name}`, email: `new-${who.name}@example.test`.toLowerCase(), role: "member", team: lockers.design });
  }
  await go("invite again", owner, "POST", "/team/members/invite", { id: cy.id });
  await go("disconnect tools", owner, "POST", "/team/members/unlink", { id: cy.id });
  await go("no longer suspended", owner, "POST", "/team/members/suspend", { id: eve.id, suspended: false });
  await go("rename a locker", owner, "POST", "/team/workspaces/rename", { id: lockers.field, name: "Field crew" });
  await go("open the Company Locker", owner, "POST", "/lockers/switch", { which: "company", on: true });
  await go("a locker", owner, "POST", "/team/workspaces", { name: "New one" });
  await go("into a locker", owner, "POST", "/team/workspaces/members", { team: lockers.field, id: eve.id });
  await go("role in a locker", owner, "POST", "/team/workspaces/members/role", { team: lockers.field, id: eve.id, role: "approver" });
  await go("mode", owner, "POST", "/team/workspaces/mode", { team: lockers.field, mode: "approval" });
  await go("sync an app", owner, "POST", "/integrations/notion/sync", {});
  await go("disconnect an app", owner, "POST", "/integrations/notion/disconnect", { purge: true });
  await go("import", bo, "POST", "/import?restore_teams=1&limit=50", { version: 3, entries: [{ id: "imported", content: "From a file.", tags: [], source: "file", created_at: 1 }], edges: [], projects: [], team_map: {} });
  await go("go on deleting a locker", owner, "POST", "/team/delete/continue", { team: lockers.old });
  await go("go on removing a person", owner, "POST", "/team/members/remove", { id: f.dee.id });
  await go("remove a person", owner, "POST", "/team/members/remove", { id: eve.id });
  await go("sign out", bo, "POST", "/sign-in/out", {});
  return out;
}

const VOLATILE = /^(rank|score|similarity|receipt|exported_at)$/;
/** Every place where two answers differ, as `path: before -> after`. */
export function differences(a: unknown, b: unknown, at = ""): string[] {
  // The text for an AI app holds the score too, rounded, in the line above each ID. Which notes it names, in which order and with what text, still counts.
  const unscored = (x: unknown) => typeof x === "string" && / app recall\b/.test(at) ? x.replace(/^(\d+\. \[.*\] )\(\d+% match\)(?=.*\nID: )/gm, "$1(match)") : x;
  if (Object.is(unscored(a), unscored(b))) return [];
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => VOLATILE.test(k) ? [] : differences((a as any)[k], (b as any)[k], Array.isArray(a) ? `${at}[${k}]` : `${at}.${k}`));
  }
  const short = (x: unknown) => (JSON.stringify(x) ?? "nothing").slice(0, 140);
  return [`${at}: ${short(a)} -> ${short(b)}`];
}
