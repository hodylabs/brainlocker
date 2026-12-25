/**
 * Fills three local brains with invented people and notes, for screenshots and for trying the app:
 * `demo-person` (one person), `demo-family` (Shared Lockers and a Family Locker) and `demo-company`
 * (Team Lockers, a Company Locker, memories waiting for approval). Three, because the names of the
 * lockers are one setting for a whole install.
 *
 * Every note goes in through the real POST /capture or the real MCP `remember`, so it is embedded and
 * searchable, and is then dated back. Everything here is made up: no real person, company or address.
 */
import worker from "../../src/index";
import { VERSIONS_SINCE_KV_KEY } from "../../src/constants";
import { resolveIdentityByUserId } from "../../src/lib/identity";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { ChatSession, idFrom, setUpBrain, type BrainSetup } from "./chat-walkthroughs/common";

const OWNER_TOKEN = "ux-harness-local-token";
const MINUTE = 60_000;
const DAY = 86_400_000;
const now = Date.now();
/** "22 January", so that a note about a coming date stays true whenever this runs. */
const inDays = (n: number): string => new Date(now + n * DAY).toLocaleDateString("en-GB", { day: "numeric", month: "long", timeZone: "UTC" });
const weekdayIn = (n: number): string => new Date(now + n * DAY).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" });
/** The same day as the `when` a note is saved with. */
const isoIn = (n: number): string => new Date(now + n * DAY).toISOString().slice(0, 10);

/** The AI apps notes come from, with the `source` each one is told to pass (AI_Instructions/). */
const APPS = { Claude: "claude-desktop", ChatGPT: "chatgpt", Gemini: "gemini", Cursor: "cursor" } as const;
type App = keyof typeof APPS;

interface Note {
  /** Days ago. */
  ago: number;
  text: string;
  tags?: string[];
  project?: string;
  /** Saved by this AI app. Left out: written in the dashboard. */
  via?: App;
  /** From a phone shortcut instead of the dashboard. */
  phone?: true;
  /** Key in `people`. Left out: the owner. */
  by?: string;
  /** Key in `lockers`, or "all" for the Company or Family Locker. Left out: My Locker. */
  locker?: string;
  /** Owed to someone, or by them, on a day this many days from now. */
  owedTo?: string;
  owedBy?: string;
  dueIn?: number;
  /** Worth reading again: home shows one such note older than two months. */
  important?: true;
  /** Claude later marks it as confirmed. */
  confirmed?: true;
  /** Something that happened or was decided, and not a fact or a rule: the kind the model would give it. */
  event?: true;
}

interface Demo {
  owner: { name: string; email: string };
  words?: "family";
  /** The Company or Family Locker's name. */
  all?: string;
  people?: Record<string, { name: string; email: string }>;
  lockers?: Record<string, { name: string; people: string[] }>;
  projects: { id: string; name: string; description: string; locker?: string }[];
  notes: Note[];
  /** Notes that belong together, each found by a few of its words. Both have to be in the same locker. */
  links: [string, string][];
  /** What an AI app looked up, so that home can show which notes are used. */
  asked: string[];
  /** Changes to the Company Locker wait for an admin, and each `by` asks to move a note there. */
  waiting?: { by: string; text: string; tags: string[]; ago: number }[];
}

