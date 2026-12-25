import { expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle } from "./_dashboard-harness";

it("Home hides its questions while nothing is saved, not when a filter empties the list", async () => {
  const d = await bootDashboard({
    stored: { sb_auth_token: "t", sb_worker_url: ORIGIN },
    answer: (req) => (req.path.startsWith("/list") ? { body: [] } : undefined),
  });
  await settle();
  d.run(`showFirstRunIfEmpty = (empty) => { globalThis.seen = empty }`);
  await d.run(`loadRecent()`);
  expect(d.run(`globalThis.seen`)).toBe(true);
  await d.run(`selectedTag = 'garden'; loadRecent()`);
  expect(d.run(`globalThis.seen`)).toBe(false);
});
