/**
 * GET /lockers as the Worker answers it, made from the teams and the profile a
 * test already describes, so both lists tell one story. A test that is about
 * lockers says more with `lockersBody`, or answers GET /lockers itself.
 */
type Reply = { status?: number; body?: any; headers?: Record<string, string> };
export type StubTeam = { id: string; name: string; memberCount?: number; root?: boolean; role?: string; mode?: string };

/** What each role may do at once, as the Worker decides it (teamWriteDecision). */
function canAdd({ role, mode }: StubTeam) {
  if (role === "owner" || role === "approver" || !mode || mode === "open") return "yes";
  if (mode === "approval") return "approval";
  return role === "contributor" ? "yes" : "no";
}

export function lockersBody(teams: StubTeam[], o: { off?: ("teams" | "company")[]; words?: "work" | "family"; goesTo?: string; setBy?: string; fellBackFrom?: { id: string; name: string }; canChange?: boolean } = {}) {
  const off = o.off ?? [];
  const lockers = teams.map((team) => {
    const kind = team.root ? "company" : "team";
    return { id: team.id, kind, name: team.name, people: team.memberCount ?? 1, open: !off.includes(kind === "company" ? "company" : "teams"), canAdd: canAdd(team) };
  });
  const canChange = o.canChange ?? true;
  return {
    ok: true,
    words: o.words ?? "work",
    switches: { teams: { on: !off.includes("teams"), canChange }, company: { on: !off.includes("company"), canChange } },
    lockers: [{ id: "personal", kind: "personal", name: "", people: 1, open: true, canAdd: "yes" }, ...lockers],
    newGoesTo: { id: o.goesTo ?? "personal", setBy: o.setBy ?? "none", ...(o.fellBackFrom && { fellBackFrom: o.fellBackFrom }) },
  };
}

/** The test's own answer when it gave one, else one made from its other answers. Unreadable teams make unreadable lockers. */
export async function lockersReply(own: Reply | undefined, ask: (path: string) => Promise<Reply | undefined>): Promise<Reply | undefined> {
  if (own && ((own.status ?? 200) !== 200 || own.body?.lockers)) return own;
  const list = await ask("/team/workspaces");
  if (!list || (list.status ?? 200) !== 200 || !Array.isArray(list.body?.teams)) return list ?? own;
  const me = await ask("/team/me");
  const profile = me?.body?.profile ?? me?.body ?? {};
  const teams: StubTeam[] = list.body.teams;
  const shared = profile.effectiveDefault === "company";
  const goesTo = shared ? profile.defaultTeamId || (teams.length === 1 ? teams[0].id : "") : "";
  return { body: lockersBody(teams, { goesTo: goesTo || "personal", setBy: profile.defaultShare ? "you" : "none", canChange: list.body.admin !== false }) };
}

/** For a harness that runs a few modules by hand: page code that leaves the lists as loadTeams() would. */
export function lockersCode(teams: StubTeam[], o: Parameters<typeof lockersBody>[1] = {}) {
  return `teamWorkspaces = ${JSON.stringify(teams)}; lockers = ${JSON.stringify(lockersBody(teams, o))}; teamsToken = AUTH_TOKEN;`;
}
/** The one team most of those harnesses need for a page that shares at all. */
export const COMPANY: StubTeam = { id: "ws-company", name: "Acme", memberCount: 3, root: true };
