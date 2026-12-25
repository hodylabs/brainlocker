// The first-run setup flow. Six screens, one action each; every technical
// resource is described in plain language only. All real work happens in the
// Rust core - this file renders state and forwards clicks.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ConnectionDetails,
  ToolStatus,
  copyBothButton,
  detailCards,
  emailButton,
  h,
  icon,
  type IconName,
  secretCard,
  teamCard,
  toolRows,
} from "./shared";
import { PROBE_TIMEOUT_MS, fetchRoleProbe, roleFromProbe, type ConnectionRole } from "./connection-role";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getLocale, initI18n, LOCALE_CHANGE_EVENT, t } from "./i18n";
import { mount as mountRidge, ridgeSay, ridgeOnScreenChange, hasSeenLine } from "./ridge";
import {
  allowedBackSteps,
  railFor,
  STEP_LABEL_KEYS,
  type PathId,
  type ScreenName,
  type StepId as RailStepId,
} from "./steps";
import { FACT_SCREENS, STAT_ICONS, STAT_KEYS } from "./valuePanel";
import "./style.css";

interface Account {
  id: string;
  name: string;
}

type StepId = "space" | "memory" | "recall" | "finish";
interface StepEvent {
  step: StepId;
  status: "running" | "done" | "error";
}

const app = document.querySelector<HTMLDivElement>("#app")!;
let accounts: Account[] = [];
let chosenAccount: Account | null = null;
let details: ConnectionDetails | null = null;

/**
 * The wizard's personal/team fork. Personal is today's flow verbatim; team
 * provisions identically and only decides what is recorded with the setup and
 * what the closing screens say. The "Already have a Brain Locker?" path never
 * sets it - a connected brain's mode is unknown.
 */
let teamMode = false;

/**
 * Who is holding the token this window connected with (#4.7).
 *
 * "owner" until a team brain says otherwise, which is what the provisioning
 * path always is - the person who just created the brain owns it. Only
 * `existingTeamScreen` moves it, and only on a brain that reports members, so a
 * solo install never leaves this value and never pays for a second request.
 *
 * Derived per connect and deliberately not written to the keychain beside
 * `team-mode`: a member promoted to admin in the dashboard next month must not
 * be looking at a card this app wrote on the day they installed it.
 */
let connectionRole: ConnectionRole = "owner";

/** Which setup screen is visible - used to re-render on locale change. */
let currentScreen: (() => void) | null = null;

/** welcomeScreen's row 1 → row 1b sequencing (plan §4.4), cleared on every
 *  re-entry so a locale change mid-sequence cannot double the timers. */
let welcomeIntroTimer: number | undefined;
let welcomeGuardTimer: number | undefined;

// ── The step rail ───────────────────────────────────────────────────────────
//
// The shell's left column: what setup is going to ask for, where the user is,
// and the way back into the few steps that are genuinely re-enterable. The
// step model itself lives in `steps.ts` as pure data; everything below is the
// rendering and the wiring to the *existing* screen functions - the rail never
// invents a second way to navigate, so focus handling, Ridge's anchoring and
// every state reset stay exactly whatever the Back buttons already do.

/** Which screen is on, and which of the three walks it is part of. Set by each
 *  screen function beside `currentScreen`, for the same reason: a locale change
 *  re-renders through the same function and must draw the same rail. */
let railScreen: ScreenName = "welcome";
let railPath: PathId = "new";
/** An await is in flight on the current screen. Cleared by `setRail`, so it
 *  cannot outlive the screen that set it. */
let railBusy = false;
/**
 * The last discovery result. `unlockBrainScreen`'s own Back button returns to
 * the picker through a closure; the rail is outside every closure, so the list
 * it would re-open has to be reachable from here. Held rather than re-scanned:
 * re-running discovery would cost a second Cloudflare round trip to land on a
 * screen the user was already looking at.
 */
let lastFound: DiscoveredBrain[] = [];

function setRail(screen: ScreenName, path: PathId = railPath) {
  railScreen = screen;
  railPath = path;
  railBusy = false;
}

/// Each allowed jump is the screen function the matching Back button calls,
/// and nothing else. `steps.ts` decides whether a jump is offered at all; this
/// only says where it lands, and a step with no safe landing is not in
/// `steps.ts`'s jumpable set in the first place.
function jumpToStep(step: RailStepId) {
  if (step === "start") return welcomeScreen();
  if (step === "signIn") return connectExistingScreen();
  if (step === "find") return brainPickerScreen(lastFound);
}

function stepRail(): HTMLElement | null {
  const model = railFor(railScreen, railPath);
  if (!model) return null;
  const jumps = new Set(
    allowedBackSteps(railScreen, railPath, {
      busy: railBusy,
      hasFound: lastFound.length > 0,
    }),
  );

  const list = h("ol", { class: "steprail-list", role: "list" });
  for (const step of model.steps) {
    const label = t(STEP_LABEL_KEYS[step.id]);
    // The running step draws the shared CSS spinner, a finished one the shared
    // check; everything else is its position, which is the whole point of a
    // rail - it says how much is left.
    const mark = h("span", { class: "steprail-mark" }, [
      step.state === "done"
        ? icon("check", "icon icon--sm")
        : step.state === "current" && model.running
          ? h("span", { class: "spinner" })
          : String(step.index),
    ]);
    const text = h("span", { class: "steprail-label" }, [label]);

    let inner: HTMLElement;
    if (jumps.has(step.id)) {
      const btn = h("button", { class: "steprail-jump", type: "button" }, [mark, text]);
      // "Back to Password", not "Password": out of context a screen reader
      // reads the list item alone, and the label on its own says nothing about
      // what activating it does.
      btn.setAttribute("aria-label", t("steps.backTo", { step: label }));
      btn.addEventListener("click", () => jumpToStep(step.id));
      inner = btn;
    } else {
      inner = h("span", { class: "steprail-static" }, [mark, text]);
      // Tooltip-grade only: the reduced affordance (no button, no pointer, no
      // hover) is what actually communicates this, and the heading and buttons
      // on the screen already say where the user is.
      //
      // Not while a request is out: every step is unclickable then, and this
      // string says the step is permanently behind the user, which for a step
      // that will be a door again the moment the connect returns is a claim
      // the app cannot make.
      if (step.state === "done" && !railBusy) inner.setAttribute("title", t("steps.locked"));
    }

    const li = h("li", { class: `steprail-item is-${step.state}` }, [inner]);
    if (step.state === "current") li.setAttribute("aria-current", "step");
    list.append(li);
  }

  // The narrow-window form. Both are in the DOM and CSS shows exactly one;
  // `display: none` takes the other out of the accessibility tree too, so no
  // reader ever hears the position twice.
  const compact = h("p", { class: "steprail-compact" }, [
    h("span", { class: "steprail-compact-count" }, [
      t("steps.compact", { n: String(model.index), total: String(model.total) }),
    ]),
    h("span", { class: "steprail-compact-label" }, [t(STEP_LABEL_KEYS[model.current])]),
  ]);

  const nav = h("nav", { class: "steprail", "aria-label": t("steps.navLabel") }, [compact, list]);
  if (model.paused) nav.classList.add("is-paused");
  return nav;
}

/// Redraws the rail without redrawing the screen - for the two changes that
/// happen inside a screen rather than between screens: an await going out
/// (which suspends every jump) and provisioning failing (which has to stop the
/// spinner on the Build step).
function refreshStepRail() {
  const screen = app.querySelector<HTMLElement>(".screen");
  if (!screen) return;
  const existing = screen.querySelector(".steprail");
  const next = stepRail();
  document.body.classList.toggle("has-steprail", next !== null);
  if (existing && next) existing.replaceWith(next);
  else if (existing) existing.remove();
  else if (next) screen.prepend(next);
}

/// The three facts (`valuePanel.ts`), as the foot of the composition: they
/// answer "what does this cost me" for the whole screen, and under the task is
/// where that question is actually being asked.
function valueStats(): HTMLElement {
  const stats = h("p", { class: "value-stats" });
  for (const key of STAT_KEYS) {
    stats.append(
      h("span", { class: "value-stat" }, [icon(STAT_ICONS[key], "icon icon--sm"), t(key)]),
    );
  }
  return stats;
}

function show(...nodes: (Node | string)[]) {
  // A screen change never has a line of its own queued yet - the incoming
  // screen's own `ridgeSay` call (if any) runs synchronously right after this
  // returns - so any bubble left over from the previous screen is cleared
  // immediately rather than lingering on an anchor that's about to be gone
  // (the two provisioning guards render no line of their own at all).
  ridgeOnScreenChange();
  const rail = stepRail();
  // The shell, not the screen: the rail is a class on `body` because the dark
  // canvas it stands on is drawn by `body::before`, and its width has to
  // change with it.
  document.body.classList.toggle("has-steprail", rail !== null);
  // The strip is as wide as the rail's layout, so it is drawn only where that
  // layout is.
  const facts = rail !== null && FACT_SCREENS.includes(railScreen);
  const screen = h("div", { class: "screen", tabindex: "-1" }, [
    ...(rail ? [rail] : []),
    ...nodes,
    ...(facts ? [valueStats()] : []),
  ]);
  app.replaceChildren(screen);
  // The rail comes before the heading in reading order, which is right for a
  // nav and wrong as a starting point: nobody wants to hear six step labels
  // before the question they were asked. Focus lands on the heading instead,
  // so the rail is behind the reader rather than in front of them, and is
  // still one shift-tab away. Screens with no heading keep the old behaviour.
  const heading = screen.querySelector("h1");
  if (heading) {
    heading.setAttribute("tabindex", "-1");
    heading.focus({ preventScroll: true });
  } else {
    screen.focus({ preventScroll: true });
  }
}

function brand(): HTMLElement {
  return h("div", { class: "brand" }, [h("img", { src: "/brain.png", alt: "" })]);
}

