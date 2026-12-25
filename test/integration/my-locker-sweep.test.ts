/**
 * One person uses their My Locker for everything there is. Then the owner and an admin ask every route that reads, download and
 * stream the activity log: not one word, tag, project, skill, search or note ID of it is anywhere.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { INTEGRATION_SYNC_CRON } from "../../src/integrations/mirror";
import worker from "../../src/index";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { scanAllRoutes } from "../helpers/route-scan";

const WORD = "quokka";
let w: ApprovalTeam;
let [dana, ada]: Person[] = [];
let sent: string[];
let logged: string;

beforeEach(async () => {
  sent = []; logged = "";
  resetSettingsKeyCache();
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => { logged += a.map((x) => (x instanceof Error ? x.stack : typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n"; });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { sent.push(`${url} ${init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body)}`); return Response.json({ text: "Success", code: 0, id: "x" }); }));
  w = await makeApprovalTeam();
  await w.setMode("open");
  [dana, ada] = [await w.person("Dana"), await w.person("Ada")];
  await w.run(`UPDATE users SET role = 'admin', email = 'ada@example.com' WHERE id = ?`, ada.id);
  await saveOrganizationSettings(w.env, w.admin.id, { ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on" } as any);
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.close(); });

it("nothing of My Locker is in what the owner or an admin reads or downloads, or what is streamed", async () => {
  const owner = (method: string, path: string, body?: unknown) => w.signedIn(w.admin, method, path, body);
  expect((await owner("POST", "/siem/streams", { kind: "splunk", name: "Main", url: "https://splunk.example.com", token: "t" })).status).toBe(201);
  await saveSetting(w.env, "SENTRY_DSN", "https://key@o1.ingest.sentry.io/2", w.admin.id);

  // ── What Dana does in My Locker ──
  const mine: string[] = [];
  const save = async (content: string, more = {}) => { const { body } = await w.rest(dana, "POST", "/capture", { content, workspace: "personal", ...more }); expect(body.id, JSON.stringify(body)).toBeTruthy(); mine.push(body.id); return body.id as string; };
  expect((await w.rest(dana, "POST", "/projects", { name: `${WORD} project`, workspace: "personal" })).status).toBeLessThan(300);
  const a = await save(`The ${WORD} sleeps by day`, { tags: [`${WORD}-tag`], project: `${WORD}-project` });
  const b = await save(`Another ${WORD} eats leaves at night`);
  const c = await save(`${WORD} due soon`, { tags: ["task"] });
  for (const [path, body] of [
    ["/update", { id: a, content: `The ${WORD} sleeps by night` }], ["/append", { id: a, addition: `and the ${WORD} sings` }], ["/status", { id: a, status: "canonical" }], ["/link", { source_id: a, target_id: b }], ["/unlink", { source_id: a, target_id: b }],
    ["/undo", { id: a }], ["/loops/resolve", { id: c, action: "done" }], ["/forget", { id: b }], ["/restore", { id: b }], ["/forget", { id: c }],
  ] as const) expect((await w.rest(dana, "POST", path, body)).status, path).toBeLessThan(300);
  const made = await w.signedIn(dana, "POST", "/skills", { name: `${WORD}-skill`, description: `How a ${WORD} is fed`, text: `Feed the ${WORD}`, locker: { kind: "personal" }, action: "publish" });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  for (const path of [`/recall?query=${WORD}`, `/list?tag=${WORD}-tag`, `/entry?id=${a}`, "/brief", "/export", "/trash"]) expect((await w.rest(dana, "GET", path)).status, path).toBe(200);
  for (const [tool, args] of [["recall", { query: WORD }], ["get", { id: a }], ["history", { id: a }], ["remember", { content: `A third ${WORD}` }]] as const) await w.mcp(dana, tool, args);
  mine.push(...(await w.rows(`SELECT id FROM entries WHERE workspace_id = ?`, dana.personal)).map((r) => r.id), ...(await w.rows(`SELECT id FROM skills WHERE workspace_id = ?`, dana.personal)).map((r) => r.id));
  // One is shared, and taken back again. That it was shared for a while may be known, so only its ID may be somewhere.
  const back = (await w.rest(dana, "POST", "/capture", { content: `Shared for a moment, this ${WORD}`, workspace: "personal" })).body.id;
  for (const to of [{ workspace: "company", team: w.team }, { workspace: "personal" }]) expect((await w.rest(dana, "POST", "/share", { id: back, ...to })).status).toBe(200);
  await w.rest(dana, "POST", "/update", { id: back, content: `Private again, this ${WORD}` });
  // And something in the shared locker, so that nothing below is empty for want of anything to say.
  // It was private before, and what it said then is private too.
  const shared = await w.seed(dana, dana.personal, { content: `A ${WORD} at first` });
  expect((await w.rest(dana, "POST", "/update", { id: shared, content: "A shared wombat" })).status).toBe(200);
  expect((await w.rest(dana, "POST", "/share", { id: shared, workspace: "company", team: w.team })).status).toBe(200);
  const up = await w.rest(dana, "POST", "/update", { id: shared, content: "A shared wombat, changed" }); expect(up.status, JSON.stringify(up.body)).toBe(200);
  await w.rest(dana, "GET", "/recall?query=wombat&workspace=company");
  await w.flush();

  // ── What anybody else sees ──
  const seen: [string, string][] = [];
  const refused: [string, string][] = []; // A refusal may hold nothing of it either.
  const answered = new Map<string, number>();
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const period = `from=${day(Date.now() - 86_400_000)}&to=${day(Date.now() + 86_400_000)}`;
  const paths = [...new Set(scanAllRoutes().found)].filter((r) => r.startsWith("GET ") && !/\/(scim\/v2|sign-in|oauth|setup)\b/.test(r)).map((r) => r.slice(4)
    .replace("capsules/*", "capsules/core").replace("/family/people/:id", `/family/people/${dana.id}`).replace(/:[a-z]+/g, a).replaceAll("*", "x"));
  for (const who of [w.admin, ada]) for (const path of paths) {
    const query = path === "/siem/download" ? `${period}&format=jsonl` : path === "/recall" ? `query=${WORD}` : `id=${a}&seq=1&tag=${WORD}-tag&workspace=company&limit=200`;
    for (const q of path === "/siem/download" ? [query, `${period}&format=csv`] : [query, `id=${a}`, `id=${shared}`, `id=${shared}&seq=1`, ""]) {
      const { status, body } = await w.signedIn(who, "GET", `${path}${q && `?${q}`}`);
      answered.set(`${who.name} ${path}`, status);
      (status === 200 ? seen : refused).push([`${who.name} ${path}?${q}`, typeof body === "string" ? body : JSON.stringify(body) ?? ""]);
    }
  }
  for (const who of [w.admin, ada]) for (const [tool, args] of [["recall", { query: WORD }], ["get", { id: a }], ["history", { id: a }], ["list_recent", {}], ["brief", {}], ["list_projects", {}], ["list_skills", {}], ["get_skill", { name: `${WORD}-skill` }], ["connections", { id: a }]] as const) {
    seen.push([`${who.name} ${tool} ${JSON.stringify(args)}`, (await w.mcp(who, tool, args)).text]);
  }
  await worker.scheduled({ cron: INTEGRATION_SYNC_CRON, scheduledTime: Date.now() } as ScheduledEvent, w.env, w.ctx);
  await w.flush();
  seen.push(["sent outside", sent.join("\n")], ["the Worker's own log", logged]);

  // The places that matter most did answer, and with something in them.
  const text = (name: string) => seen.filter(([n]) => n.includes(name)).map(([, t]) => t).join("\n");
  expect(text("sent outside")).toContain(shared);
  expect(text("Owner /siem/download")).toContain(shared);
  for (const who of ["Owner", "Ada"]) {
    expect(text(`${who} /team/activity`), who).toContain(shared);
    expect(text(`${who} /access-log`), who).toContain(dana.id);
  }
  expect(answered.get("Ada /siem/download")).not.toBe(200); // the owner's alone
  expect(seen.length).toBeGreaterThan(150);

  // An answer may repeat the ID or the tag in the question, so those are asked again about a note and a tag nobody has: nothing else may differ.
  const nobody = crypto.randomUUID();
  const same = (t: string) => t.replaceAll(a, "ID").replaceAll(nobody, "ID").replaceAll(`${WORD}-tag`, "TAG").replaceAll("nobodys-tag", "TAG").replace(/\b1[78]\d{11}\b/g, "NOW");
  let compared = 0;
  for (const who of [w.admin, ada]) {
    for (const path of paths.filter((p) => !/activity|siem|access-log/.test(p))) for (const q of [`id=${a}&tag=${WORD}-tag`, `id=${a}&seq=1`]) {
      const ask = async (question: string) => { const { status, body } = await w.signedIn(who, "GET", question); return `${status} ${same(typeof body === "string" ? body : JSON.stringify(body))}`; };
      const first = `${path}?${q}`;
      expect(await ask(first), `${who.name} ${first}`).toBe(await ask(first.replaceAll(a, nobody).replaceAll(`${WORD}-tag`, "nobodys-tag")));
      compared++;
    }
    for (const tool of ["get", "history", "connections"]) expect(same((await w.mcp(who, tool, { id: a })).text), tool).toBe(same((await w.mcp(who, tool, { id: nobody })).text));
  }
  expect(compared).toBeGreaterThan(100);

  const asked = (name: string, t: string) => [`${WORD}-tag`, a].reduce((rest, x) => (name.includes(x) ? rest.replaceAll(x, "") : rest), t);
  expect(refused.length).toBeGreaterThan(0);
  const leaks = [...seen, ...refused].map(([name, t]) => [name, asked(name, t)]).flatMap(([name, t]) => [WORD, ...mine].filter((x) => t.includes(x)).map((x) => `${name}: ${t.slice(Math.max(0, t.indexOf(x) - 60), t.indexOf(x) + 60)}`));
  expect(leaks).toEqual([]);
});