const DEMOS: Record<string, Demo> = {
  "demo-person": {
    owner: { name: "Mara Ottermoor", email: "mara@ottermoor.example" },
    projects: [
      { id: "night-ferry", name: "Pemble and the Night Ferry", description: "My first picture book, 32 pages, for ages 3 to 6." },
      { id: "porto-trip", name: "Porto in spring", description: "Five days in Porto with Ilse, mostly by train and on foot." },
      { id: "balcony", name: "Balcony garden", description: "What grows on a small balcony that faces east." },
    ],
    notes: [
      { ago: 88.3, text: "Rule for every new client: agree the number of revision rounds before the first sketch. Two rounds are included, more cost extra.", tags: ["work", "rules"], important: true, confirmed: true },
      { ago: 29.2, text: "I write best before ten in the morning. Keep mornings free of calls.", tags: ["preferences"], via: "Claude" },
      { ago: 28.1, text: "Short answers first, details only when I ask for them.", tags: ["preferences"], via: "ChatGPT" },
      { ago: 26.3, text: "Tomatoes failed last summer: the balcony only gets sun until noon. Grow lettuce, chives and peas instead.", tags: ["garden"], project: "balcony", event: true },
      { ago: 24.2, text: "The picture book is 32 pages: 14 full spreads plus four single pages at the front and back.", tags: ["book"], project: "night-ferry", via: "ChatGPT" },
      { ago: 22.4, text: "Ilse does not eat fish. Look for restaurants in Porto with a good choice of vegetables.", tags: ["travel", "people"], project: "porto-trip", phone: true },
      { ago: 21.1, text: "Paper for final art: 300 g cold pressed, cut to 40 by 30 cm. The thinner sheets buckled.", tags: ["materials", "work"], via: "Claude" },
      { ago: 18.2, text: "Decision for Pemble and the Night Ferry: Pemble carries a red lantern on every spread, so small children always know where to look.", tags: ["book", "decision"], project: "night-ferry", via: "Claude", confirmed: true, event: true },
      { ago: 19.1, text: `The weekly call with Petra is on ${weekdayIn(2)} at two.`, tags: ["work", "people"], via: "Claude" },
      { ago: 17.3, text: "Peas go in the deep box by the wall, lettuce in the two long boxes on the rail.", tags: ["garden"], project: "balcony" },
      { ago: 15.2, text: "Train from Lisbon to Porto takes about three hours. Sit on the left for the river.", tags: ["travel"], project: "porto-trip", via: "Gemini" },
      { ago: 14.1, text: "Bookkeeping: scan receipts on the last Friday of the month, not whenever I find one.", tags: ["work", "rules"], phone: true },
      { ago: 12.3, text: "Watercolour and ink for Pemble and the Night Ferry. The digital test looked too clean for a story that happens at night.", tags: ["book", "decision"], project: "night-ferry", event: true },
      { ago: 11.2, text: "Portfolio site: show eight projects at most, newest first, with one line about each.", tags: ["work", "website"], via: "Cursor" },
      { ago: 9.4, text: "We want two quiet mornings in Porto with no plans at all.", tags: ["travel", "preferences"], project: "porto-trip", via: "Gemini" },
      { ago: 8.1, text: "My reading glasses are +1.25. The spare pair is in the blue drawer.", tags: ["home"], phone: true },
      { ago: 6.2, text: `Petra, my editor, wants the first six spreads of the picture book by ${inDays(30)}.`, tags: ["book", "people"], project: "night-ferry", via: "Claude", owedTo: "Petra", dueIn: 30 },
      { ago: 5.3, text: "The portfolio site is plain HTML on purpose. No page builder, so it still opens in ten years.", tags: ["website", "decision"], via: "Cursor" },
      { ago: 4.2, text: "Guesthouse in Porto: ask for a room at the back, the street side is loud on weekends.", tags: ["travel"], project: "porto-trip" },
      { ago: 3.1, text: "Moved the storm in Pemble and the Night Ferry from spread 9 to spread 7. The middle felt slow.", tags: ["book"], project: "night-ferry", via: "ChatGPT", event: true },
      { ago: 2.3, text: "Joris still has my large light table and brings it back this week.", tags: ["work", "people"], phone: true, owedBy: "Joris", dueIn: 3 },
      { ago: 1.4, text: "Colours for the night scenes: indigo, a little raw umber, and the lantern in cadmium red.", tags: ["book", "materials"], project: "night-ferry", via: "Claude" },
      { ago: 0.9, text: "Chives survived the first frost without a cover.", tags: ["garden"], project: "balcony", phone: true, event: true },
      { ago: 0.3, text: "Ilse can travel from the second week of April. Book the train once she has her days off.", tags: ["travel", "people"], project: "porto-trip", via: "Gemini" },
      { ago: 0.1, text: `Send Petra the new page plan before the call on ${weekdayIn(2)}.`, tags: ["book"], project: "night-ferry", via: "Claude", owedTo: "Petra", dueIn: 2 },
    ],
    links: [
      ["red lantern on every spread", "cadmium red"], ["red lantern on every spread", "32 pages"], ["Watercolour and ink", "300 g cold pressed"],
      ["Moved the storm", "32 pages"], ["Send Petra", "Moved the storm"], ["first six spreads", "32 pages"], ["Watercolour and ink", "cadmium red"],
      ["Guesthouse in Porto", "quiet mornings"], ["Ilse can travel", "Train from Lisbon"], ["Peas go in", "Tomatoes failed"],
    ],
    asked: ["What does Pemble carry in the picture book?", "Which colours for the night scenes?", "How many pages is the picture book?", "What does Ilse eat?", "When is the call with Petra?", "What do I need for final art?"],
  },

  "demo-family": {
    owner: { name: "Iris Oakhollow", email: "iris@oakhollow.example" },
    words: "family",
    all: "Oakhollow family",
    people: {
      theo: { name: "Theo Oakhollow", email: "theo@oakhollow.example" },
      juno: { name: "Juno Oakhollow", email: "juno@oakhollow.example" },
      wren: { name: "Wren Oakhollow", email: "wren@oakhollow.example" },
    },
    lockers: {
      parents: { name: "Parents", people: ["theo"] },
      cabin: { name: "Lake cabin", people: ["theo", "wren"] },
    },
    projects: [
      { id: "lake-cabin", name: "Lake cabin", description: "Repairs, keys and weekends at the cabin.", locker: "cabin" },
      { id: "birthday", name: "Wren turns 70", description: "The party, the guests and the present.", locker: "parents" },
    ],
    notes: [
      { ago: 80.2, text: "Main water valve: behind the white panel in the laundry room. Turn it right to close it.", tags: ["house"], locker: "all", important: true, confirmed: true },
      { ago: 27.1, text: "Juno cannot eat hazelnuts. Almonds and walnuts are fine.", tags: ["food", "health"], locker: "all", confirmed: true },
      { ago: 25.3, text: "Bins: paper on the first Monday of the month, glass on the third.", tags: ["house"], locker: "all", by: "theo", phone: true },
      { ago: 22.2, text: "The cabin key is with the neighbour in the yellow house. Ring before nine in the evening.", tags: ["cabin"], locker: "cabin", project: "lake-cabin", by: "wren", phone: true },
      { ago: 20.1, text: "Pancakes for six: 500 g flour, 1 litre milk, 6 eggs, a pinch of salt. Let it rest for half an hour.", tags: ["food", "recipes"], locker: "all", via: "ChatGPT", by: "theo" },
      { ago: 17.2, text: "Close the cabin for winter: drain the pipes, take the food out, leave the fridge door open.", tags: ["cabin", "checklist"], locker: "cabin", project: "lake-cabin", via: "Claude" },
      { ago: 15.1, text: "Juno has swimming on Tuesday and drums on Thursday. Pick-up is at half past five.", tags: ["school"], locker: "all", by: "juno", phone: true },
      { ago: 13.3, text: "The boiler was serviced last month. The next service is due in autumn.", tags: ["house"], locker: "all", via: "Gemini", by: "theo", event: true },
      { ago: 10.2, text: "Present for Wren: the walking boots she tried on, size 39, in green.", tags: ["birthday"], locker: "parents", project: "birthday", via: "Claude" },
      { ago: 8.3, text: "Fourteen guests for the party. The long table seats ten, so borrow the folding one.", tags: ["birthday"], locker: "parents", project: "birthday", by: "theo" },
      { ago: 6.1, text: "The third step to the cabin jetty is loose. Bring four long screws next time.", tags: ["cabin", "repairs"], locker: "cabin", project: "lake-cabin", by: "wren" },
      { ago: 4.2, text: "Film night is Friday, and Juno picks this week.", tags: ["plans"], locker: "all", by: "juno", phone: true },
      { ago: 3.1, text: "I like the aisle seat, and never the last row.", tags: ["preferences"] },
      { ago: 1.2, text: "Parent evening at school: ask about the class trip and the maths group.", tags: ["school"], locker: "parents", via: "Claude", owedTo: "Theo", dueIn: 4 },
      { ago: 0.4, text: "The cat eats twice a day, half a cup each time, and nothing from the table.", tags: ["house"], locker: "all", via: "Claude" },
    ],
    links: [["Present for Wren", "Fourteen guests"], ["third step", "Close the cabin"], ["cabin key", "Close the cabin"], ["water valve", "boiler was serviced"], ["Pancakes for six", "hazelnuts"]],
    asked: ["Where is the water valve?", "What can Juno not eat?", "Who has the cabin key?", "When is swimming?"],
  },

  "demo-company": {
    owner: { name: "Edda Thistlewode", email: "edda@quillberry.example" },
    all: "Quillberry Toys",
    people: {
      tobin: { name: "Tobin Wexcombe", email: "tobin@quillberry.example" },
      suki: { name: "Suki Fernhill", email: "suki@quillberry.example" },
      bram: { name: "Bram Oster", email: "bram@quillberry.example" },
    },
    lockers: {
      workshop: { name: "Workshop", people: ["tobin", "bram"] },
      shop: { name: "Shop and orders", people: ["suki"] },
    },
    projects: [
      { id: "stacking-boats", name: "Stacking boats", description: "Five wooden boats that stack. For ages 2 and up.", locker: "workshop" },
      { id: "spring-fair", name: "Spring fair", description: "Our stand at the spring toy fair.", locker: "shop" },
    ],
    notes: [
      { ago: 84.2, text: "We repair any toy we made, for as long as we can get the wood. The customer pays only the postage.", tags: ["policy"], locker: "all", important: true, confirmed: true },
      { ago: 28.2, text: "Office hours for customers are 9 to 16, Monday to Friday. We answer mail within two working days.", tags: ["policy", "customers"], locker: "all" },
      { ago: 25.1, text: "Beech for everything small children chew. Pine splinters.", tags: ["materials", "safety"], locker: "workshop", by: "tobin", confirmed: true },
      { ago: 23.3, text: "Sand to 240 before the first coat of oil, and once by hand after it.", tags: ["materials"], locker: "workshop", by: "bram", phone: true },
      { ago: 20.2, text: "Shops order in boxes of twelve. Single pieces only go to people who buy from our own site.", tags: ["orders"], locker: "shop", via: "ChatGPT", by: "suki" },
      { ago: 18.1, text: "Stacking boats: round the mast to 8 mm. The 6 mm mast snapped in the drop test.", tags: ["design", "safety"], locker: "workshop", project: "stacking-boats", via: "Claude", by: "tobin" },
      { ago: 15.3, text: "The biggest boat is 14 cm long, so all five fit in the small parcel.", tags: ["design"], locker: "workshop", project: "stacking-boats", by: "bram" },
      { ago: 13.2, text: "Fair stand: three metres wide, with one low table where children can play.", tags: ["fair"], locker: "shop", project: "spring-fair", via: "Gemini", by: "suki" },
      { ago: 11.1, text: "The order form checks the postcode before it shows the delivery price.", tags: ["website", "orders"], locker: "shop", via: "Cursor", by: "suki" },
      { ago: 9.2, text: "New staff start with a week in the workshop, whatever their job is.", tags: ["people", "policy"], locker: "all" },
      { ago: 7.3, text: "Boat colours: sea blue, moss, mustard, brick and natural. No varnish, only coloured oil.", tags: ["design"], locker: "workshop", project: "stacking-boats", via: "Claude", by: "tobin" },
      { ago: 5.2, text: "Prices for the fair are the same as on our site. No fair discount.", tags: ["fair", "decision"], locker: "shop", project: "spring-fair", via: "Claude" },
      { ago: 4.1, text: `Tobin has forty sets of boats ready by ${inDays(12)}.`, tags: ["fair"], locker: "workshop", project: "stacking-boats", via: "Claude", owedBy: "Tobin", dueIn: 12 },
      { ago: 2.2, text: "A customer asked for a boat without small parts for a nursery. The two largest boats alone are fine.", tags: ["customers"], locker: "shop", via: "ChatGPT", by: "suki", event: true },
      { ago: 1.3, text: "Ask Bram which two weeks he wants off in summer.", tags: ["people"], owedTo: "Bram", dueIn: 3 },
      { ago: 0.5, text: "The oil needs a full day to dry when the workshop is below 15 degrees.", tags: ["materials"], locker: "workshop", by: "bram", phone: true },
      { ago: 0.2, text: "Wrap boats in paper, not foil. Foil marked the oil on two sets.", tags: ["orders", "materials"], locker: "shop", via: "Claude", by: "suki" },
    ],
    links: [["round the mast", "Beech for everything"], ["biggest boat", "round the mast"], ["Boat colours", "Sand to 240"], ["Prices for the fair", "Fair stand"], ["Wrap boats", "boxes of twelve"], ["Sand to 240", "oil needs a full day"]],
    asked: ["Which wood is safe for small children?", "How do we wrap boats?", "How thick is the mast?", "Do we give a discount at the fair?", "How long does the oil dry?"],
    waiting: [
      { by: "suki", text: "Returns: customers have 30 days to send a toy back. We pay the postage when the fault is ours.", tags: ["policy", "orders"], ago: 0.15 },
      { by: "tobin", text: "Every toy gets a drop test from one metre, five times, before we sell the first one.", tags: ["policy", "safety"], ago: 1.1 },
    ],
  },
};