function welcomeScreen() {
  currentScreen = welcomeScreen;
  // Re-entering the front door restarts the walk: the path the rail draws is
  // whichever door is taken next, not the one taken last time.
  setRail("welcome", "new");
  window.clearTimeout(welcomeIntroTimer);
  window.clearTimeout(welcomeGuardTimer);
  const start = h("button", { class: "btn-primary" }, [t("welcome.getStarted")]);
  start.addEventListener("click", audienceScreen);
  const existing = h("button", { class: "btn-ghost btn-stack" }, [
    t("welcome.alreadyHave"),
  ]);
  existing.addEventListener("click", () => connectExistingScreen());
  show(
    brand(),
    h("h1", {}, [t("welcome.title")]),
    h("p", { class: "lede" }, [t("welcome.lede")]),
    start,
    existing,
    h("p", { class: "footnote" }, [t("welcome.footnote")]),
  );

  // Row 1b is the safety line (plan §4.4) - it outranks the greeting and ships
  // every visit. Row 1 only plays the first time this device has ever seen it;
  // on every later visit 1b fires immediately, with no wait for a line that
  // has already been said.
  const showGuard = () =>
    ridgeSay({
      key: "mascot.welcome.guard",
      text: t("mascot.welcome.guard"),
      state: "talking",
      anchor: () => start,
      persist: "always",
    });
  if (hasSeenLine("mascot.welcome.intro")) {
    showGuard();
  } else {
    welcomeIntroTimer = window.setTimeout(() => {
      ridgeSay({
        key: "mascot.welcome.intro",
        text: t("mascot.welcome.intro"),
        state: "talking",
        anchor: () => start,
        persist: "once",
        dismissMs: 5200,
        hero: true,
      });
      welcomeGuardTimer = window.setTimeout(showGuard, 5400);
    }, 500);
  }
}

/** A Worker in the user's account that answered like a Brain Locker. */
interface DiscoveredBrain {
  name: string;
  url: string;
}

/// Who the fresh brain is for. Both answers run the same provisioning; the
/// choice is recorded with the setup and shapes the closing copy. "Just me" is
/// the primary because it is the path almost everyone takes, mirroring how the
/// welcome screen ranks its own two doors.
function audienceScreen() {
  currentScreen = audienceScreen;
  setRail("audience", "new");
  // Two co-equal choice cards, not a primary button over a secondary link:
  // "just me" is not the default the other is a fallback from (user-requested
  // promotion). Row 2's own Ridge line is deliberately skipped here - the
  // `audience.lede` copy rewrite already covers the same gap (plan §4.4 note).
  const justMe = h("button", { class: "choice-card" }, [
    h("div", { class: "choice-card-title" }, [t("audience.justMe")]),
  ]);
  justMe.addEventListener("click", () => {
    teamMode = false;
    connectScreen();
  });
  const aTeam = h("button", { class: "choice-card" }, [
    h("div", { class: "choice-card-title" }, [t("audience.aTeam")]),
  ]);
  aTeam.addEventListener("click", () => {
    teamMode = true;
    connectScreen();
  });
  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  back.addEventListener("click", welcomeScreen);
  show(
    brand(),
    h("h1", {}, [t("audience.title")]),
    h("p", { class: "lede" }, [t("audience.lede")]),
    h("div", { class: "choice-cards" }, [justMe, aTeam]),
    back,
    h("p", { class: "footnote" }, [t("audience.footnote")]),
  );
}

/**
 * Asks the brain who this token belongs to. Only ever called on a brain that
 * has already reported members, so `team` is true by construction.
 *
 * Every way of not getting an answer - a Worker too old to serve /team/me, a
 * 401/403/404, a body that will not parse, a request that never lands - reduces
 * to `null`, and `roleFromProbe` turns `null` into "member". That is the point:
 * the failure this whole change exists to fix is the app telling a member they
 * are the owner-admin, so an unanswerable probe must claim less, not more.
 */
async function deriveConnectionRole(
  brainUrl: string,
  brainPassword: string,
): Promise<ConnectionRole> {
  // The brain is the only authority here. A Cloudflare sign-in used to count as
  // evidence of ownership and must never again: `signedInToCloudflare()` is
  // `accounts.length > 0`, which any successful `connect_cloudflare` in this
  // window sets and nothing clears - including the one the primary connect
  // button performs for a member whose brain lives in somebody else's account.
  // `fetchRoleProbe` bounds itself, so a brain that never answers reaches the
  // same "member" a refused one does instead of holding this screen open.
  return roleFromProbe({ team: true, ...(await fetchRoleProbe(fetch, brainUrl, brainPassword)) });
}

/**
 * `/health`, with the same bound as the probe above.
 *
 * A rejected fetch already fell through to the audience question; one that never
 * settles did not, and this screen awaits it. Two unbounded requests on the
 * first-connect path was one more than the change that added the second should
 * have shipped.
 */
