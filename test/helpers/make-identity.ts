import type { Identity } from "../../src/lib/identity";

/**
 * One place that builds a full Identity for tests, so a new required field on
 * Identity changes this file and not every literal. Set only what a test cares
 * about; anything it does not name gets the plain member defaults below.
 */
export function makeIdentity(overrides: Partial<Identity> = {}): Identity {
  const companyWorkspaceIds = overrides.companyWorkspaceIds ?? [];
  return {
    userId: "u1",
    role: "member",
    personalWorkspaceId: "ws-personal",
    companyWorkspaceIds,
    teams: companyWorkspaceIds.map((id) => ({ id, role: "member", mode: "open" })),
    defaultShare: "",
    defaultTeamId: "",
    auth: { via: "token" },
    ...overrides,
  };
}
