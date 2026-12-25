/** "Owner" and "Former member" are the Worker's words for an author without a name: the page says them in the reader's language, by their mark. */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN } from "./_dashboard-harness";

const boot = (locale: "en" | "it") => bootDashboard({ locale, stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: () => ({ body: { ok: true } }) });

describe("an author without a name", () => {
  it("is said in Italian on a standing instruction in search, and a person's name stays", async () => {
    const { ctx } = await boot("it");
    const fire = { id: "s1", content: "x", created_at: Date.UTC(2026, 5, 3, 12), workspace: "company" };
    expect(ctx.makeStandingCard({ ...fire, actor_name: "Former member", actor_kind: "former" }).innerHTML).toContain("impostata da Ex membro");
    expect(ctx.makeStandingCard({ ...fire, actor_name: "Former member" }).innerHTML).toContain("impostata da Former member");
  });

  it("is said in Italian on the card of a memory", async () => {
    const { ctx } = await boot("it");
    expect(ctx.layerChipHtml({ workspace: "company", actor_name: "Owner", actor_kind: "owner" }, true, "Ops")).toContain("Ops · Proprietario");
    expect(ctx.layerChipHtml({ workspace: "company", actor_name: "Owner" }, true, "Ops")).toContain("Ops · Owner");
  });

  it("is said in Italian in the history and the trash", async () => {
    const { ctx } = await boot("it");
    expect(ctx.historyActorDisplay({ actor_name: "Owner", actor_kind: "owner" })).toBe("Proprietario");
    expect(ctx.trashWhoLine({ deleted_at: 1, channel: "rest", deleted_by_name: "Former member", deleted_by_kind: "former" })).toContain("Ex membro");
  });

  it("is said in Italian in every version of a skill", async () => {
    const { ctx } = await boot("it");
    expect(ctx.nameFormer({ skill: { author: "Bram", approved_by: "Former member", former: ["approved_by"], current: { author: "Former member", former: ["author"] } } }))
      .toMatchObject({ skill: { author: "Bram", approved_by: "Ex membro", current: { author: "Ex membro" } } });
  });
});
