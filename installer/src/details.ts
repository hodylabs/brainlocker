// The "Connection details" window - where the URLs live forever after setup.
// Opened from the app menu or tray. Also lets the user connect a new tool
// later without re-running setup.
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ConnectionDetails,
  ToolStatus,
  copyBothButton,
  detailCards,
  emailButton,
  h,
  teamCard,
} from "./shared";
import { integrationRows, toolRows } from "./shared";
import {
  canRecoverAccess,
  canUpdateWorker,
  legacyWorkerFromDetailsProbe,
  roleFromDetailsProbe,
} from "./connection-role";
import { initI18n, settingsSection, t } from "./i18n";
import "./style.css";

const app = document.querySelector<HTMLDivElement>("#app")!;

async function boot() {
  initI18n();
  document.title = t("details.title");

  let details: ConnectionDetails;
  try {
    details = await invoke<ConnectionDetails>("get_connection_details");
  } catch {
    const renderNotSetup = () => {
      document.title = t("details.title");
      void getCurrentWindow().setTitle(t("details.title"));
      app.replaceChildren(
        h("div", { class: "screen" }, [
          settingsSection(() => renderNotSetup()),
          h("h1", {}, [t("details.notSetupTitle")]),
          h("p", { class: "lede" }, [t("details.notSetupLede")]),
        ]),
      );
    };
    renderNotSetup();
    return;
  }
  /**
   * Who this window is rendering for.
   *
   * Derived on every open, never stored: a member promoted to admin in the
   * dashboard next month must not be looking at a card this app wrote on the
   * day they installed it.
   *
   * This used to be a hardcoded constant naming the owner, on the reasoning
   * that the webview never handles the token - it stays in the Rust core - so
   * this window had nothing to call `/team/me` with. It now has:
   * `connection_role` asks on its behalf. The constant meant every team member
   * who opened this window from the menu or the tray read "You're signed in as
   * this brain's owner-admin" and was offered a "Change my password" button
   * that walks them through a Cloudflare sign-in and inventing a password
   * before failing with ErrorWrongCfAccount - one click from a setup screen
   * that had just called them a member.
   *
   * A solo brain asks nothing at all: `teamMode` comes from the keychain, and
   * `roleFromDetailsProbe` short-circuits on it before any request. Any failure
   * - the command erroring, an unreachable brain, a Worker too old for the
   * route - is a `null` probe, which resolves to "member": the least-privileged
   * answer, because the cost of under-claiming here is a hidden button and the
   * cost of over-claiming is the sentence above.
   *
   * With token sign-in off nobody can be asked from here, so no role is claimed:
   * no team card, and the owner's two controls stay, under a line that says
   * whose they are.
   */
  if (details.tokensOff) details.teamMode = false;
  const roleProbe =
    details.teamMode ? await invoke<unknown>("connection_role").catch(() => null) : null;
  const connectionRole = roleFromDetailsProbe(details.teamMode, roleProbe);
  /**
   * Whether the brain is too old to say who is asking.
   *
   * Read off the SAME probe, one round trip. It unlocks the Worker-update
   * button and nothing else - see `canUpdateWorker` for why that one route, and
   * why the lost access card below deliberately does not get the same treatment.
   */
  const legacyWorker = legacyWorkerFromDetailsProbe(roleProbe);

  const tools = await invoke<ToolStatus>("detect_tools");
  const update = await invoke<{ availableVersion: string; deployedVersion: string | null } | null>(
    "worker_update_available",
  ).catch(() => null);
  // One pane at a time, chosen from a rail. Everything used to be stacked in a
  // single column, so most of it was below the fold and the only way to find
  // anything was to scroll and read. Each pane now answers one question.
  type SectionId = "connection" | "tools" | "integrations" | "computer";
  let active: SectionId = "connection";

  const forOwner = () =>
    details.tokensOff ? [h("p", { class: "pane-desc" }, [t("details.forOwner")])] : [];
  const paneFor = (id: SectionId): HTMLElement[] => {
    if (id === "connection") {
      // No "open the dashboard" button here on purpose: this window is reached
      // from the dashboard, which stays open behind it, so the button only sent
      // this window to the back. The menu bar still has one for the case where
      // no dashboard window is open.
      return [
        h("h2", { class: "pane-title" }, [t("details.navConnection")]),
        h("p", { class: "pane-desc" }, [t("details.lede")]),
        ...detailCards(details),
        // Team setups only, and before the lost access card: it is what the owner
        // is expected to do next. "Copy both" below still copies exactly the
        // two URL cards above, so nothing lands between them.
        ...(details.teamMode ? [teamCard(connectionRole)] : []),
        // Absent, not disabled, for anyone who has no login to the Cloudflare
        // account: greyed out would say "not right now" about something that is
        // not theirs to do at all.
        ...forOwner(),
        ...(canRecoverAccess(connectionRole) ? [lostAccessCard()] : []),
        h("div", { class: "actions-spread" }, [copyBothButton(details), emailButton(details)]),
        // It needs a token, and nothing else ends only the tools.
        ...(details.tokensOff ? [] : [disconnectSection()]),
      ];
    }
    if (id === "tools") {
      return [
        h("h2", { class: "pane-title" }, [t("details.connectToolsTitle")]),
        h("p", { class: "pane-desc" }, [t("details.connectToolsDesc")]),
        toolRows(details, tools),
      ];
    }
    if (id === "integrations") {
      return [
        h("h2", { class: "pane-title" }, [t("details.integrationsTitle")]),
        h("p", { class: "pane-desc" }, [t("details.integrationsDesc")]),
        integrationRows(details),
      ];
    }
    return [
      h("h2", { class: "pane-title" }, [t("details.navComputer")]),
      ...(update ? forOwner() : []),
      ...(!update
        ? []
        : update.deployedVersion === null
          ? [updateAnywayCard()]
          : [updateCard(update.availableVersion, canUpdateWorker(connectionRole, legacyWorker), legacyWorker)]),
      settingsSection(() => render()),
      logoutSection(),
    ];
  };

  const render = () => {
    document.title = t("details.title");
    void getCurrentWindow().setTitle(t("details.title"));

    const rail = h("nav", { class: "rail" });
    const sections: { id: SectionId; label: string }[] = [
      { id: "connection", label: t("details.navConnection") },
      { id: "tools", label: t("details.navTools") },
      { id: "integrations", label: t("details.navIntegrations") },
      { id: "computer", label: t("details.navComputer") },
    ];
    for (const section of sections) {
      const button = h(
        "button",
        { class: section.id === active ? "rail-btn on" : "rail-btn" },
        [section.label],
      );
      button.addEventListener("click", () => {
        active = section.id;
        render();
      });
      rail.append(button);
    }

    // The pane's own heading, not the section wrapper: focusing it is what
    // makes VoiceOver announce "Connection" → "AI tools" as a real navigation
    // rather than leaving focus on the rail button that was just clicked (#P0-3).
    // Every `paneFor` branch returns its `<h2 class="pane-title">` first, by
    // construction, so this needs no per-branch plumbing to find it.
    const paneEls = paneFor(active);
    const heading = paneEls[0] as HTMLElement;
    heading.setAttribute("tabindex", "-1");
    app.replaceChildren(
      h("div", { class: "panel" }, [rail, h("section", { class: "pane" }, paneEls)]),
    );
    heading.focus({ preventScroll: true });
  };

  render();
}

