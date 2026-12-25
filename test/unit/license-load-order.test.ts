/** src/license/state.ts puts its SQL together from that of other modules while it loads. Whichever is loaded first, none of it may be missing. */
import { describe, expect, it, vi } from "vitest";

const FIRST: Record<string, () => Promise<unknown>> = {
  "oidc/client": () => import("../../src/oidc/client"), "people/holders": () => import("../../src/people/holders"), "leavers/kept": () => import("../../src/leavers/kept"),
  "hold/condition": () => import("../../src/hold/condition"), "app-rules/apps": () => import("../../src/app-rules/apps"), "organization-settings": () => import("../../src/lib/organization-settings"),
};

describe("the SQL for the features of a company", () => {
  it.each(Object.keys(FIRST))("is whole when %s is loaded first", async (first) => {
    vi.resetModules();
    await FIRST[first]();
    const { COMPANY_ON_SQL, NOT_FOR_FAMILY_SQL } = await import("../../src/license/state");
    expect(COMPANY_ON_SQL + NOT_FOR_FAMILY_SQL).not.toContain("undefined");
  });
});
