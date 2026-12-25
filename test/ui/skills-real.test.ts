/** The Skills screens against the Worker's own /skills routes and a real database, each person signed in with a session. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { createSession } from "../../src/lib/session";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { bootDashboard, settle } from "./_dashboard-harness";
import { realNodes } from "./_mini-dom";
import { SKILL_FILE } from "./_skills-fake";

let t: ApprovalTeam;
beforeEach(async () => { t = await makeApprovalTeam(); });
afterEach(() => t.close());

/** The dashboard as `who` has it. The browser adds the cookie and the Origin; every other header is the page's own. */
async function page(who: Person, method: "oidc" | "passkey" = "oidc") {
  await t.run(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`, who.id);
  const Cookie = (await createSession(t.env, who.id, method, "k"))!.cookie.split(";")[0];
  let asked = 0;
  const d = await bootDashboard({
    answer: async (r) => {
      asked++;
      const res = await worker.fetch(new Request(`http://localhost${r.url.slice(new URL(r.url).origin.length)}`, {
        method: r.method, headers: { ...Object.fromEntries(r.headers), Cookie, Origin: "http://localhost" }, body: r.body === undefined ? undefined : JSON.stringify(r.body),
      }), t.env, t.ctx);
      const body = await res.text();
      await t.flush();
      asked--;
      return { status: res.status, body: /json/.test(res.headers.get("Content-Type") ?? "") ? JSON.parse(body) : body };
    },
  });
  const quiet = async () => { do await settle(); while (asked); await settle(); };
  await quiet();
  const $ = realNodes(d.ctx, ["skills-body", "review-skills"]);
  const click = async (id = "") => { await $(id).fire("click"); await quiet(); };
  const row = (name: string) => $("skills-body").all().find((el: any) => el.id.startsWith("skill-row-") && el.seen.includes(name))?.id;
  const go = async (tab: string) => { d.ctx.switchTab(tab); await quiet(); };
  const seen = () => $("skills-body").seen.replace(/\s+/g, " ");
  return {
    ...d, $, click, go, row, seen, quiet,
    type: async (id: string, text: string) => { $(id).value = text; await $(id).fire("input"); },
    submit: async (id = "skill-form") => { await $(id).fire("submit"); await quiet(); },
    show: async (name: string) => { await go("skills"); if (d.run("skillView") !== "list") await click("skill-back"); await click(row(name)); },
    review: async () => { await go("review"); return $("review-skills").seen.replace(/\s+/g, " "); },
    confirmed: async () => { await d.confirm(); await quiet(); },
    pick: async (id: string, value: string) => { $(id).value = value; await $(id).fire("change"); },
    said: () => d.toasts.at(-1)?.message,
    id: () => d.run("skillOpen.id"),
  };
}
type Page = Awaited<ReturnType<typeof page>>;

async function write(d: Page, name: string, place: string, text = "1. Ask for the size.", send = true) {
  await d.go("skills");
  d.ctx.startSkillForm({});
  await d.type("skill-name", name);
  await d.type("skill-use", "A customer asks for prices.");
  await d.type("skill-text", text);
  await d.pick("skill-place", place);
  if (send) await d.submit();
  else await d.click("skill-draft");
}
const company = () => `team:${t.team}`;