async function brainReportsMembers(brainUrl: string, brainPassword: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${brainUrl}/health`, {
      headers: { Authorization: `Bearer ${brainPassword}` },
      signal: controller.signal,
    });
    return await res.json().then((d) => !!d.team).catch(() => false);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/// Same question as audienceScreen, asked AFTER an existing brain connects.
/// ONE-TIME by two independent locks, either of which settles it:
///   1. this machine already recorded a choice (keychain via details.teamMode);
///   2. the brain itself already has members (/health team:true - server truth;
///      going back to solo would mean destroying other people's memories, so
///      there is deliberately no downgrade path and no second question).
/// The question only ever runs on a solo brain whose mode was never recorded.
async function existingTeamScreen(brainUrl: string, brainPassword: string, back: () => void) {
  currentScreen = () => existingTeamScreen(brainUrl, brainPassword, back);
  setRail("existingTeam");
  // A Brain Locker that signs nobody in with a token cannot say from here who
  // is asking or whether it has a team, and its dashboard shows both.
  const { tokensOff } = await invoke<ConnectionDetails>("get_connection_details");
  if (tokensOff) {
    teamMode = false;
    return void toolsScreen();
  }
  if (details?.teamMode) {
    // A team brain this machine has already recorded. The mode is settled, but
    // the role is not - it is re-derived here rather than skipped, because the
    // token in hand may be a member's and this branch is exactly the one a
    // returning member takes.
    //
    // `teamMode` is set as well as the role, and that is not tidiness: it is
    // the only thing `detailsScreen` consults before rendering the team card
    // (`teamMode ? [teamCard(connectionRole)] : []`) and before choosing
    // between the team lede and the solo one. Without it this branch derived a
    // role nothing read, and a returning member - the person this branch
    // exists for - finished setup on the solo "all set" copy with no card at
    // all. The keychain already says this is a team brain; this is that fact
    // reaching the screen.
    teamMode = true;
    connectionRole = await deriveConnectionRole(brainUrl, brainPassword);
    return void toolsScreen();
  }
  if (await brainReportsMembers(brainUrl, brainPassword)) {
    teamMode = true;
    connectionRole = await deriveConnectionRole(brainUrl, brainPassword);
    await invoke("set_team_mode", { teamMode: true }).catch(() => {});
    return void toolsScreen();
  }
  // Below here the brain reported no members, so `roleFromProbe` would answer
  // "owner" whatever /team/me said. `connectionRole` is already "owner" and no
  // second request is made - a solo install pays nothing for any of this.

  const justMe = h("button", { class: "choice-card" }, [
    h("div", { class: "choice-card-title" }, [t("audience.justMe")]),
  ]);
  justMe.addEventListener("click", async () => {
    teamMode = false;
    await invoke("set_team_mode", { teamMode: false }).catch(() => {});
    void toolsScreen();
  });
  const aTeam = h("button", { class: "choice-card" }, [
    h("div", { class: "choice-card-title" }, [t("audience.aTeam")]),
  ]);
  aTeam.addEventListener("click", async () => {
    teamMode = true;
    await invoke("set_team_mode", { teamMode: true }).catch(() => {});
    void toolsScreen();
  });
  // Only forward buttons before this (#F4): quitting was the only way out.
  const backBtn = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  backBtn.addEventListener("click", back);
  const choiceCards = h("div", { class: "choice-cards" }, [justMe, aTeam]);
  show(
    brand(),
    h("h1", {}, [t("audience.existingTitle")]),
    h("p", { class: "lede" }, [t("audience.existingLede")]),
    choiceCards,
    backBtn,
    h("p", { class: "footnote" }, [t("audience.existingFootnote")]),
  );
  // Row F (plan §4.4): only this fallthrough branch reaches here - both
  // earlier branches in this function return before rendering anything.
  ridgeSay({
    key: "mascot.existingTeam.repeatQuestion",
    text: t("mascot.existingTeam.repeatQuestion"),
    state: "talking",
    anchor: () => choiceCards,
    persist: "once",
  });
}

function notice(message: string, tone: "error" | "info" = "error"): HTMLElement {
  return h("div", { class: `notice ${tone}` }, [
    icon(tone === "error" ? "alert" : "lightbulb"),
    h("span", {}, [message]),
  ]);
}

/**
 * The "write this down before you go any further" notice. Seven screens show
 * one, and they used to spell out the same three-node structure seven times -
 * which is how six of them ended up with a key emoji and the seventh with a
 * padlock.
 */
function keyNotice(message: string): HTMLElement {
  return h("div", { class: "notice" }, [icon("key"), h("span", {}, [message])]);
}

/**
 * The composition the three "we stopped, here is why" screens share - the two
 * provisioning guards and the member-token dead end.
 *
 * They are not errors and they are not questions: nothing was created, nothing
 * was touched, and there is exactly one sensible next move. So they get a panel
 * with a mark, one sentence at full-strength ink, and the way on underneath -
 * rather than the default lede-floating-above-two-buttons that a screen asking
 * a routine question uses. Being visibly a different kind of screen is the
 * point; that is what stops it reading as a failure.
 *
 * The mark is decoration and is hidden from assistive tech: the heading and the
 * message already say everything it gestures at.
 */
function guardPanel(mark: IconName, body: Node | string): HTMLElement {
  return h("div", { class: "guard" }, [
    h("div", { class: "guard-mark" }, [icon(mark, "icon icon--lg")]),
    body,
  ]);
}

/// Two ways in. Signing in to Cloudflare is offered first because it removes
/// the only genuinely hard step - finding the address - but manual entry is not
/// a fallback for failures alone: a custom domain, a brain in someone else's
/// account, or an unwillingness to grant scopes all need it, so it stays a
/// first-class choice.
function connectExistingScreen(errorMsg?: string) {
  currentScreen = () => connectExistingScreen(errorMsg);
  setRail("connectExisting", "existing");

  const signIn = h("button", { class: "btn-primary" }, [t("connectExisting.signInButton")]);
  signIn.addEventListener("click", () => void discoverScreen());

  const manual = h("button", { class: "btn-ghost btn-stack" }, [
    t("connectExisting.manualButton"),
  ]);
  // The manual door is the member/token walk: no Cloudflare sign-in, no scan.
  // Taking it here is the earliest moment the app can know that, which is why
  // the rail derives the path from the door rather than from the role the
  // brain reports two screens later.
  manual.addEventListener("click", () => {
    railPath = "token";
    manualEntryScreen();
  });

  const back = h("button", { class: "btn-ghost btn-stack" }, [t("common.back")]);
  back.addEventListener("click", welcomeScreen);

  show(
    brand(),
    h("h1", {}, [t("connectExisting.title")]),
    h("p", { class: "lede" }, [t("connectExisting.chooseLede")]),
    errorMsg ? notice(errorMsg) : "",
    signIn,
    h("p", { class: "footnote" }, [t("connectExisting.signInHint")]),
    manual,
    back,
    // Signing in to Cloudflare hands over real access, and the consent screen
    // that follows says so in Cloudflare's words. Say it in ours first.
    h("p", { class: "footnote" }, [t("connectExisting.signInFootnote")]),
  );
  // Row A (plan §4.4): no spotlight on purpose - either door is legitimate,
  // and lighting one up would bias the fork.
  ridgeSay({
    key: "mascot.connect.fork",
    text: t("mascot.connect.fork"),
    state: "talking",
    persist: "always",
  });
}

function searchingScreen() {
  show(
    brand(),
    h("h1", {}, [t("connectExisting.searchingTitle")]),
    h("p", { class: "lede" }, [t("connectExisting.searchingLede")]),
    h("div", { class: "searching-status", role: "status", "aria-live": "polite" }, [
      h("span", { class: "check-icon" }, [h("span", { class: "spinner" })]),
      t("connectExisting.searchingStep"),
    ]),
  );
  // Row B (plan §4.4). Shared by the connect-existing scan and the "Lost
  // access?" rediscovery - the searching UX is identical either way.
  ridgeSay({
    key: "mascot.discover.searching",
    text: t("mascot.discover.searching"),
    state: "idle",
    persist: "always",
    dismissMs: 8000,
  });
}

async function discoverScreen() {
  currentScreen = searchingScreen;
  setRail("searching", "existing");
  searchingScreen();
  try {
    accounts = await invoke<Account[]>("connect_cloudflare");
    if (accounts.length === 1) {
      chosenAccount = accounts[0];
      await runDiscovery();
    } else {
      // More than one account, so the user picks before we scan - scanning all
      // of them would be slower and would list brains they didn't ask about.
      accountPickerScreen(
        () => void runDiscovery(),
        t("connectExisting.accountPickerTitle"),
        t("connectExisting.accountPickerLede"),
        () => connectExistingScreen(),
      );
    }
  } catch (e) {
    connectExistingScreen(String(e));
  }
}

async function runDiscovery() {
  currentScreen = searchingScreen;
  setRail("searching", "existing");
  searchingScreen();
  try {
    const found = await invoke<DiscoveredBrain[]>("discover_brains", {
      accountId: chosenAccount?.id ?? "",
    });
    // Nothing found is not a failure - the brain may be on a custom domain or
    // in another account - so it lands on manual entry with an explanation
    // rather than a dead end.
    if (found.length === 0) {
      manualEntryScreen(t("connectExisting.noneFound"), undefined, "info");
      return;
    }
    brainPickerScreen(found);
  } catch (e) {
    manualEntryScreen(String(e), undefined, "error", true);
  }
}

function brainPickerScreen(found: DiscoveredBrain[]) {
  currentScreen = () => brainPickerScreen(found);
  setRail("brainPicker", "existing");
  lastFound = found;
  const list = h("ul", { class: "account-list", role: "list" });
  for (const brain of found) {
    // The address leads, not the name: this app deploys every brain under the
    // same script name, so the address is the only part that distinguishes one.
    const btn = h("button", {}, [brain.url.replace(/^https:\/\//, "")]);
    btn.addEventListener("click", () => unlockBrainScreen(brain, undefined, found));
    list.append(h("li", {}, [btn]));
  }
  const manual = h("button", { class: "btn-ghost btn-stack" }, [
    t("connectExisting.manualButton"),
  ]);
  manual.addEventListener("click", () => manualEntryScreen());

  const one = found.length === 1;
  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  back.addEventListener("click", () => connectExistingScreen());

  show(
    brand(),
    h("h1", {}, [t(one ? "connectExisting.pickTitleOne" : "connectExisting.pickTitleMany")]),
    h("p", { class: "lede" }, [
      t(one ? "connectExisting.pickLedeOne" : "connectExisting.pickLedeMany"),
    ]),
    list,
    manual,
    back,
  );
  // Rows C / C′ (plan §4.4).
  ridgeSay({
    key: one ? "mascot.brainPicker.one" : "mascot.brainPicker.many",
    text: t(one ? "mascot.brainPicker.one" : "mascot.brainPicker.many"),
    state: "talking",
    anchor: () => list,
    persist: "once",
  });
}

/**
 * Whether a `connect_existing` rejection is specifically the wrong-credential
 * error - a submitted password/token that Cloudflare rejected - rather than a
 * blank field, a bad address, an unreachable host, or anything else.
 *
 * `connect_existing` now rejects a bad credential with a structured
 * `{ errorKey, message }` shape (`commands.rs`'s `ConnectExistingError`:
 * `ErrorEmptyPassword` for a blank field, `ErrorWrongPassword` for a probe
 * that came back `WorkerProbe::WrongPassword`), same idea as
 * `start_provisioning`'s tagged errors below. Only `message` - the
 * already-localised prose, unwrapped by `connectExistingErrorMessage` below -
 * travels through this file's `errorMsg: string` render-chain parameter, so
 * this still matches against that text rather than the tag; per the locale
 * this window is already synced to (`i18n.ts`'s
 * `getLocale()`/`syncLocaleToRust`).
 *
 * Deliberately excludes `ErrorEmptyPassword`'s text: that fires before
 * anything is even sent to Cloudflare, so the member-recovery ghost action
 * would otherwise appear on a field the user simply hasn't filled in yet.
 */
const WRONG_CREDENTIAL_ERROR_TEXT: Record<"en" | "it", string> = {
  en: "That password or team sign-in token does not work for this Brain Locker. Check the invitation or password and try again.",
  it: "Questa password o questo token di accesso del team non funziona per questo Brain Locker. Controlla l'invito o la password e riprova.",
};

function isCredentialError(errorMsg: string | undefined): boolean {
  return !!errorMsg && errorMsg === WRONG_CREDENTIAL_ERROR_TEXT[getLocale()];
}

/**
 * The display text for a `connect_existing` rejection, whichever of its two
 * wire shapes it came back as. Precondition/network failures still reject
 * with a plain, already-localised string; a submitted-but-wrong credential
 * now rejects with `{ errorKey, message }` instead (`commands.rs`'s
 * `ConnectExistingError`), so its `message` has to be unwrapped explicitly -
 * `String(e)` on that object stringifies to `"[object Object]"` and would
 * both blank the error notice and starve `isCredentialError` of the text it
 * matches against.
 */
function connectExistingErrorMessage(e: unknown): string {
  if (typeof e === "object" && e !== null && typeof (e as { message?: unknown }).message === "string") {
    return (e as { message: string }).message;
  }
  return String(e);
}

/// Reached only from the new ghost action on a wrong-credential failure. States
/// plainly that a rotated/suspended/removed token cannot be repaired on this
/// computer - never routes a token holder into `lostAccessIntroScreen`, which
/// is an owner-only Cloudflare recovery a member structurally cannot complete.
function memberTokenHelpScreen(back: () => void) {
  currentScreen = () => memberTokenHelpScreen(back);
  setRail("memberTokenHelp");
  // Promoted from ghost to primary: it is the only control on the screen, and
  // the one way back out of a dead end should not be styled as the quiet
  // alternative to something else. Same handler, same label, same back-chain.
  const ok = h("button", { class: "btn-primary" }, [t("common.back")]);
  ok.addEventListener("click", back);
  show(
    brand(),
    h("h1", {}, [t("connectExisting.memberTokenHelpTitle")]),
    guardPanel("key", h("p", { class: "lede" }, [t("connectExisting.memberTokenHelpLede")])),
    ok,
  );
}

/// The address is known by this point, so only the password is asked for.
/// Discovery cannot retrieve it: Cloudflare secrets are write-only, so an
/// existing AUTH_TOKEN can never be read back - only overwritten, which would
/// break every other client the user has connected.
function unlockBrainScreen(
  brain: DiscoveredBrain,
  errorMsg?: string,
  found: DiscoveredBrain[] = [brain],
) {
  currentScreen = () => unlockBrainScreen(brain, errorMsg, found);
  setRail("unlockBrain", "existing");
  lastFound = found;
  const passwordLabel = t("connectExisting.passwordPlaceholder");
  const password = h("input", {
    type: "password",
    placeholder: passwordLabel,
    "aria-label": passwordLabel,
  });
  const connect = h("button", { class: "btn-primary" }, [t("connectExisting.connect")]);
  const back = h("button", { class: "btn-ghost btn-stack" }, [t("common.back")]);
  // Back to the pick-list, not to the chooser: returning to the chooser would
  // discard the scan and cost another Cloudflare sign-in to get here again.
  back.addEventListener("click", () => brainPickerScreen(found));

  // Last element, below Back, and a ghost: it is the rarer path, and above the
  // password field it would invite people to take it before trying the password
  // they have. The brain is chosen and Cloudflare is signed in from discovery,
  // so this goes straight to making the code.
  const lost = h("button", { class: "btn-ghost btn-stack" }, [
    t("connectExisting.lostPassword"),
  ]);
  lost.addEventListener("click", () => {
    lostExit = () => unlockBrainScreen(brain, undefined, found);
    lostAccessIntroScreen(brain.url);
  });

  // A member whose token was rotated, suspended, or mistyped gets the same
  // wrong-credential message an owner with a bad password gets (#P0-2). Their
  // only correct recovery is structurally different - it does not run through
  // Cloudflare at all - so it is offered as its own action rather than folded
  // into "Lost access?" above.
  const memberHelp = isCredentialError(errorMsg)
    ? (() => {
        const btn = h("button", { class: "btn-ghost btn-stack" }, [
          t("connectExisting.memberTokenHelp"),
        ]);
        btn.addEventListener("click", () =>
          memberTokenHelpScreen(() => unlockBrainScreen(brain, undefined, found)),
        );
        return btn;
      })()
    : "";

  connect.addEventListener("click", async () => {
    connect.disabled = true;
    connect.textContent = t("common.checking");
    railBusy = true;
    refreshStepRail();
    try {
      details = await invoke<ConnectionDetails>("connect_existing", {
        address: brain.url,
        password: password.value,
      });
      await existingTeamScreen(brain.url, password.value, () =>
        unlockBrainScreen(brain, undefined, found),
      );
    } catch (e) {
      unlockBrainScreen(brain, connectExistingErrorMessage(e), found);
    }
  });

  show(
    brand(),
    h("h1", {}, [t("connectExisting.unlockTitle")]),
    h("p", { class: "lede" }, [t("connectExisting.unlockLede")]),
    errorMsg ? notice(errorMsg) : "",
    h("div", { class: "field-stack" }, [password]),
    connect,
    back,
    lost,
    memberHelp,
  );
  // Row D, or the member-aware wrong-credential error (plan §4.4/§4.5) - never
  // both: a member steered toward their admin should not also be told where
  // the token goes, which they have already found.
  if (isCredentialError(errorMsg)) {
    ridgeSay({
      key: "mascot.error.wrongCredentialMemberAware",
      text: t("mascot.error.wrongCredentialMemberAware"),
      state: "alarmed",
      anchor: () => password,
      persist: "always",
    });
  } else {
    ridgeSay({
      key: "mascot.unlock.hint",
      text: t("mascot.unlock.hint"),
      state: "talking",
      anchor: () => password,
      persist: "once",
    });
  }
  password.focus();
}

/// Unchanged from before discovery existed, deliberately: this path must keep
/// working for anyone whose brain cannot be found automatically.
function manualEntryScreen(
  errorMsg?: string,
  prefillAddress?: string,
  tone: "error" | "info" = "error",
  /** Set only by runDiscovery's catch: the scan itself failed, rather than
   *  simply finding nothing (plan §4.5's discoverFailed vs. plan §4.4's row E). */
  discoveryFailed = false,
) {
  currentScreen = () => manualEntryScreen(errorMsg, prefillAddress, tone, discoveryFailed);
  // Path deliberately inherited, not set: this same screen is the token door
  // (reached from the connect fork or the existing-brain guard) and the
  // fallback for a scan that came up empty, which is still the discover walk.
  setRail("manualEntry");
  const addressLabel = t("connectExisting.addressPlaceholder");
  const address = h("input", {
    type: "text",
    placeholder: addressLabel,
    "aria-label": addressLabel,
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: "false",
  });
  if (prefillAddress) address.value = prefillAddress;
  // Row E″ (plan §4.4/§4.5): a soft, pre-submit hint only - `connect_existing`
  // already rejects http:// server-side, so this is advisory, not the safety
  // net.
  address.addEventListener("blur", () => {
    if (/^http:\/\//i.test(address.value.trim())) {
      // Insecure, not merely a wrong guess (#hardening's mapping: a security
      // concern gets the alarmed face, not the milder concerned one).
      ridgeSay({
        key: "mascot.manualEntry.insecureHttp",
        text: t("mascot.manualEntry.insecureHttp"),
        state: "alarmed",
        anchor: () => address,
        kind: "reaction",
      });
    }
  });
  const passwordLabel = t("connectExisting.passwordPlaceholder");
  const password = h("input", {
    type: "password",
    placeholder: passwordLabel,
    "aria-label": passwordLabel,
  });
  const connect = h("button", { class: "btn-primary" }, [t("connectExisting.connect")]);
  const back = h("button", { class: "btn-ghost btn-stack" }, [t("common.back")]);
  back.addEventListener("click", () => connectExistingScreen());

  // No Cloudflare session here, so this door routes through sign-in and
  // discovery first. Anything already typed is carried over as the fallback
  // address, for the brain a scan can't see - a custom domain, another account.
  const lost = h("button", { class: "btn-ghost btn-stack" }, [
    t("connectExisting.lostPassword"),
  ]);
  lost.addEventListener("click", () => {
    lostExit = () => manualEntryScreen(errorMsg, address.value, tone);
    lostTypedAddress = address.value.trim();
    lostAccessIntroScreen(null);
  });

  // Same wrong-credential branch as `unlockBrainScreen` (#P0-2): a member's
  // rotated/suspended/mistyped token reads identically to a bad password here,
  // and this is the screen the member persona is most likely to actually reach.
  const memberHelp = isCredentialError(errorMsg)
    ? (() => {
        const btn = h("button", { class: "btn-ghost btn-stack" }, [
          t("connectExisting.memberTokenHelp"),
        ]);
        btn.addEventListener("click", () =>
          memberTokenHelpScreen(() => manualEntryScreen(undefined, address.value, tone)),
        );
        return btn;
      })()
    : "";

  connect.addEventListener("click", async () => {
    connect.disabled = true;
    connect.textContent = t("common.checking");
    railBusy = true;
    refreshStepRail();
    try {
      details = await invoke<ConnectionDetails>("connect_existing", {
        address: address.value,
        password: password.value,
      });
      await existingTeamScreen(address.value.trim(), password.value, () =>
        manualEntryScreen(undefined, address.value, tone),
      );
    } catch (e) {
      manualEntryScreen(connectExistingErrorMessage(e), address.value);
    }
  });

  show(
    brand(),
    h("h1", {}, [t("connectExisting.title")]),
    h("p", { class: "lede" }, [t("connectExisting.lede")]),
    errorMsg ? notice(errorMsg, tone) : "",
    h("div", { class: "field-stack" }, [address, password]),
    connect,
    back,
    h("p", { class: "footnote" }, [t("connectExisting.footnote")]),
    lost,
    memberHelp,
  );
  if (isCredentialError(errorMsg)) {
    ridgeSay({
      key: "mascot.error.wrongCredentialMemberAware",
      text: t("mascot.error.wrongCredentialMemberAware"),
      state: "alarmed",
      anchor: () => password,
      persist: "always",
    });
  } else if (discoveryFailed) {
    // Row error.discoverFailed (plan §4.5/#hardening): the scan itself broke,
    // not merely came up empty - concerned, anchored at the box that still
    // works.
    ridgeSay({
      key: "mascot.error.discoverFailed",
      text: t("mascot.error.discoverFailed"),
      state: "alarmed",
      anchor: () => address,
      persist: "always",
    });
  } else {
    ridgeSay({
      key: "mascot.manualEntry.combined",
      text: t("mascot.manualEntry.combined"),
      state: "talking",
      anchor: () => address,
      persist: "once",
    });
  }
  address.focus();
}

function connectScreen(errorMsg?: string) {
  currentScreen = () => connectScreen(errorMsg);
  setRail("cloudflare", "new");
  const signIn = h("button", { class: "btn-primary" }, [t("cloudflare.signIn")]);
  const error = errorMsg ? notice(errorMsg) : "";
  // Nothing has been sent to Cloudflare yet, so leaving is free.
  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  back.addEventListener("click", () => audienceScreen());

  signIn.addEventListener("click", async () => {
    // Watching a browser tab: the step has not moved, and nothing on the rail
    // is clickable while it is out.
    setRail("cloudflareWaiting", "new");
    show(
      brand(),
      h("h1", {}, [t("cloudflare.waitingTitle")]),
      h("p", { class: "lede" }, [t("cloudflare.waitingLede")]),
      h("div", { class: "checklist", role: "status", "aria-live": "polite" }, [
        h("li", { class: "running" }, [
          h("span", { class: "check-icon" }, [h("span", { class: "spinner" })]),
          t("cloudflare.watchingSignIn"),
        ]),
      ]),
    );
    // Row 4b (plan §4.4).
    ridgeSay({
      key: "mascot.cloudflare.waiting",
      text: t("mascot.cloudflare.waiting"),
      state: "idle",
      persist: "always",
      dismissMs: 6000,
    });
    try {
      accounts = await invoke<Account[]>("connect_cloudflare");
      if (accounts.length === 1) {
        chosenAccount = accounts[0];
        progressScreen();
      } else {
        // Without a back closure here the screen was a dead end for anyone who
        // signed in with the wrong Cloudflare login (#F1) - the other two
        // `accountPickerScreen` call sites already wire one.
        accountPickerScreen(progressScreen, undefined, undefined, () => connectScreen());
      }
    } catch (e) {
      connectScreen(String(e));
    }
  });

  show(
    brand(),
    h("h1", {}, [t("cloudflare.title")]),
    h("p", { class: "lede" }, [t("cloudflare.lede")]),
    error,
    signIn,
    back,
    h("p", { class: "footnote" }, [t("cloudflare.footnote")]),
  );
  // Row 4, or the CF sign-in error (plan §4.4/§4.5) when this render is a
  // retry after a failed sign-in.
  if (errorMsg) {
    ridgeSay({
      key: "mascot.error.cfSignIn",
      text: t("mascot.error.cfSignIn"),
      state: "alarmed",
      anchor: () => signIn,
      persist: "always",
    });
  } else {
    ridgeSay({
      key: "mascot.cloudflare.why",
      text: t("mascot.cloudflare.why"),
      state: "talking",
      anchor: () => signIn,
      persist: "once",
    });
  }
}

/// `next` is what runs once an account is chosen. Provisioning goes straight to
/// the progress screen; brain discovery scans the chosen account instead.
function accountPickerScreen(
  next: () => void = progressScreen,
  title = t("cloudflare.pickerTitle"),
  lede = t("cloudflare.pickerLede"),
  back?: () => void,
) {
  currentScreen = () => accountPickerScreen(next, title, lede, back);
  // Three callers, three meanings. "Which account do I build in?" is the
  // Connect step; "which account do I scan?" is Find. The third is the
  // "Lost access?" rediscovery, which has no rail at all - so the rail is only
  // moved when there is one, rather than by testing for that flow a second way
  // here.
  if (railFor(railScreen, railPath)) {
    setRail(next === progressScreen ? "accountPickerProvision" : "accountPickerDiscover");
  }
  const list = h("ul", { class: "account-list", role: "list" });
  for (const account of accounts) {
    const btn = h("button", {}, [account.name]);
    btn.addEventListener("click", () => {
      chosenAccount = account;
      next();
    });
    list.append(h("li", {}, [btn]));
  }
  // Without this the screen is a dead end: a user who signed in with the wrong
  // Cloudflare login, or who recognises none of the names, could only quit.
  const backBtn = back
    ? h("button", { class: "btn-ghost btn-stack" }, [t("common.back")])
    : "";
  if (back && backBtn instanceof HTMLElement) backBtn.addEventListener("click", back);

  show(
    brand(),
    h("h1", {}, [title]),
    h("p", { class: "lede" }, [lede]),
    list,
    backBtn,
  );
  // Row 4c (plan §4.4): only the provisioning path's picker (`next` defaults
  // to, or is explicitly, `progressScreen`) - the discovery/lost-password
  // pickers ask the same visual question for a reason Ridge must not warn
  // about ("this starts building for real"), since nothing is being built.
  if (next === progressScreen && accounts.length > 1) {
    ridgeSay({
      key: "mascot.cloudflare.pickerWhy",
      text: t("mascot.cloudflare.pickerWhy"),
      state: "talking",
      anchor: () => list,
      persist: "always",
    });
  }
}

function progressSteps(): { id: StepId; label: string }[] {
  return [
    { id: "space", label: t("progress.stepSpace") },
    { id: "memory", label: t("progress.stepMemory") },
    { id: "recall", label: t("progress.stepRecall") },
    { id: "finish", label: t("progress.stepFinish") },
  ];
}

/**
 * What goes inside a checklist row's `.check-icon` for a given step state.
 *
 * One function for all three checklists, so a state cannot end up drawn one way
 * on the setup screen and another on the password-change screen - which is
 * exactly what happened while each of them spelled its own glyph chain out.
 *
 * "running" is the CSS spinner rather than an icon: it is the only one of the
 * four that has to move.
 */
function stepMark(status: StepEvent["status"] | "pending"): Node {
  if (status === "running") return h("span", { class: "spinner" });
  if (status === "done") return icon("check", "icon icon--sm");
  if (status === "error") return icon("x", "icon icon--sm");
  return icon("dot", "icon icon--sm");
}

/** Supplements the icon swap for a screen reader; the mark alone (a
 *  dot/spinner/check/cross) conveys nothing to VoiceOver (#P0-7). */
function statusWord(status: StepEvent["status"]): string {
  if (status === "running") return t("progress.stepInProgress");
  if (status === "done") return t("progress.stepDone");
  return t("progress.stepFailed");
}

/**
 * A text node that is announced by an `aria-live` ancestor but takes no space
 * on screen (#P0-7 follow-up). The checklists' only other DOM change on a step
 * update is `.check-icon`'s glyph swap or an `aria-label` attribute - neither
 * is a live-region trigger in VoiceOver/NVDA, so the running/done/failed
 * sentence needs its own text node.
 */
function srOnly(text = ""): HTMLElement {
  return h("span", { class: "sr-only" }, [text]);
}

/** The tagged half of `start_provisioning`'s error contract (RUST-1): a plain
 *  string is the legacy shape and falls through to the generic retry screen
 *  below unchanged. */
interface GuardExistingBrainError {
  kind: "existingBrainFound";
  errorKey: "GuardExistingBrain";
  message: string;
  url: string;
}
interface GuardNameConflictError {
  kind: "resourceNameConflict";
  errorKey: "GuardNameConflict";
  message: string;
  resourceKind: "memoryStorage" | "smartSearch" | "webApp";
}
interface ProvisioningFailedError {
  kind: "provisioningFailed";
  errorKey: "ErrorProvisioningDetail" | "ErrorSearchIndexNotReady";
  message: string;
}
type StructuredProvisioningError =
  | GuardExistingBrainError
  | GuardNameConflictError
  | ProvisioningFailedError;

function structuredProvisioningError(e: unknown): StructuredProvisioningError | null {
  if (typeof e !== "object" || e === null) return null;
  const kind = (e as { kind?: unknown }).kind;
  if (kind === "existingBrainFound" || kind === "resourceNameConflict" || kind === "provisioningFailed") {
    return e as StructuredProvisioningError;
  }
  return null;
}

/// P0-1's render half: a proven Brain Locker was found on the chosen account,
/// so provisioning never ran and nothing was touched. Routes to the same
/// manual-entry screen the "Already have one?" door uses, prefilled with the
/// address the preflight already resolved - there is no discovery scan to
/// reuse here, since this account was never scanned.
function existingBrainGuardScreen(err: GuardExistingBrainError) {
  currentScreen = () => existingBrainGuardScreen(err);
  setRail("existingBrainGuard", "new");
  const connectToIt = h("button", { class: "btn-primary" }, [t("guard.existingBrainConnect")]);
  connectToIt.addEventListener("click", () => {
    railPath = "token";
    manualEntryScreen(undefined, err.url);
  });
  // Setup that stopped after the deploy also ends here, with nobody signed in
  // yet: a setup code is the way in.
  const lost = h("button", { class: "btn-ghost btn-stack" }, [t("connectExisting.lostPassword")]);
  lost.addEventListener("click", () => {
    lostExit = () => existingBrainGuardScreen(err);
    lostAccessIntroScreen(err.url);
  });
  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  back.addEventListener("click", () => welcomeScreen());
  show(
    brand(),
    h("h1", {}, [t("guard.existingBrainTitle")]),
    // A brain, because one was found - this screen is good news wearing the
    // shape of an interruption, and the mark is the first thing that says so.
    guardPanel("brain", h("p", { class: "lede" }, [err.message])),
    connectToIt,
    lost,
    back,
  );
}

/// P0-1's other guard outcome: a fixed name is already taken on this account
/// but nothing proved it is a Brain Locker, so nothing was created or
/// overwritten. `err.message` already names the resource category in plain
/// language (`resource_kind_label` in `commands.rs`) - this screen does not
/// re-derive it from `resourceKind`, which exists on the payload for callers
/// that need to branch on it rather than just display it.
function resourceConflictGuardScreen(err: GuardNameConflictError) {
  currentScreen = () => resourceConflictGuardScreen(err);
  setRail("resourceConflictGuard", "new");
  // Routing "choose another account" through `connectScreen` would re-run
  // `connect_cloudflare`, whose sign-in handler short-circuits straight back to
  // this same account when the login only has one (`main.ts:782-784`) -
  // reproducing this exact conflict and looping forever for the common
  // single-account login. With more than one account, the list already fetched
  // this session is reused instead, so picking a different one never re-runs
  // the OAuth grant.
  const canChooseAnother = accounts.length > 1;
  const chooseAnother = canChooseAnother
    ? h("button", { class: "btn-primary" }, [t("guard.conflictChooseAnother")])
    : "";
  if (chooseAnother instanceof HTMLElement) {
    chooseAnother.addEventListener("click", () =>
      accountPickerScreen(progressScreen, undefined, undefined, () =>
        resourceConflictGuardScreen(err),
      ),
    );
  }
  const back = canChooseAnother
    ? h("button", { class: "btn-ghost btn-stack" }, [t("common.back")])
    : h("button", { class: "btn-primary" }, [t("common.back")]);
  back.addEventListener("click", () => welcomeScreen());
  show(
    brand(),
    h("h1", {}, [t("guard.conflictTitle")]),
    // Roadworks, not a warning triangle: a taken name is an obstruction to go
    // around, and nothing on this account was created or overwritten.
    guardPanel("construction", h("p", { class: "lede" }, [err.message])),
    chooseAnother,
    back,
  );
}

function progressScreen() {
  currentScreen = progressScreen;
  setRail("progress", "new");
  const rows = new Map<StepId, HTMLLIElement>();
  const labels = new Map<StepId, string>();
  const statusEls = new Map<StepId, HTMLElement>();
  const list = h("ul", {
    class: "checklist",
    role: "list",
    "aria-live": "polite",
    "aria-atomic": "false",
  });
  for (const step of progressSteps()) {
    const status = srOnly();
    const li = h("li", {}, [
      h("span", { class: "check-icon" }, [stepMark("pending")]),
      step.label,
      status,
    ]);
    rows.set(step.id, li);
    labels.set(step.id, step.label);
    statusEls.set(step.id, status);
    list.append(li);
  }
  const errorBox = h("div", { role: "alert" });
  show(
    brand(),
    h("h1", {}, [t("progress.title")]),
    h("p", { class: "lede" }, [t("progress.lede")]),
    h("div", { class: "card" }, [list]),
    errorBox,
  );
  // Row 5 (plan §4.4). No spotlight while things are progressing normally -
  // the "Try again" target only exists once a failure has actually happened.
  ridgeSay({
    key: "mascot.progress.intro",
    text: t("mascot.progress.intro"),
    state: "idle",
    persist: "always",
    dismissMs: 6000,
  });

  const applyEvent = (ev: StepEvent) => {
    const li = rows.get(ev.step);
    if (!li) return;
    li.className = ev.status;
    const sentence = `${labels.get(ev.step)}: ${statusWord(ev.status)}`;
    li.setAttribute("aria-label", sentence);
    // The live region only ever mutates `.check-icon`'s mark and this text
    // node - an attribute change alone (the `aria-label` above) does not
    // trigger VoiceOver/NVDA (#P0-7).
    statusEls.get(ev.step)!.textContent = sentence;
    const mark = li.querySelector<HTMLSpanElement>(".check-icon")!;
    mark.replaceChildren(stepMark(ev.status));
  };

  let unlisten: (() => void) | null = null;
  const start = async () => {
    setRail("progress", "new");
    refreshStepRail();
    for (const [id, li] of rows) {
      li.className = "";
      li.removeAttribute("aria-label");
      li.querySelector(".check-icon")!.replaceChildren(stepMark("pending"));
      statusEls.get(id)!.textContent = "";
    }
    errorBox.replaceChildren();
    if (!unlisten) unlisten = await listen<StepEvent>("setup-progress", (e) => applyEvent(e.payload));
    try {
      const { code, setupUrl, warning, ...made } = await invoke<
        ConnectionDetails & SetupCode & { warning: string | null }
      >("start_provisioning", { accountId: chosenAccount!.id, teamMode });
      details = made;
      unlisten?.();
      firstCodeScreen({ code, setupUrl }, made.workerUrl, warning);
    } catch (e) {
      const structured = structuredProvisioningError(e);
      if (structured?.kind === "existingBrainFound") {
        unlisten?.();
        existingBrainGuardScreen(structured);
        return;
      }
      if (structured?.kind === "resourceNameConflict") {
        unlisten?.();
        resourceConflictGuardScreen(structured);
        return;
      }
      // The rail is redrawn rather than left alone: the Build step is showing a
      // spinner, and a spinner that keeps turning next to the words "setup
      // failed" is the app disagreeing with itself.
      setRail("progressFailed", "new");
      refreshStepRail();
      const message = structured ? structured.message : String(e);
      const retry = h("button", { class: "btn-primary" }, [t("common.trySetupAgain")]);
      retry.addEventListener("click", () => void start());
      errorBox.replaceChildren(
        notice(message),
        retry,
      );
      // `errorBox` is mutated in place rather than re-rendered through `show()`
      // (#P0-3/#P0-7): without this, the button the user just activated on the
      // previous attempt is destroyed by the `replaceChildren()` above and
      // focus falls back to `<body>`.
      retry.focus();
      // plan §4.5's provisioningHonest, replacing row 5's optimistic line -
      // stops short of endorsing unlimited retries. Softened from the
      // original spec text: wave 1 dropped the "nothing is lost" claim and
      // the fix wave added in-session retry recovery, so this no longer
      // frames the app as contradicting its own "failed" message.
      ridgeSay({
        key: "mascot.error.provisioningHonest",
        text: t("mascot.error.provisioningHonest"),
        state: "alarmed",
        anchor: () => retry,
        persist: "always",
      });
    }
  };
  void start();
}

async function toolsScreen() {
  currentScreen = () => void toolsScreen();
  setRail("tools");
  const tools = await invoke<ToolStatus>("detect_tools");
  const next = h("button", { class: "btn-primary" }, [t("common.continueToConnectionDetails")]);
  next.addEventListener("click", detailsScreen);
  const rows = toolRows(details!, tools);
  show(
    brand(),
    h("h1", {}, [t("tools.title")]),
    h("p", { class: "lede" }, [t("tools.lede")]),
    rows,
    next,
  );
  // Row 6 (plan §4.4). Spotlights the whole card rather than surgically the
  // first ready row - `toolRows` (shared.ts) doesn't expose individual rows,
  // and this wave's file ownership doesn't extend to changing it.
  ridgeSay({
    key: "mascot.tools.intro",
    text: t("mascot.tools.intro"),
    state: "talking",
    anchor: () => rows,
    persist: "once",
  });
}

function detailsScreen() {
  currentScreen = detailsScreen;
  setRail("details");
  const done = h("button", { class: "btn-primary" }, [t("details.openDashboard")]);
  done.addEventListener("click", () => void invoke("open_dashboard"));
  const star = h("button", { class: "text-link", type: "button" }, [t("details.starOnGitHub")]);
  star.addEventListener("click", () =>
    void invoke("open_external", { url: "https://github.com/hodylabs/brainlocker" }),
  );
  const cards = h("div", {}, detailCards(details!));
  const team = teamMode ? teamCard(connectionRole) : null;
  show(
    brand(),
    h("h1", {}, [t("details.allSetTitle")]),
    h("p", { class: "lede" }, [t(teamMode ? "details.allSetTeamLede" : "details.allSetLede")]),
    // Before the URL cards: it is the one thing a team owner is expected to do
    // next, and the links below it are for keeping, not acting on.
    ...(team ? [team] : []),
    cards,
    h("div", { class: "actions-spread" }, [copyBothButton(details!), emailButton(details!)]),
    h("div", { class: "spacer" }),
    done,
    star,
  );
  // Rows 7 / 7b / 7c (plan §4.4). 7c (member) is talking, deliberately NOT
  // celebrating - the clearest opposite-behaviour case: an owner built
  // something, a member joined something.
  if (!teamMode) {
    ridgeSay({
      key: "mascot.details.allSetSolo",
      text: t("mascot.details.allSetSolo"),
      state: "celebrating",
      anchor: () => cards,
      persist: "once",
      hero: true,
    });
  } else if (connectionRole === "member") {
    // Calm spoken delivery, not a celebration and not the empathy frown -
    // the user read that frown as angry, and joining a team is good news:
    // an owner built something, a member joined something. "talking" keeps
    // it warm and chatty; the line's wording (not the face) carries the
    // no-party restraint.
    ridgeSay({
      key: "mascot.details.allSetMember",
      text: t("mascot.details.allSetMember"),
      state: "talking",
      anchor: () => team,
      persist: "once",
    });
  } else {
    ridgeSay({
      key: "mascot.details.allSetTeam",
      text: t("mascot.details.allSetTeam"),
      state: "celebrating",
      anchor: () => team,
      persist: "once",
      hero: true,
    });
  }
}

interface WorkerUpdateInfo {
  deployedVersion: string | null;
  availableVersion: string;
  /** This update crosses a major version boundary (e.g. 3.7 -> 4.0). */
  crossesMajor: boolean;
  /** This computer's identity is the brain's owner, not merely permitted to
   * run the update (a legacy Worker's member can still see the update button
   * without owning the brain). "What's new" names what changed for the brain
   * the person owns, so it is gated on this, not on who may click update. */
  isOwner: boolean;
}

/** The 4.0 "What's new" block (UX-D.1): owner-only, major-version-only, and
 * every line must stay true of what 4.0 actually ships. */
function whatsNewBlock(): HTMLElement {
  return h("div", { class: "card" }, [
    h("div", { class: "url-label" }, [t("workerUpdate.whatsNew.title")]),
    h("p", { class: "url-desc" }, [t("workerUpdate.whatsNew.undo")]),
    h("p", { class: "url-desc" }, [t("workerUpdate.whatsNew.trash")]),
    h("p", { class: "url-desc" }, [t("workerUpdate.whatsNew.notRecorded")]),
  ]);
}

function updateProgressSteps(): { id: StepId; label: string }[] {
  return [
    { id: "memory", label: t("workerUpdate.stepMemory") },
    { id: "recall", label: t("workerUpdate.stepRecall") },
    { id: "finish", label: t("workerUpdate.stepFinish") },
  ];
}

async function workerUpdateScreen() {
  currentScreen = () => void workerUpdateScreen();
  setRail("workerUpdate");
  const info = await invoke<WorkerUpdateInfo | null>("worker_update_available").catch(() => null);
  const versionLine = info?.deployedVersion
    ? t("workerUpdate.ledeWithVersion", { version: info.availableVersion })
    : t("workerUpdate.ledeGeneric");
  const start = h("button", { class: "btn-primary" }, [t("workerUpdate.signInUpdate")]);
  start.addEventListener("click", () => void runWorkerUpdate(undefined, info));
  const notNow = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.skipUpdateForNow"),
  ]);
  notNow.addEventListener("click", () => void invoke("open_dashboard"));
  show(
    brand(),
    h("h1", {}, [t("workerUpdate.title")]),
    h("p", { class: "lede" }, [versionLine]),
    ...(info?.crossesMajor && info.isOwner ? [whatsNewBlock()] : []),
    h("div", { class: "notice" }, [icon("shieldCheck"), h("span", {}, [t("workerUpdate.notice")])]),
    start,
    notNow,
  );
}

async function runWorkerUpdate(errorMsg?: string, info?: WorkerUpdateInfo | null) {
  currentScreen = () => void runWorkerUpdate(errorMsg, info);
  setRail("workerUpdate");
  if (errorMsg) {
    const retry = h("button", { class: "btn-primary" }, [t("common.tryAgain")]);
    retry.addEventListener("click", () => void runWorkerUpdate(undefined, info));
    const back = h("button", { class: "btn-ghost btn-stack" }, [
      t("common.skipUpdateForNow"),
    ]);
    back.addEventListener("click", () => void invoke("open_dashboard"));
    show(
      brand(),
      h("h1", {}, [t("workerUpdate.title")]),
      notice(errorMsg),
      retry,
      back,
    );
    return;
  }

  show(
    brand(),
    h("h1", {}, [t("cloudflare.waitingTitle")]),
    h("p", { class: "lede" }, [t("workerUpdate.waitingLede")]),
    h("div", { class: "checklist", role: "status", "aria-live": "polite" }, [
      h("li", { class: "running" }, [
        h("span", { class: "check-icon" }, [h("span", { class: "spinner" })]),
        t("cloudflare.watchingSignIn"),
      ]),
    ]),
  );
  try {
    await invoke<Account[]>("connect_cloudflare");
  } catch (e) {
    return void runWorkerUpdate(String(e), info);
  }

  const rows = new Map<StepId, HTMLLIElement>();
  const labels = new Map<StepId, string>();
  const statusEls = new Map<StepId, HTMLElement>();
  const list = h("ul", {
    class: "checklist",
    role: "list",
    "aria-live": "polite",
    "aria-atomic": "false",
  });
  for (const step of updateProgressSteps()) {
    const status = srOnly();
    const li = h("li", {}, [
      h("span", { class: "check-icon" }, [stepMark("pending")]),
      step.label,
      status,
    ]);
    rows.set(step.id, li);
    labels.set(step.id, step.label);
    statusEls.set(step.id, status);
    list.append(li);
  }
  show(
    brand(),
    h("h1", {}, [t("workerUpdate.updatingTitle")]),
    h("p", { class: "lede" }, [t("workerUpdate.updatingLede")]),
    h("div", { class: "card" }, [list]),
  );
  const unlisten = await listen<StepEvent>("setup-progress", (e) => {
    const li = rows.get(e.payload.step);
    if (!li) return;
    li.className = e.payload.status;
    const sentence = `${labels.get(e.payload.step)}: ${statusWord(e.payload.status)}`;
    li.setAttribute("aria-label", sentence);
    statusEls.get(e.payload.step)!.textContent = sentence;
    li.querySelector<HTMLSpanElement>(".check-icon")!.replaceChildren(stepMark(e.payload.status));
  });
  try {
    const updated = await invoke<ConnectionDetails & { needsRebuild: boolean }>("start_worker_update");
    details = updated;
    unlisten();
    void workerUpdateDoneScreen(info, updated.needsRebuild);
  } catch (e) {
    unlisten();
    runWorkerUpdate(String(e), info);
  }
}

async function workerUpdateDoneScreen(info?: WorkerUpdateInfo | null, needsRebuild = false) {
  currentScreen = () => void workerUpdateDoneScreen(info, needsRebuild);
  setRail("workerUpdate");
  // The rebuild in Advanced Settings moves to another index, which needs a token: without one the dashboard is where to turn that on.
  const { tokensOff } = await invoke<ConnectionDetails>("get_connection_details").catch(() => ({ tokensOff: false }));
  const here = needsRebuild && !tokensOff;
  const done = h("button", { class: here ? "btn-ghost btn-stack" : "btn-primary" }, [t("details.openDashboard")]);
  done.addEventListener("click", () => void invoke("open_dashboard"));
  const lines = [h("p", { class: "lede" }, [t("workerUpdate.doneLede")])];
  const buttons = [done];
  if (needsRebuild) {
    lines.push(h("p", { class: "lede" }, [t(here ? "workerUpdate.doneRebuild" : "workerUpdate.doneRebuildTokensOff")]));
  }
  if (here) {
    const settings = h("button", { class: "btn-primary" }, [t("workerUpdate.openAdvanced")]);
    settings.addEventListener("click", () => void invoke("open_settings_window"));
    buttons.unshift(settings);
  }
  if (info?.crossesMajor && info.isOwner) {
    // The brain has just been redeployed, so /config is live. Falls back to
    // the shipped default rather than leaving the sentence half-true.
    const days = await invoke<number | null>("worker_update_trash_retention_days").catch(() => null);
    lines.push(
      h("p", { class: "lede" }, [t("workerUpdate.doneMajorLine", { days: String(days ?? 14) })]),
    );
  }
  show(
    brand(),
    h("h1", {}, [t("workerUpdate.doneTitle")]),
    ...lines,
    ...buttons,
  );
}

// ── Lost access ──────────────────────────────────────────────────────────────
//
// Reached from the Connection pane and from "Lost access?" on the connect
// screens. Having the Cloudflare account is the authority: it writes a new
// one-time setup code, and the setup page in the browser takes it from there.

/** An address typed on the connect screen, kept as the prefill for when a scan
 *  turns up nothing. */
let lostTypedAddress = "";

/** Where the flow leads out: the screen it was started from. */
let lostExit: () => void = () => connectExistingScreen();

/**
 * True once `connect_cloudflare` has succeeded in this window. The account list
 * is only ever set from its result, and that result is never empty - a login
 * with no usable account is an error, not a success.
 */
function signedInToCloudflare(): boolean {
  return accounts.length > 0;
}

function cloudflareWaitingScreen(lede: string) {
  show(
    brand(),
    h("h1", {}, [t("cloudflare.waitingTitle")]),
    h("p", { class: "lede" }, [lede]),
    h("div", { class: "checklist", role: "status", "aria-live": "polite" }, [
      h("li", { class: "running" }, [
        h("span", { class: "check-icon" }, [h("span", { class: "spinner" })]),
        t("cloudflare.watchingSignIn"),
      ]),
    ]),
  );
}

async function lostSignIn(onError: (msg: string) => void, next: () => void) {
  currentScreen = () => cloudflareWaitingScreen(t("lostAccess.waitingLede"));
  setRail("rotation");
  cloudflareWaitingScreen(t("lostAccess.waitingLede"));
  try {
    accounts = await invoke<Account[]>("connect_cloudflare");
    next();
  } catch (e) {
    onError(String(e));
  }
}

/// One screen, two variants - the heading does the reassurance on its own, because the heading is what a frightened person reads before anything
/// else. `address` is null when the brain still has to be found.
function lostAccessIntroScreen(address: string | null, errorMsg?: string) {
  currentScreen = () => lostAccessIntroScreen(address, errorMsg);
  setRail("rotation");

  const signedIn = signedInToCloudflare();
  // With the brain already known there is nothing left to look for; otherwise
  // the scan runs first and the picker chooses.
  const proceed = () =>
    void (address
      ? makeSetupCode(address, (msg) => lostAccessIntroScreen(address, msg))
      : lostDiscovery());

  const primary = h("button", { class: "btn-primary" }, [
    t(signedIn ? "lostAccess.makeCodeButton" : "lostAccess.signInButton"),
  ]);
  primary.addEventListener("click", () => {
    if (signedIn) return proceed();
    void lostSignIn((msg) => lostAccessIntroScreen(address, msg), proceed);
  });

  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  back.addEventListener("click", () => lostExit());

  show(
    brand(),
    h("h1", {}, [t("lostAccess.title")]),
    h("p", { class: "lede" }, [t("lostAccess.lede")]),
    h("p", { class: "lede" }, [
      t(signedIn ? "lostAccess.bodySignedIn" : "lostAccess.bodySignIn"),
    ]),
    keyNotice(t("lostAccess.notice")),
    errorMsg ? notice(errorMsg) : "",
    primary,
    back,
    signedIn ? "" : h("p", { class: "footnote" }, [t("connectExisting.signInFootnote")]),
  );
  // Row G (plan §4.4): one line, then silent - no other screen in this flow
  // calls ridgeSay, by design (plan §4.7's delight budget: this flow gets less
  // Ridge, not more).
  ridgeSay({
    key: "mascot.rotation.intro",
    text: t("mascot.rotation.intro"),
    state: "idle",
    persist: "once",
  });
}

async function lostDiscovery() {
  if (accounts.length === 1) {
    chosenAccount = accounts[0];
    await runLostDiscovery();
    return;
  }
  accountPickerScreen(
    () => void runLostDiscovery(),
    t("connectExisting.accountPickerTitle"),
    t("connectExisting.accountPickerLede"),
    () => lostAccessIntroScreen(null),
  );
}

async function runLostDiscovery() {
  currentScreen = searchingScreen;
  setRail("rotation");
  searchingScreen();
  try {
    const found = await invoke<DiscoveredBrain[]>("discover_brains", {
      accountId: chosenAccount?.id ?? "",
    });
    if (found.length === 0) {
      lostAddressScreen([]);
      return;
    }
    lostBrainPickerScreen(found);
  } catch (e) {
    // A scan that fails is not a dead end for someone already locked out: the
    // address can be typed, and the rest works the same way from there.
    lostAddressScreen([], String(e));
  }
}

/// The existing picker's headings still read correctly; its ledes do not -
/// "Connect to it" is wrong when there is nothing to connect with yet.
function lostBrainPickerScreen(found: DiscoveredBrain[], errorMsg?: string) {
  currentScreen = () => lostBrainPickerScreen(found, errorMsg);
  setRail("rotation");
  const list = h("ul", { class: "account-list", role: "list" });
  for (const brain of found) {
    const btn = h("button", {}, [brain.url.replace(/^https:\/\//, "")]);
    btn.addEventListener("click", () =>
      void makeSetupCode(brain.url, (msg) => lostBrainPickerScreen(found, msg)),
    );
    list.append(h("li", {}, [btn]));
  }
  // Same slot as on the connect picker, different destination: the screen it
  // used to open has a password field, which is the one thing this user hasn't
  // got.
  const manual = h("button", { class: "btn-ghost btn-stack" }, [
    t("connectExisting.manualButton"),
  ]);
  manual.addEventListener("click", () => lostAddressScreen(found, undefined, true));

  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  back.addEventListener("click", () => lostAccessIntroScreen(null));

  const one = found.length === 1;
  show(
    brand(),
    h("h1", {}, [t(one ? "connectExisting.pickTitleOne" : "connectExisting.pickTitleMany")]),
    h("p", { class: "lede" }, [
      t(one ? "lostAccess.pickBrainLedeOne" : "lostAccess.pickBrainLedeMany"),
    ]),
    errorMsg ? notice(errorMsg) : "",
    list,
    manual,
    back,
  );
}

/// Discovery finding nothing is not a failure - custom domains and second
/// accounts exist - and without this the only fallback is a screen asking for
/// the password the user came here without.
function lostAddressScreen(
  found: DiscoveredBrain[],
  errorMsg?: string,
  fromPicker = false,
  prefill = lostTypedAddress,
) {
  currentScreen = () => lostAddressScreen(found, errorMsg, fromPicker, prefill);
  setRail("rotation");
  const address = h("input", {
    type: "text",
    placeholder: t("connectExisting.addressPlaceholder"),
    "aria-label": t("connectExisting.addressPlaceholder"),
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: "false",
  });
  address.value = prefill;

  const next = h("button", { class: "btn-primary" }, [t("common.continue")]);
  const sync = () => {
    if (address.value.trim()) next.removeAttribute("disabled");
    else next.setAttribute("disabled", "");
  };
  address.addEventListener("input", sync);
  next.addEventListener("click", () => {
    const typed = address.value.trim();
    lostTypedAddress = typed;
    void makeSetupCode(typed, (msg) => lostAddressScreen(found, msg, fromPicker, typed));
  });

  const back = h("button", { class: "btn-ghost btn-stack" }, [
    t("common.back"),
  ]);
  // Back to the picker when there was one. With no picker there is nothing
  // behind this screen but the sign-in that reached it, so Back leaves.
  back.addEventListener("click", () =>
    found.length ? lostBrainPickerScreen(found) : lostExit(),
  );

  show(
    brand(),
    h("h1", {}, [t("lostAccess.addressTitle")]),
    h("p", { class: "lede" }, [
      t(fromPicker ? "lostAccess.addressLedeManual" : "lostAccess.addressLede"),
    ]),
    errorMsg ? notice(errorMsg) : "",
    h("div", { class: "field-stack" }, [address]),
    next,
    back,
  );
  sync();
  address.focus();
}

/// Writes the code, then shows it. `failed` puts the message on the screen the
/// address came from.
async function makeSetupCode(address: string, failed: (msg: string) => void) {
  const working = () =>
    show(
      brand(),
      h("h1", {}, [t("lostAccess.workingTitle")]),
      h("div", { class: "searching-status", role: "status", "aria-live": "polite" }, [
        h("span", { class: "check-icon" }, [h("span", { class: "spinner" })]),
        t("lostAccess.workingStep"),
      ]),
    );
  currentScreen = working;
  setRail("rotation");
  working();
  try {
    setupCodeScreen(await invoke<SetupCode>("new_setup_code", { address }), address);
  } catch (e) {
    // The sign-in may be the wrong one or have run out, so the next try starts
    // with a new one.
    accounts = [];
    failed(String(e));
  }
}

interface SetupCode {
  code: string;
  setupUrl: string;
}

function setupCodeScreen(made: SetupCode, address: string, errorMsg?: string) {
  currentScreen = () => setupCodeScreen(made, address, errorMsg);
  setRail("rotation");
  const leave = h("button", { class: "btn-ghost btn-stack" }, [t("lostAccess.leave")]);
  leave.addEventListener("click", () => lostExit());
  showSetupCode(made, address, errorMsg, leave, (msg) => setupCodeScreen(made, address, msg));
}

/// The end of a first setup: the same code screen, inside the walk.
function firstCodeScreen(made: SetupCode, address: string, errorMsg?: string | null) {
  currentScreen = () => firstCodeScreen(made, address, errorMsg);
  setRail("setupCode", "new");
  const next = h("button", { class: "btn-ghost btn-stack" }, [t("lostAccess.passkeyMade")]);
  next.addEventListener("click", () => void toolsScreen());
  showSetupCode(made, address, errorMsg, next, (msg) => firstCodeScreen(made, address, msg));
}

/// The one place the code is ever shown. Closing this loses nothing: another
/// code is a click away.
function showSetupCode(
  made: SetupCode,
  address: string,
  errorMsg: string | null | undefined,
  onward: HTMLElement,
  failed: (msg: string) => void,
) {
  const open = h("button", { class: "btn-primary" }, [t("lostAccess.openSetup")]);
  open.addEventListener("click", () => {
    invoke("open_setup_page", { address }).catch((e) => failed(String(e)));
  });

  show(
    brand(),
    h("h1", {}, [t("lostAccess.codeTitle")]),
    h("p", { class: "lede" }, [t("lostAccess.codeLede")]),
    secretCard(t("lostAccess.codeLabel"), made.code),
    keyNotice(t("lostAccess.codeNotice")),
    errorMsg ? notice(errorMsg) : "",
    open,
    onward,
    h("p", { class: "footnote" }, [made.setupUrl]),
  );
}

/// Shown at launch when this computer's stored password no longer opens the
/// brain. Three ways forward: enter the new one, find the brain again, or get a
/// setup code - the last is for the two people most likely to be here, someone
/// without the new password and someone who did not make the change.
async function passwordChangedElsewhereScreen(errorMsg?: string) {
  currentScreen = () => void passwordChangedElsewhereScreen(errorMsg);
  // A recovery entry point, not step one: this computer already finished setup
  // once, so a rail ticking off Start and Password would be describing a walk
  // that is not happening.
  setRail("stalePassword");
  const stored = await invoke<ConnectionDetails>("get_connection_details").catch(() => null);
  if (!stored) {
    // Nothing stored to be stale about; the ordinary connect path applies.
    connectExistingScreen();
    return;
  }

  const password = h("input", {
    type: "password",
    placeholder: t("connectExisting.passwordPlaceholder"),
    "aria-label": t("connectExisting.passwordPlaceholder"),
  });
  const connect = h("button", { class: "btn-primary" }, [t("common.connect")]);
  connect.addEventListener("click", async () => {
    connect.disabled = true;
    connect.textContent = t("common.checking");
    try {
      details = await invoke<ConnectionDetails>("connect_existing", {
        address: stored.workerUrl,
        password: password.value,
      });
      // Straight on to the wrapper window with no comment: if the brain answers
      // normally now, this screen was a transient 401 and an apology for it
      // would be noise.
      await invoke("open_dashboard");
    } catch (e) {
      void passwordChangedElsewhereScreen(String(e));
    }
  });

  const findAgain = h("button", { class: "btn-ghost btn-stack" }, [
    t("passwordChangedElsewhere.findAgain"),
  ]);
  findAgain.addEventListener("click", () => void discoverScreen());

  const lost = h("button", { class: "btn-ghost btn-stack" }, [
    t("connectExisting.lostPassword"),
  ]);
  lost.addEventListener("click", () => {
    lostExit = () => void passwordChangedElsewhereScreen();
    lostAccessIntroScreen(stored.workerUrl);
  });

  show(
    brand(),
    h("h1", {}, [t("passwordChangedElsewhere.title")]),
    h("p", { class: "lede" }, [t("passwordChangedElsewhere.lede")]),
    h("p", { class: "lede" }, [t("passwordChangedElsewhere.body")]),
    errorMsg ? notice(errorMsg) : "",
    h("div", { class: "field-stack" }, [password]),
    connect,
    findAgain,
    h("p", { class: "footnote" }, [t("passwordChangedElsewhere.findAgainHint")]),
    h("p", { class: "footnote" }, [t("passwordChangedElsewhere.footnote")]),
    lost,
  );
  ridgeSay({
    key: "mascot.error.staleLocal",
    text: t("mascot.error.staleLocal"),
    state: "alarmed",
    anchor: () => password,
    persist: "always",
  });
  password.focus();
}

function applyWindowTitle() {
  document.title = t("common.appTitle");
  void getCurrentWindow().setTitle(t("common.appTitle"));
}

async function boot() {
  initI18n();
  mountRidge();
  try {
    applyWindowTitle();
  } catch {
    // The browser preview has no Tauri window runtime.
  }
  window.addEventListener(LOCALE_CHANGE_EVENT, () => {
    applyWindowTitle();
    currentScreen?.();
  });

  try {
    const state = await invoke<{ mode: string; dryRun: boolean }>("get_app_state");
    if (state.dryRun) {
      document.body.append(h("div", { class: "dry-run-badge" }, [t("common.demoMode")]));
    }
    if (state.mode === "worker-update") {
      void workerUpdateScreen();
      return;
    }
    if (state.mode === "lost-access") {
      const stored = await invoke<ConnectionDetails>("get_connection_details").catch(() => null);
      lostExit = () => void invoke("open_dashboard");
      lostAccessIntroScreen(stored?.workerUrl ?? null);
      return;
    }
    if (state.mode === "stale-password") {
      void passwordChangedElsewhereScreen();
      return;
    }
  } catch {
    /* welcome */
  }
  welcomeScreen();
}

void boot();