async function seedDemo(brain: string, demo: Demo): Promise<void> {
  const { handle, identity, ctx, drain }: BrainSetup = await setUpBrain(brain);
  const { env } = handle;
  try {
    const api = async (token: string, method: string, path: string, body: unknown): Promise<any> => {
      const response = await (worker as { fetch: (r: Request, e: unknown, c: unknown) => Promise<Response> }).fetch(new Request(`http://localhost${path}`, {
        method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
      }), env, ctx);
      const answer = await response.json() as { ok?: boolean };
      if (!response.ok || answer.ok === false) throw new Error(`${brain}: ${method} ${path} answered ${response.status} ${JSON.stringify(answer)}`);
      await drain();
      return answer;
    };
    /** A memory and everything written about it, moved to when it is said to have happened. */
    const dateBack = async (id: string, ago: number) => {
      await drain();
      const at = Math.round(now - ago * DAY);
      await env.DB.batch([
        env.DB.prepare(`UPDATE entries SET created_at = ?, updated_at = NULL WHERE id = ?`).bind(at, id),
        env.DB.prepare(`UPDATE entry_events SET created_at = ? WHERE entry_id = ?`).bind(at, id),
        env.DB.prepare(`UPDATE share_requests SET created_at = ? WHERE entry_id = ?`).bind(at + MINUTE, id),
      ]);
    };

    const tokens: Record<string, string> = { owner: OWNER_TOKEN };
    const ids: Record<string, string> = { owner: identity.userId };
    const lockers: Record<string, string> = {};
    await api(OWNER_TOKEN, "POST", "/team/profile", demo.owner);
    if (demo.words) await api(OWNER_TOKEN, "PATCH", "/config", { LOCKER_WORDS: demo.words });
    if (demo.all) {
      await api(OWNER_TOKEN, "POST", "/lockers/switch", { which: "teams", on: true });
      await api(OWNER_TOKEN, "POST", "/lockers/switch", { which: "company", on: true });
      lockers.all = (await ensureTenantBootstrap(env)).companyWorkspaceId;
      await api(OWNER_TOKEN, "POST", "/team/workspaces/rename", { id: lockers.all, name: demo.all });
    }
    for (const [key, person] of Object.entries(demo.people ?? {})) {
      const made = await api(OWNER_TOKEN, "POST", "/team/members", { ...person, role: "member" });
      tokens[key] = made.token;
      ids[key] = made.member.userId;
    }
    for (const [key, locker] of Object.entries(demo.lockers ?? {})) {
      const made = await api(OWNER_TOKEN, "POST", "/team/workspaces", { name: locker.name });
      lockers[key] = made.team.id;
      for (const person of locker.people) await api(OWNER_TOKEN, "POST", "/team/workspaces/members", { team: lockers[key], id: ids[person] });
    }
    const place = (locker?: string) => (locker ? { workspace: "company", team: lockers[locker] } : { workspace: "personal" });
    for (const { locker, ...project } of demo.projects) await api(OWNER_TOKEN, "POST", "/projects", { ...project, ...place(locker) });

    const saved: { id: string; text: string }[] = [];
    const idOf = (words: string) => saved.find((n) => n.text.includes(words))?.id ?? (() => { throw new Error(`${brain}: no note says ${words}`); })();
    const askClaude = async (calls: [string, Record<string, unknown>][], person = identity.userId) => {
      const session = new ChatSession(env, ctx, (await resolveIdentityByUserId(env, person))!, "demo", { clientName: "Claude" });
      for (const [tool, args] of calls) await session.call(tool, args);
      await session.close();
      await drain();
    };
    for (const note of demo.notes) {
      const who = note.by ?? "owner";
      const input = {
        content: note.text, tags: note.tags, ...place(note.locker),
        ...(note.project && { project: note.project }),
        ...(note.owedTo && { owed_to: note.owedTo }), ...(note.owedBy && { owed_by: note.owedBy }),
        ...(note.dueIn !== undefined && { when: isoIn(note.dueIn) }),
      };
      let id: string | null;
      if (note.via) {
        const session = new ChatSession(env, ctx, (await resolveIdentityByUserId(env, ids[who]))!, "demo", { clientName: note.via });
        const call = await session.call("remember", { ...input, source: APPS[note.via] });
        id = idFrom(call.reply);
        await session.close();
        if (!id) throw new Error(`${brain}: remember answered ${call.reply ?? call.errorMessage}`);
      } else {
        id = (await api(tokens[who], "POST", "/capture", { ...input, source: note.phone ? "phone" : "web-ui" })).id as string;
      }
      saved.push({ id, text: note.text });
      await dateBack(id, note.ago);
      // What the model would say of it. The offline stand-in for the model has no opinion.
      await env.DB.prepare(`UPDATE entries SET importance_score = ?, tags = json_insert(tags, '$[#]', ?) WHERE id = ?`)
        .bind(note.important || note.confirmed ? 4 : note.project ? 3 : 2, note.event ? "kind:episodic" : "kind:semantic", id).run();
      const landed = await env.DB.prepare(`SELECT workspace_id FROM entries WHERE id = ?`).bind(id).first<{ workspace_id: string }>();
      if (note.locker ? landed?.workspace_id !== lockers[note.locker] : Object.values(lockers).includes(landed!.workspace_id)) {
        throw new Error(`${brain}: this note is in the wrong locker: ${note.text}`);
      }
      if (note.confirmed) {
        // By Claude an hour or so ago, so that home has a change by an AI app to show.
        await askClaude([["set_status", { id, status: "canonical" }]]);
        await env.DB.prepare(`UPDATE entry_events SET created_at = ? WHERE entry_id = ? AND event = 'status_changed'`).bind(now - 75 * MINUTE, id).run();
      }
    }

    if (demo.waiting) {
      // Nobody has a passkey in a brain made by a script, so the owner's token may approve.
      await api(OWNER_TOKEN, "PATCH", "/config", { APPROVALS_WITHOUT_SSO: "on" });
      await api(OWNER_TOKEN, "POST", "/team/workspaces/mode", { team: lockers.all, mode: "approval" });
      for (const { by, text, tags, ago } of demo.waiting) {
        const { id } = await api(tokens[by], "POST", "/capture", { content: text, tags, source: "phone", ...place() });
        await api(tokens[by], "POST", "/share", { id, ...place("all") });
        await dateBack(id, ago);
      }
    }

    await askClaude([
      ...demo.links.map(([from, to]): [string, Record<string, unknown>] => ["link", { source_id: idOf(from), target_id: idOf(to) }]),
      ...demo.asked.map((query): [string, Record<string, unknown>] => ["recall", { query, topK: 2 }]),
    ]);

    // Changes are recorded from before the first note, not from the minute this script ran.
    await env.OAUTH_KV.put(VERSIONS_SINCE_KV_KEY, String(now - 90 * DAY));

    // Checks what a picture would show wrong: a note merged into another, held back, or out of reach of search.
    const count = async (sql: string) => (await env.DB.prepare(sql).first<{ n: number }>())!.n;
    const expected = {
      notes: demo.notes.length + (demo.waiting?.length ?? 0), waiting: demo.waiting?.length ?? 0, links: demo.links.length, "not searchable": 0, marked: [] as string[], "em dashes": 0,
    };
    const found = {
      notes: await count(`SELECT COUNT(*) AS n FROM entries`),
      waiting: await count(`SELECT COUNT(*) AS n FROM share_requests WHERE status = 'pending'`),
      links: await count(`SELECT COUNT(*) AS n FROM edges WHERE provenance = 'explicit'`),
      "not searchable": await count(`SELECT COUNT(*) AS n FROM entries WHERE vector_ids = '[]'`),
      marked: (await env.DB.prepare(`SELECT content FROM entries WHERE tags LIKE '%quarantine:%' OR tags LIKE '%duplicate-candidate%'`).all<{ content: string }>()).results.map((r) => r.content),
      "em dashes": await count(`SELECT COUNT(*) AS n FROM entries WHERE instr(content, char(8212)) > 0`),
    };
    if (JSON.stringify(found) !== JSON.stringify(expected)) throw new Error(`${brain}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(found)}`);
    console.log(`ux-harness: ${brain} is ready with ${found.notes} notes. Run it with UX_BRAIN=${brain} npm run dev:local`);
  } finally {
    await drain();
    await handle.close();
  }
}

const only = process.argv[2];
if (only && !DEMOS[only]) {
  console.error(`usage: npm run ux:demo -- [${Object.keys(DEMOS).join("|")}]`);
  process.exit(2);
}
for (const [brain, demo] of Object.entries(DEMOS)) if (!only || only === brain) await seedDemo(brain, demo);