describe("the Skills screens on the real routes", () => {
  it("send for approval, refuse with a reason, change, approve, switch off, archive and restore", async () => {
    const sam = await page(t.sam);
    await write(sam, "Write an offer", company());
    expect(sam.said()).toContain("Waiting for approval");
    const post = sam.sent.find((r) => r.method === "POST" && r.path === "/skills")!;
    expect([post.headers.get("X-SB-Session"), post.headers.get("Authorization")]).toEqual(["1", null]);
    expect(sam.seen()).toMatch(/Eli Ross|Gina Park/);

    const eli = await page(t.eli);
    expect(await eli.review()).toContain("Ask for the size.");
    const id = eli.run("skillReviews[0].id");
    await eli.click(`skill-reject-${id}`);
    await eli.type("skill-reason", "Ask for the wood too.");
    await eli.click("skill-reject-send");
    expect(eli.said()).toBe(eli.ctx.t("approvals.rejectedToast"));

    await sam.show("write-an-offer");
    expect(sam.seen()).toContain("was not approved by Eli Ross.");
    expect(sam.seen()).toContain("Ask for the wood too.");
    await sam.click("skill-change");
    await sam.type("skill-text", "1. Ask for the size and the wood.");
    await sam.submit();
    expect(sam.seen()).toContain("This skill is waiting for approval");

    const gina = await page(t.gina);
    await gina.review();
    await gina.click(`skill-approve-${id}`);
    expect(gina.said()).toContain("Version 2 is now in use");

    await sam.show("write-an-offer");
    expect(sam.seen()).toContain("Gina Park");
    expect(() => sam.$("skill-archive")).toThrow();
    sam.$(`skill-switch-${id}`).checked = false;
    await sam.$(`skill-switch-${id}`).fire("change");
    await sam.go("skills");
    expect((await t.rows(`SELECT user_id FROM skills_off`)).map((r) => r.user_id)).toEqual([t.sam.id]);

    await gina.show("write-an-offer");
    await gina.click("skill-archive");
    await gina.confirmed();
    expect(gina.row("write-an-offer")).toBeUndefined();
    await gina.click("skills-archived-toggle");
    await gina.click(gina.row("write-an-offer"));
    await gina.click("skill-restore");
    expect(gina.said()).toBe("Restored");
  });

  it("say why a passkey cannot publish alone, an author who left cannot be approved, and drafts are full", async () => {
    await t.run(`INSERT INTO workspaces (id, kind, name, share_mode, created_at) VALUES ('ws-side', 'company', 'Side', 'open', ?)`, Date.now() + 1000);
    await t.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, 'ws-side', 'approver', 1)`, t.gina.id);
    await t.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('k', 'c', ?, 'localhost', 'x', 0, 'k', 1)`, t.gina.id);
    const passkey = await page(t.gina, "passkey");
    await write(passkey, "Alone", "team:ws-side");
    expect(passkey.$("skill-next").seen).toContain("sign in with single sign-on. A passkey is not enough");
    expect(passkey.$("skill-error").seen).toContain("sign in with single sign-on. A passkey is not enough");
    expect(await t.rows(`SELECT 1 FROM skills`)).toEqual([]);

    const sam = await page(t.sam);
    await write(sam, "Write an offer", company());
    await t.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, t.sam.id, t.team);
    const gina = await page(t.gina);
    await gina.review();
    const id = gina.run("skillReviews[0].id");
    await gina.click(`skill-approve-${id}`);
    expect(gina.said()).toContain("suspended or no longer in this locker");
    await gina.click(`skill-reject-${id}`);
    await gina.type("skill-reason", "Gone.");
    await gina.click("skill-reject-send");
    // What the sentence promised: the text can be sent again from the skill.
    await gina.show("write-an-offer");
    await gina.click("skill-change");
    expect(gina.$("skill-text").value).toBe("1. Ask for the size.");
    await gina.submit();
    expect(gina.said()).toContain("Waiting for approval");

    for (let i = 0; i < 20; i++) await write(gina, `Draft ${i}`, "personal", "1. x", false);
    await write(gina, "One more", "personal", "1. x", false);
    expect(gina.$("skill-error").seen).toContain("20 drafts");
  });

  it("publish alone, copy, export, use an earlier version again, and import", async () => {
    const d = await page(t.sam);
    await write(d, "My note", "personal");
    expect(d.said()).toBe("Published");
    await d.click("skill-change");
    await d.type("skill-text", "1. Three lines.");
    await d.submit();
    expect(d.seen()).toContain("Three lines.");
    let file = "";
    d.ctx.downloadTextFile = (_doc: unknown, text: string) => { file = text; };
    await d.click("skill-export");
    expect(file).toContain(`name: "my-note"`);
    await d.click("skill-again-1");
    expect(d.seen()).toContain("Version 3");
    await d.click("skill-copy");
    await d.pick("skill-place", company());
    await d.submit("skill-copy-form");
    expect(d.seen()).toContain("This skill is waiting for approval");

    await d.go("skills");
    d.ctx.openSkillImport();
    d.$("skill-file").files = [{ size: SKILL_FILE.length, text: async () => SKILL_FILE }];
    await d.$("skill-file").fire("change");
    await d.quiet();
    expect(d.seen()).toContain("Not saved yet");
    await d.pick("skill-place", "personal");
    await d.click("skill-send");
    expect(d.seen()).toContain("check-a-wood-delivery");
    expect((await t.rows(`SELECT name FROM skills ORDER BY created_at, rowid`)).map((r) => r.name)).toEqual(["my-note", "my-note", "check-a-wood-delivery"]);
  });

  it("save a draft, publish it, discard one next to a published version, and one that is all there is", async () => {
    const d = await page(t.sam);
    await write(d, "First", "personal", "1. One.", false);
    await d.click("skill-change");
    await d.type("skill-text", "1. Two.");
    await d.submit();
    expect(d.said()).toBe("Published");
    await d.click("skill-change");
    await d.type("skill-text", "1. Three.");
    await d.click("skill-draft");
    await d.click("skill-discard");
    await d.confirmed();
    expect(d.said()).toBe("Draft discarded");
    expect(d.seen()).toContain("1. Two.");
    expect(d.seen()).not.toContain("is a draft");

    await write(d, "Second", "personal", "1. One.", false);
    await d.click("skill-discard");
    await d.confirmed();
    expect(d.row("second")).toBeUndefined();
    expect((await t.rows(`SELECT name FROM skills`)).map((r) => r.name)).toEqual(["first"]);
  });

  it("show the draft of another window before it is replaced, and the one made while a version in use was changed", async () => {
    const [d, other] = [await page(t.sam), await page(t.sam)];
    const edit = async (p: Page, text: string) => { await p.click(p.run("skillOpen.my_draft && skillOpen.current") ? "skill-open-draft" : "skill-change"); await p.type("skill-text", text); };
    await write(d, "First", "personal", "1. One.");
    await other.show("first");
    await edit(d, "1. Mine.");
    await edit(other, "1. Theirs.");
    await other.click("skill-draft");
    await d.click("skill-draft");
    expect(d.$("skill-other").seen).toContain("1. Theirs.");
    await edit(other, "1. Theirs again.");
    await other.click("skill-draft");
    await d.submit();
    expect(d.$("skill-other").seen).toContain("1. Theirs again.");
    expect((await t.rows(`SELECT text, state FROM skill_versions WHERE number = 2`))[0]).toEqual({ text: "1. Theirs again.", state: "draft" });
    await d.submit();
    expect((await t.rows(`SELECT text, state FROM skill_versions WHERE number = 2`))[0]).toEqual({ text: "1. Mine.", state: "published" });
  });

  it("say why the Worker refused: name taken, changed meanwhile, archived, full", async () => {
    const d = await page(t.sam);
    await write(d, "Taken", "personal");
    await write(d, "Taken", "personal");
    expect(d.$("skill-error").textContent).toContain("This name is taken");

    const other = await page(t.sam);
    await d.show("taken");
    await other.show("taken");
    await other.click("skill-change");
    await other.type("skill-text", "1. Newer.");
    await other.submit();
    await d.click("skill-change");
    await d.type("skill-text", "1. Mine.");
    await d.submit();
    expect(d.$("skill-newer").seen).toContain("Version 2 by Sam Cole was published after this text was started.");
    expect(d.$("skill-text").value).toBe("1. Mine.");
    await d.click("skill-newer-compare");
    expect(d.seen()).toMatch(/From version 2, which is in use, to your text: .*Removed: 1\. Newer\. .*Added: 1\. Mine\./);

    await other.click("skill-archive");
    await other.confirmed();
    await d.submit();
    expect(d.$("skill-error").textContent).toContain("This skill is archived");

    await t.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
      INSERT INTO skills (id, workspace_id, name, created_at, updated_at) SELECT 'f' || i, ?, 'f' || i, 1, 1 FROM n`, t.sam.personal);
    await t.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) SELECT id, 1, 'd', 't', 'h', 'published', ?, 1 FROM skills WHERE id GLOB 'f[0-9]*' AND length(id) < 5`, t.sam.id);
    await write(d, "One more", "personal");
    expect(d.$("skill-error").textContent).toContain("This locker is full");
  });

  it("go on from a newer version once it was seen, with what was typed, and never before", async () => {
    const [sam, gina] = [await page(t.sam), await page(t.gina)];
    const approve = async () => { await gina.review(); await gina.click(`skill-approve-${sam.id()}`); };
    const samChanges = async (text: string) => { await sam.show("write-an-offer"); await sam.click("skill-change"); await sam.type("skill-text", text); await sam.submit(); await approve(); };
    await write(sam, "Write an offer", company());
    await approve();

    const d = await page(t.eli);
    await d.show("write-an-offer");
    await d.click("skill-change");
    await d.type("skill-text", "1. Eli's draft.");
    await d.click("skill-draft");
    await samChanges("1. Sam's second.");

    // A draft from an older version, opened now: it says so at once, and saving goes on from the newer one.
    await d.show("write-an-offer");
    await d.click("skill-change");
    expect(d.$("skill-newer").seen).toContain("Version 3 by Sam Cole was published after this text was started.");
    await d.click("skill-draft");
    expect(d.said()).toContain("Draft saved");
    await d.click("skill-change");
    expect(() => d.$("skill-newer")).toThrow();

    // Another one comes while the form is open: nothing is saved over it unseen.
    await samChanges("1. Sam's third.");
    await d.type("skill-text", "1. Eli's better draft.");
    await d.submit();
    expect(d.$("skill-newer").seen).toContain("Version 4 by Sam Cole");
    expect((await t.rows(`SELECT text, base_version FROM skill_versions WHERE number = 2`))[0]).toEqual({ text: "1. Eli's draft.", base_version: 3 });
    expect(d.$("skill-text").value).toBe("1. Eli's better draft.");
    await d.submit();
    expect((await t.rows(`SELECT text, state, base_version FROM skill_versions WHERE number = 2`))[0]).toEqual({ text: "1. Eli's better draft.", state: "waiting", base_version: 4 });
  });

  it("tell somebody who may not approve only that a change waits", async () => {
    const nora = await t.person("Nora Vale");
    const sam = await page(t.sam);
    await write(sam, "Write an offer", company());
    const gina = await page(t.gina);
    await gina.review();
    await gina.click(`skill-approve-${sam.id()}`);
    await sam.show("write-an-offer");
    await sam.click("skill-change");
    await sam.type("skill-text", "1. Not for everybody yet.");
    await sam.submit();

    const d = await page(nora);
    await d.show("write-an-offer");
    expect(d.seen()).toContain("A change is waiting for approval. Version 1 stays in use until then.");
    expect(d.seen()).not.toContain("Not for everybody yet");
    expect(await d.review()).not.toContain("Not for everybody yet");
    expect(d.sent.every((r) => !r.path.startsWith("/skills") || r.headers.get("X-SB-User") === nora.id)).toBe(true);
  });
});