/**
 * Shown, but not always actionable.
 *
 * The update redeploys the Worker inside the Cloudflare account it lives in, so
 * only the owner can complete it - `start_worker_update` matches the brain's
 * workers.dev subdomain against the signed-in session and refuses anyone else.
 * The card still renders for everybody on purpose: a member whose brain is
 * behind sees features they have read about and do not have, and the honest
 * answer is to say why and who can fix it. What they do not get is a button
 * that walks them through a Cloudflare sign-in before failing.
 *
 * `ownerUnconfirmed` is the third case: the brain is too old to say who is
 * asking, so the button is offered to whoever opened this window - otherwise
 * the brain could never be updated to the version that can say (see
 * `canUpdateWorker`). The copy has to be straight about that. Being offered a
 * button because the app cannot tell who you are is a different sentence from
 * being offered it because it knows you are the owner, and printing the second
 * one would be the app guessing out loud.
 */
function updateCard(
  availableVersion: string,
  mayUpdate: boolean,
  ownerUnconfirmed: boolean,
): HTMLElement {
  const label = h("div", { class: "url-label" }, [
    t("details.updateLabel", { version: availableVersion }),
  ]);
  if (!mayUpdate) {
    // Prose, not a disabled button: a greyed-out control reads as "not right
    // now" about something that is not theirs to do at all.
    return h("div", { class: "card card--feature" }, [
      label,
      h("div", { class: "url-desc" }, [t("details.updateDescOther")]),
    ]);
  }
  const button = h("button", { class: "btn-primary" }, [t("details.updateButton")]);
  button.addEventListener("click", () => void invoke("begin_worker_update"));
  return h("div", { class: "card card--feature" }, [
    label,
    h("div", { class: "url-desc" }, [
      t(ownerUnconfirmed ? "details.updateDescLegacy" : "details.updateDesc"),
    ]),
    button,
  ]);
}

