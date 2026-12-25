/**
 * Every statement of src/approvals/requests.ts, and the triggers that end a request, against a real workerd D1:
 * it rejects placeholders node:sqlite accepts and counts changed rows itself. Opt in with EVAL_WORKERD=1.
 */
import { afterAll, describe, expect, it } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeApprovalTeam } from "../helpers/approval-team";
import { approveRequest, countRequests, listRequests, rejectRequest, submitRequest, withdrawRequest } from "../../src/approvals/requests";
import type { Env } from "../../src/env";

afterAll(cleanTemp);

describe.runIf(process.env.EVAL_WORKERD === "1")("approvals on workerd", () => {
  it("asks, lists, approves a share and an edit, rejects, withdraws, and ends by trigger", async () => {
    const d1 = await openD1("workerd");
    const w = await makeApprovalTeam({ db: d1.db as unknown as Env["DB"] });
    try {
      const [sam, gina] = [await w.as(w.sam), await w.as(w.gina)];
      const ask = async (entryId: string, content?: string) => (await submitRequest(w.env, w.ctx, sam, {
        entryId, teamId: w.team, channel: "rest", ...(content ? { kind: "edit" as const, content } : { kind: "share" as const }),
      })).id;
      const approve = async (id: string) => {
        const seen = (await listRequests(w.env, gina, "to_review")).requests.find(r => r.id === id)!;
        return [await approveRequest(w.env, w.ctx, gina, id, seen.version), await approveRequest(w.env, w.ctx, gina, id, seen.version)];
      };
      const once = [{ status: "approved" }, { status: "already_decided", decision: "approved" }];
      const status = async (id: string) => (await w.row(`SELECT status, content FROM share_requests WHERE id = ?`, id));

      const id = await w.seed(w.sam);
      // Two links the team will see: the claim compares them as one text.
      for (const other of [await w.seed(w.eli, w.team), await w.seed(w.eli, w.team)]) {
        await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?1, ?2, ?3, 'relates_to', 1, 'explicit', '{}', 1, 1, ?4)`, `e-${other}`, id, other, w.sam.personal);
      }
      expect(await approve(await ask(id))).toEqual(once);
      expect(await approve(await ask(id, "New words"))).toEqual(once);
      expect(await w.row(`SELECT workspace_id AS t, content AS c FROM entries WHERE id = ?`, id)).toEqual({ t: w.team, c: "New words" });
      expect(await w.rows(`SELECT event FROM entry_events WHERE entry_id = ? ORDER BY rowid`, id)).toEqual([{ event: "shared" }, { event: "updated" }]);

      const [a, b, c, d, e] = [await w.seed(w.sam), await w.seed(w.sam), await w.seed(w.sam), await w.seed(w.sam), await w.seed(w.sam)];
      expect(await rejectRequest(w.env, w.ctx, gina, await ask(a), "no")).toEqual({ status: "rejected" });
      expect(await withdrawRequest(w.env, w.ctx, sam, await ask(b))).toEqual({ status: "withdrawn" });
      const edited = await ask(c);
      await expect(ask(c)).rejects.toMatchObject({ status: 409 });
      await w.run(`UPDATE entries SET content = 'x' WHERE id = ?`, c);
      expect(await status(edited)).toEqual({ status: "withdrawn", content: "" });
      const deleted = await ask(d);
      await w.run(`DELETE FROM entries WHERE id = ?`, d);
      expect(await status(deleted)).toEqual({ status: "closed", content: "" });
      const left = await ask(e);
      expect(await countRequests(w.env, gina)).toEqual({ to_review: 1, mine: 0 });
      await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.sam.id);
      expect(await status(left)).toEqual({ status: "closed", content: "" });
      expect((await listRequests(w.env, sam, "mine")).requests).toHaveLength(7);
    } finally {
      await w.close();
      await d1.close();
    }
  });
});