/// A Brain Locker with token sign-in off that is too old to say which version it
/// runs: the update can only be offered, not called needed.
function updateAnywayCard(): HTMLElement {
  const button = h("button", { class: "btn-secondary" }, [t("details.updateButton")]);
  button.addEventListener("click", () => void invoke("begin_worker_update"));
  return h("div", { class: "card url-card" }, [
    h("div", { class: "url-label" }, [t("details.updateAnywayLabel")]),
    h("div", { class: "url-desc" }, [t("details.updateAnywayDesc")]),
    h("div", { class: "row-actions row-actions--end" }, [button]),
  ]);
}

function lostAccessCard(): HTMLElement {
  const start = h("button", { class: "btn-secondary" }, [t("details.accessButton")]);
  start.addEventListener("click", () => void invoke("begin_lost_access"));
  return h("div", { class: "card url-card" }, [
    h("div", { class: "url-label" }, [t("details.accessLabel")]),
    h("div", { class: "url-desc" }, [t("details.accessDesc")]),
    h("div", { class: "row-actions row-actions--end" }, [start]),
  ]);
}

/// Tools connected with the connection link hold their own access and never used
/// the password, so nothing else on this pane reaches them. The confirmation
/// names what will need reconnecting.
function disconnectSection(): HTMLElement {
  const container = h("div", { class: "logout-section" });

  // `note` replaces the description with what just happened, so a partial
  // failure keeps the button it needs to be retried with.
  const notLogged = (result: { logged?: false }) => (result.logged === false ? ` ${t("details.disconnectNotLogged")}` : "");
  const render = (confirming: boolean, note?: string) => {
    const label = h("div", { class: "url-label" }, [t("details.disconnectLabel")]);
    if (!confirming) {
      const start = h("button", { class: "btn-danger" }, [t("details.disconnectButton")]);
      start.addEventListener("click", () => render(true));
      container.replaceChildren(
        label,
        h("div", { class: "url-desc" }, [note ?? t("details.disconnectDesc")]),
        h("div", { class: "row-actions" }, [start]),
      );
      return;
    }

    const confirm = h("button", { class: "btn-danger" }, [t("details.disconnectConfirm")]);
    const keep = h("button", { class: "btn-ghost" }, [t("details.disconnectKeep")]);
    const status = h("div", { class: "url-desc" }, [t("details.disconnectConfirmDesc")]);
    keep.addEventListener("click", () => render(false));
    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      keep.disabled = true;
      confirm.textContent = t("details.disconnectWorking");
      try {
        const result = await invoke<{ ok: boolean; revoked: number; failed: number; logged?: false }>(
          "disconnect_ai_tools",
        );
        // `failed` is reported rather than swallowed: a tool that kept its
        // access is the whole thing this control exists to close, so that case
        // goes back to a state the user can run again.
        if (!result.ok) {
          render(false, t("details.disconnectFailed") + notLogged(result));
          return;
        }
        container.replaceChildren(
          label,
          h("div", { class: "url-desc" }, [
            result.revoked === 0 ? t("details.disconnectDoneNone") : t("details.disconnectDone") + notLogged(result),
          ]),
        );
      } catch (e) {
        status.textContent = String(e);
        confirm.disabled = false;
        keep.disabled = false;
        confirm.textContent = t("details.disconnectConfirm");
      }
    });
    container.replaceChildren(label, status, h("div", { class: "row-actions" }, [confirm, keep]));
  };

  render(false);
  return container;
}

function logoutSection(): HTMLElement {
  const container = h("div", { class: "logout-section" });
  const render = (confirming: boolean) => {
    if (!confirming) {
      const logout = h("button", { class: "btn-danger" }, [t("logout.button")]);
      logout.addEventListener("click", () => render(true));
      container.replaceChildren(logout);
      return;
    }
    const confirm = h("button", { class: "btn-danger" }, [t("logout.confirm")]);
    confirm.addEventListener("click", () => void invoke("logout"));
    const keep = h("button", { class: "btn-ghost" }, [t("logout.keep")]);
    keep.addEventListener("click", () => render(false));
    container.replaceChildren(
      h("div", { class: "url-desc" }, [t("logout.desc")]),
      h("div", { class: "row-actions" }, [confirm, keep]),
    );
  };
  render(false);
  return container;
}

void boot();
