# Brain Locker Dashboard — module layout

Incremental split of the former monolithic `index.html`. Entry point remains `index.html` (Wrangler static assets).

The one-shot migration script that performed this split was removed after use; do not re-run historical split tooling against the modular tree.

## Layers (load order / dependency rules)

| Layer | Path | May depend on |
|-------|------|----------------|
| Pure | `utils.js`, `credits.js` | — (DOM optional via injection) |
| Infra | `js/actions.js`, `js/i18n.js`, `js/state.js`, `js/api.js` | pure |
| UI kit | `js/theme.js`, `js/ui-chat.js`, `js/clickable-links.js`, `js/toast.js`, `js/coach.js`, `js/confirm-sheet.js`, `js/sensitive-check.js` | pure, state |
| Feature | `js/teams.js`, `js/recall.js`, `js/recent.js`, `js/remember.js`, `js/undo.js`, `js/history-view.js`, `js/memory-crud.js`, `js/backup-key.js`, `js/settings.js`, `js/trash.js`, `js/settings-panel.js`, `js/settings-page.js`, `js/account-sync.js`, `js/organization.js`, `js/warnings.js`, `js/own-storage.js`, `js/app-rules.js`, `js/networks.js`, `js/directory-groups.js`, `js/holds.js`, `js/retention.js`, `js/moves.js`, `js/leavers.js`, `js/license.js`, `js/family.js`, `js/passkey-ceremony.js`, `js/passkeys.js`, `js/ai-apps.js`, `js/email-codes.js`, `js/token-sign-in.js`, `js/sign-in-methods.js`, `js/sso-rules.js`, `js/account-notes.js`, `js/automatic-updates.js`, `js/update-banner.js`, `js/ai-changes.js`, `js/daily-limit-banner.js`, `js/cloudflare-ended.js`, `js/server-words.js`, `js/patterns.js`, `js/stale.js`, `js/loops.js`, `js/pending-due.js`, `js/due.js`, `js/ledger.js`, `js/install-guide.js`, `js/notifications.js`, `js/integrations.js`, `js/lockers.js`, `js/team.js`, `js/people.js`, `js/team-admin.js`, `js/team-notices.js`, `js/ai-usage.js`, `js/activity.js`, `js/approvals.js`, `js/projects.js`, `js/skills.js`, `js/graph-canvas.js`, `js/brief.js`, `js/board.js`, `js/chart.js`, `js/home.js` | infra, UI kit, pure |
| Shell | `js/nav.js`, `js/refresh.js`, `js/auth.js`, `js/download-app.js`, `js/app.js` | feature, infra |
| Entry | `index.html` | link/script tags only |

Every script `index.html` loads appears above, and the chain below is the page's
own order. Both are pinned against `public/index.html` by
`test/ui/dashboard-modules.test.ts` — a table that omits a module is how
`home.js`, the file that sets `TEAM_MODE`, went undocumented while `nav.js`
warned about the ordering hazard it creates.

**Never:** pure → feature; feature → `app.js`.

## Script load order

```
actions.js → i18n.js → utils.js → credits.js → state.js → toast.js → coach.js
→ confirm-sheet.js → sensitive-check.js → api.js → teams.js → theme.js → ui-chat.js → clickable-links.js
→ recall.js → recent.js → remember.js → undo.js → history-view.js → memory-crud.js
→ backup-key.js → settings.js → trash.js → settings-panel.js → settings-page.js → account-sync.js → organization.js → warnings.js → own-storage.js → app-rules.js → networks.js → directory-groups.js → holds.js → retention.js → moves.js → leavers.js → license.js → family.js → passkey-ceremony.js → passkeys.js → ai-apps.js → email-codes.js → token-sign-in.js → sign-in-methods.js → sso-rules.js → account-notes.js → automatic-updates.js → update-banner.js → ai-changes.js → daily-limit-banner.js → cloudflare-ended.js → server-words.js → patterns.js → stale.js → loops.js → pending-due.js → due.js → ledger.js → install-guide.js → notifications.js → integrations.js → lockers.js → team.js → people.js → team-admin.js → team-notices.js → ai-usage.js → activity.js → approvals.js → projects.js → skills.js
→ graph-canvas.js → brief.js → board.js → chart.js → home.js
→ nav.js → refresh.js → auth.js → download-app.js → app.js
```

`actions.js` is first because it reads which names the browser itself has on
`window`; a button (`data-onclick="..."`) can name none of those. Of our own
functions it can name only the ones in `ACTIONS` there. `test/ui/actions.test.ts`
compares that list with the buttons in the code, so a new button needs its
function on it, and a function without a button has to go.

`home.js` is the file that sets `TEAM_MODE`, and it loads BEFORE `nav.js` — the
ordering `nav.js` depends on when it reveals the team surfaces. It was missing
from this chain, along with six others, which is why the chain is now checked
against the page rather than maintained by hand.

## Module map (original `index.html` sections)

| Section | Module |
|---------|--------|
| Main CSS (head) | `css/main.css` |
| Graph / view CSS | `css/graph.css` |
| Home board tiles and panels | `js/board.js` |
| Board CSS | `css/board.css` |
| "Memories over time" chart math and drawing | `js/chart.js` |
| Global state | `js/state.js` |
| Toasts | `js/toast.js` |
| First-run coach marks (`renderCoachMark`) | `js/coach.js` |
| Destructive-action sheet (`openDangerConfirm`) | `js/confirm-sheet.js` |
| "Save anyway?" for sensitive data on its way to a shared locker (wraps `fetch`; any 409 `sensitive_warning` answer). A caller that writes many asks once, with `sensitive: 'tell'` and `askSensitive()` | `js/sensitive-check.js` |
| Fetch helpers | `js/api.js` |
| The caller's teams: the list, the default, the composer and filter menus, the share sheet's choices | `js/teams.js` |
| Theme toggle | `js/theme.js` |
| Chat bubbles, markdown | `js/ui-chat.js` |
| Web addresses in notes as links (`showNoteText`, `showCardLinks`) and the switch for it | `js/clickable-links.js` |
| Recall tab | `js/recall.js` |
| Recent tab | `js/recent.js` |
| Remember tab | `js/remember.js` |
| Shared `/undo` fetch, result-toast mapping, write-site Undo toasts | `js/undo.js` |
| History timeline CSS | `css/history.css` |
| Memory sheet history list (`renderHistory`): Undo, Restore this version, Show all | `js/history-view.js` |
| Append/edit/forget/view/related | `js/memory-crud.js` |
| Settings, Upkeep (chore counts, digest, vectorize, classify, restore, and the Upkeep list entry and badge), Data export and the General display name | `js/settings.js` |
| Trash sheet (`GET /trash`, Restore, Delete forever), Memories foot and Settings, Data and retention, History and trash entry points (opens over the popup, `trash.css` z-index 55) | `js/trash.js` |
| Settings panel (trash retention, versions kept; shared with desktop Advanced Settings, contract 4.6) | `js/settings-panel.js` |
| Settings > Sign-in, for everybody: a list like the ones below. Their own passkeys and AI apps, and for the owner and admins token sign-in, single sign-on, Google, account sync, directory groups and the rules. Reset saved keys stands above the list, only while the key is gone | `organization.js` (lines), `settings-page.js` (single sign-on, Google), `team.js` (rules, linking Google), and the files in the next rows |
| Account sync in Settings > Sign-in: the SCIM address, whether the provider has used its token, making (shown once), replacing and removing it, through `/settings/scim` | `account-sync.js` |
| The lists in Settings: one line per feature with its state, from the table `ORG_PAGES`, and a page for each (`#settings/logs/siem`). Everybody has those in General, Sign-in, Notifications, Backup and Data and retention. Settings > Logs & SIEM and Settings > Security are for the owner and admins only. The activity log to a SIEM (`/siem/streams`) and as a file (`/siem/download`), the log of reads and searches and the sensitive data check (`PATCH /config`), and error reports (`/error-reports`; the DSN is saved like the other secrets, by `settings-page.js`). Who read or searched (`/access-log`) is a choice in Settings > Activity (`activity.js`). What a page reads and saves goes through `orgRead()` and `orgSave()`, which drop an answer that something newer has overtaken or that was meant for the person before; `orgView` says whether the same form is still open | `organization.js` |
| The page behind Security > Odd activity warnings, a line of `ORG_PAGES` (`GET` and `PATCH /warnings`): the main switch and one for each kind | `warnings.js` |
| Settings > Backup, for everybody: a list like the two above. Download, restore and what Cloudflare keeps are words and buttons in `index.html`; the backup tokens and the keys for scripts (`/export-tokens`, `/script-keys`) each show their form after a button | `organization.js` (lines), `settings-page.js` |
| The page behind Backup > Backup to your own storage, a line of `ORG_PAGES` that only the owner and admins see (`/backup-storage`): how it is doing, the form, a test, a backup now and turning it off | `own-storage.js` |
| Encrypted backups: making a key, asking for one before a restore and opening the file, all in the browser. The format is in `docs/reference.md` | `backup-key.js` |
| The pages behind three more lines of `ORG_PAGES`: Security > AI app rules (`/app-rules`) and Allowed networks (`/networks`), and Sign-in > Directory groups (`/settings/scim/groups`), listed while account sync is on | `app-rules.js`, `networks.js`, `directory-groups.js` |
| Security > Legal hold (`/holds`): the open holds, starting and ending one, and the ended ones. What a refused delete says to a person is `heldBack()` in `i18n.js` | `holds.js` |
| Security > Keep notes for a set time (`/retention`): each shared locker with its days. The Worker's count of what would go comes before Save, for exactly that number | `retention.js` |
| Lockers > Merge (`/moves`): what a merge would do comes before it, for exactly that locker, then its progress, Undo and Make final. A page that finds an unfinished one asks for the next step until it is done; after a reload only the tab that was moving something does. The same rows and progress serve `leavers.js` | `moves.js` |
| Security > When somebody leaves (`/leavers`), not in a family: the owner's switch, the My Lockers of removed people that wait, and sharing, bringing back or deleting one. A name, a day and a number, never a title or a text | `leavers.js` |
| Who uses this and the license of a company (`GET` and `PUT /license`). `licenseShows()` is the one place that decides what is shown, and looks at who uses it before the state: a family never sees a word of it, and who never chose gets the question on Home. For a company: Settings > License (the owner and admins, entering one is the owner's), the reminder on Home, and the lines beside what waits | `license.js` |
| Settings > Family Controls, only while `words` is `family`, for the owner and parents (`#family` opens it): the people, then one child or a parent who let the others in, then their notes, skills, trash, apps and activity, one view at a time (`familyAt`, `/family/...`). Leaving a view drops it. `syncFamily()` asks `GET /family/me` after each read of the lockers. The question to somebody who is asked to become a child account is on Home. "Child account" under Add person | `family.js` |
| Passkeys: the sign-in button, the offer after the first sign-in with the setup password, and the list in Settings > Sign-in | `passkeys.js`; the ceremony is `passkey-ceremony.js`, shared with the Worker's own pages (`passkey-page.js`, not loaded here) |
| A person's own connected AI apps in Settings > Sign-in, and disconnecting one, through `/sign-in/apps` | `ai-apps.js` |
| Codes by email in Settings > Sign-in (`/sign-in/codes`): the owner's two switches, and confirming one's own address. The line is there for members once it is on. Signing in with a code is on the Worker's own page, `/sign-in/code` | `email-codes.js` |
| Token sign-in in Settings > Sign-in: the owner's switch, what turning it off means, and disconnecting the AI tools a token approved, through `/sign-in/token-status`, `PATCH /config` and `/sign-in/disconnect-token-tools`. The page follows it through `setTokenSignIn()` (`state.js`) | `token-sign-in.js` |
| The switches of passkeys, Google and single sign-on on their pages in Settings > Sign-in, and the owner's one that lets admins move them, through `GET /sign-in/methods` and `PATCH /config`. Tokens and codes ask it how many people depend on them | `sign-in-methods.js` |
| What people who have single sign-on may also use, in Settings > Sign-in > Sign-in rules, and the domains Google is accepted from, on the page of Google, through `GET /sign-in/methods` and `PATCH /sign-in/rules` | `sso-rules.js` |
| What somebody is told about their own account above home (a way to sign in that was added, no email address), and their address in Settings > General, through `GET /team/me` and `POST /team/profile` | `account-notes.js` |
| Settings > General > Updates: the version, the update button on GitHub (links only, no request), the owner's switch, when it was last asked, and the workflow file with this install's address, through `/automatic-updates/status`, `/automatic-updates/switch` and `/automatic-updates/copy` | `automatic-updates.js` |
| Settings popup (layout A): section list, `Set up` badges from `GET /settings/secrets`, the Sign-in and email setup the owner saves through `PUT/DELETE /settings/secrets/:name` (read-only for admins, gated on `GET /team/me` `owner`), `#settings/<section>` deep links, Integrations and Backup sections, and everything the old "Your brain" menu held (General: display name, language, appearance, about, Disconnect; Upkeep; Backup: export, restore; Data and retention: Trash; Notifications: each person's email choice). The sidebar gear and the phone topbar button open it directly. Also `openSettingsSheet` and `openIntegrations` entry points | `js/settings-page.js` |
| "Out of date" banner (Worker version behind `main`; not dismissible below 4.0.4) | `js/update-banner.js` |
| Home board "AI tools changed N memories" line, expand/collapse, Undo/Release, Undo all/Release all (`GET /brief`'s `changes`, `POST /undo`, `POST /undo/group`) | `js/ai-changes.js`, `css/ai-changes.css` |
| Free-plan daily database limit banner (wraps `fetch`; any 429 `daily_limit` response), and the same banner for a 403 `network_not_allowed`, which signs nobody out | `js/daily-limit-banner.js` |
| A request that Cloudflare ended (wraps `fetch`; a 503 or code 1102 that is not the Worker's JSON) or a database that is not ready: the same banner with **Try again** for reading, a plain refusal for saving | `js/cloudflare-ended.js` |
| A refusal of the Worker in the person's language, by its `code` (wraps `fetch`; `I18N_REFUSED` in `js/i18n.js`, English is what the Worker sends) | `js/server-words.js` |
| Due sheet (`GET /due`, snooze/clear/resolve actions, 4-channel deep link) | `js/due.js` |
| Shared IndexedDB pending-due-id helper (`js/due.js` and `sw.js` both load it) | `js/pending-due.js` |
| Decision log sheet (`GET /decisions`, `GET /decisions/calibration`, the calibration dot plot) | `js/ledger.js` |
| Browser-aware "Add to Home Screen" guide sheet, nudge banner, platform detection | `js/install-guide.js` |
| Notifications card (Web Push enable/disable, content-free toggle, email choice and email settings) | `js/notifications.js` |
| Integrations sheet | `js/integrations.js` |
| The People screen: the list, one person's page, and making somebody an admin | `js/people.js` |
| A locker's page in Settings, Lockers, and making a new one | `js/team-admin.js` |
| A team's webhooks and the notices that could not be delivered | `js/team-notices.js` |
| AI use and the daily AI limit in Settings > Data and retention > AI use, through `GET /ai-usage` and `PATCH /config` | `js/ai-usage.js` |
| Team activity feed (`loadTeamActivity`) | `js/activity.js` |
| Review screen, its tab and number, "waiting for approval" toasts | `js/approvals.js` |
| Skills screen: list, one skill, write, copy, import, and the skills on the Review screen. Text nodes only, no `innerHTML` | `js/skills.js`, `css/skills.css` |
| Graph canvas | `js/graph-canvas.js` |
| Tab nav, tag/time filters | `js/nav.js` |
| Auth connect / showApp | `js/auth.js` |
| Sheet listeners, `init()` | `js/app.js` |
| Escaping, graph layout, vectorize banner | `utils.js` (existing) |
| About credits | `credits.js` |
| The look of brainlocker.dev | `css/look.css`, loaded last. Colours stay in `css/main.css`; `test/ui/look.test.ts` measures text on orange |
| Self-hosted fonts (Host Grotesk, Geist Mono; DM Sans for letters they lack) | `public/fonts/` (`@font-face` in `css/main.css`, no `<link>` tag) |
| Icons (Tabler 2.44.0) | `css/tabler-icons.min.css` and `fonts/tabler-icons.woff2`: the package's own files, with only the woff2 address left |
| Headers for these files | `public/_headers`. With a Content-Security-Policy: scripts only from these files, none in a page (`js/actions.js` runs what `data-onclick` names). Styles may stand in a page |

## Lockers (`js/teams.js`, `js/lockers.js`)

A person sees lockers: My Locker, each team's locker, and the Company (or Family)
Locker, which is the root company team. The API values (`personal`, `company`), the
tables and the i18n key names keep their old words. Two lists, two jobs:

- **`lockers`** is `GET /lockers`: which ones are open, what the person may add, where new
  memories go, and the two switches. Everything that says where something is or goes reads it.
- **`teamWorkspaces`** is `GET /team/workspaces`: people, roles and rules, open or closed.
  Only a locker's page and the People screen read it alone.

- **`setTeams()`** is the only writer of both. It resets any menu still on a locker that has
  gone or closed (the composer to the default, a filter to All lockers), says so in a toast,
  and redraws what names a locker.
- **`composerDestination(slug)`** decides where a note goes. The "Save to" menu, the
  line under it and the request all read it, so they cannot disagree. A save sends the locker
  that was on screen when Send was pressed (`composerShown()`), whatever arrives during the wait.
  With no default (`newGoesTo.id` is empty) nothing is preselected and sending explains and asks.
- A list that could not be read leaves `lockersUnread` or `teamsUnread` set: the page says so and
  offers to ask again, and never guesses that a locker is open or closed. Nothing waits
  longer than `atMost()` allows (3 seconds).
- **409 `locker_closed`** is shown in the Worker's own words (translated by its code), and what was typed stays.
- **Settings, Lockers** (`js/lockers.js`): a switch goes back to what the Worker says after
  every answer. Closing first asks `GET /lockers/closing` and shows what is inside; when that
  cannot be read, nothing is closed.
- **`composerState()`** is compared before and after a save waits, and the
  answer is worked out again when it changed. The same state decides when the
  offers under a refused note are out of date.
- `loadRecent`, `loadGraph` and `sendRecall` drop an answer whose filter has
  changed since it was asked for.
- **`stillOnTeam(id)`** is asked after a request naming a team was refused. It
  re-reads the list rather than matching the server's error text.
- A filter menu's value is `''`, `personal`, `company` or `team:<id>`, read with
  `layerChoice()` (`utils.js`). A team is sent as `?team=<id>` alone.
- "Move to" never takes its locker from the composer or a filter: `openMove()` (`js/api.js`)
  asks, with nothing chosen unless there is one answer.

A card names its locker from `workspace_id`. `GET /list` always returns it, `GET /recall`,
`GET /entry` and `GET /patterns` only to someone on several teams (`entryLocker()` then takes the one
open locker), and `GET /graph` never.

A memory the team's own rule would not let this person change arrives with
`edit_refusal`. `lockAuthoredControls()` (`js/memory-crud.js`) then holds down
Append, Edit, the status, Stop and Release, and history offers no Undo. It is
separate from `can_edit`, the author-or-admin rule: a team never stops someone
forgetting their own memory. Recall cards (Append), standing cards (Stop) and a memory's
links (Remove link) read it too. The review queue has no such field, so it asks
`teamTakesMine()` (`js/teams.js`), which reads the role and mode the team list came with.

`edit_review` says the opposite of a refusal: Append and Edit work, but wait for an approver, and
everything else on that memory is refused. `otherChanges()` gives those other controls the
`edit_refusal` they need. Due, open loops and out-of-date rows say nothing about a team: there the Worker's refusal
is what is shown.

### People and a locker's page (`js/people.js`, `js/team-admin.js`)

Two lists, each with one line per thing and a page behind it. The page is the only place for its controls.

- **People** (the main menu's tab) is for accounts. `renderPeople()` draws the list, one person
  (`personOpen`) or the form for somebody new. An admin gets `#team-body`; anybody else gets
  `#team-member-view`, the names of the people in their lockers, which open nothing.
- **What a person's page offers** follows the Worker, which decides again: nothing about the owner's account
  for anybody else; only the owner gives and ends roles, and changes how somebody who is not a plain member signs in.
- **What somebody may do** is `can` in `GET /team/me` (`teamMay`). That `GET /team/members` or `GET /settings/secrets`
  answers does not make somebody an admin: a role may read some of the same. Without `can`, on an older Worker, it does.
- **It names only the lockers both people are in,** because `GET /team/members` returns no others, and says so.
- **A locker** is in Settings, Lockers. `teamPicked` says which is open and `teamPart` which of its
  pages: people, name or notices. `openLocker(id, part)` leads there from anywhere.
- **The company's switch** is on the company locker's page, also for an admin who is not in it
  (`teamPicked = 'company'`). The switch for all Team Lockers is above their lines.
- **All shared lockers** (`teamPicked = 'all'`, `allLockers` in `js/lockers.js`) is for the owner only: the line shows once
  `GET /team/lockers/all` has answered. A locker opened there leads back there (`lockerFromAll`).
- A list gets a search field from `FIND_FROM` lines on (`findAmong()`).
- **"Add member"** asks which locker only where there is more than one answer (`asksForLocker()`).
- **Every change goes through `changeTeam()`**: it sends one request, then reads the
  list again through `loadTeams()` whatever the answer was. Nothing edits
  `teamWorkspaces` in place. For someone who is not an admin it also reads the people again.
  An answer that arrives after another locker was opened goes to a toast, not to that
  locker's form.
- **`teamsWithPeople`** is set when somebody who runs a locker first opens one. From then on each read
  asks for `?people=1`, which returns the people in lockers this person owns. Nobody
  else can be told who is in one locker, so a member sees one list for all of theirs.
- **`TEAM_MODES`** is what an owner can choose. A stored mode that is not in it is
  still shown as the current one.

### The way back (`js/settings-page.js`)

On a phone Settings opens with the list of sections. `backSteps()` counts the levels that are open, and
`syncBack()` keeps as many steps in the browser's history, so its back button closes one level at a time.

### Webhooks and notices (`js/team-notices.js`)

- **Read when there is something to announce.** A team in mode `approval` reads its webhooks when an owner opens
  it. Any other team reads them when the owner opens its page for notices.
- **An address goes one way.** The field is emptied once it is saved, and the Worker returns only the host. A
  signing key is shown once, and `hideSecrets()` closes it when the session ends.
- **Email settings** are in Settings, Notifications, Email settings (`js/notifications.js`), for the owner, read-only for admins.

### Whose notifications a browser shows (`js/notifications.js`, `js/auth.js`)

- **Opening the dashboard:** a browser with a push subscription asks `POST /push/check` whose it is. Someone
  else's, or one the server no longer has, is turned off. No clear answer changes nothing.
- **Signing out:** `logout()` looks the subscription up for at most a second. With a session, its endpoint goes in
  the body of `POST /sign-in/out`, which ends the session first and then forgets the device. With a token,
  `POST /push/unsubscribe` is sent and not waited for. The browser's own `unsubscribe()` comes last.
- **A session that ends by itself** leaves notifications on: they are the person's, who may come back.

### The Review screen (`js/approvals.js`)

- **Whether to ask comes with the team list.** `GET /team/workspaces` marks a team with `reviews`; with none,
  no request is sent and the tab stays hidden. `GET /approvals/count` then decides the tab and its number.
- **An approval sends back the `version`** of the item on screen. After any answer `afterReview()` reads the
  list again, so a decided item leaves it and a `changed` one is drawn as it is now. Another item whose
  `version` came back different says so (`reviewMoved`), and `focusReview()` puts the focus on the item itself.
- **A half-written reason** lives in `reviewReason`, not in the field, so it outlives every redraw.
- **`waiting`** on a `GET /list` row is the person's own request: `waitingChipHtml()` marks the card, which then
  offers Withdraw instead of Move to.
- **`blocked`** means this person could approve but is not signed in for it: the number and the reason are
  shown, and the Worker sends no text.
- **`reviewText()`** is the only place a request's text is drawn. `unseen_at` puts a chip where a character
  does not show.
- **`#review`** opens the screen, on load and on `hashchange`. A notice links to it.
- **`waitingToast(pending)`** is what every save, share and edit says when the Worker answers with `pending`.
  `teamReviewsMine()` and `reviewSentence()` (`js/teams.js`) word the composer and the Move to sheet beforehand.

### Skills (`js/skills.js`, `css/skills.css`)

- **Text nodes only.** Names, descriptions, texts and findings come from other people or from a file, so every
  element is made by `skillEl()`, never through `innerHTML`. The one exception is the locker menus, which
  `fillLockerMenu()` writes and escapes. `skillText()` puts a chip where a character does
  not show; `cleanSkillText()` takes such characters out of what is typed, pasted or imported and counts them.
- **The Worker decides, the page words it.** `lockers` on `GET /skills` says who can approve where, so
  `skillNextStep()` can say beforehand what "Publish" will do. Without it the sentence stays general,
  and an empty list means a token sign-in, which can only read.
- **What is sent back** is what was on screen: the `hash` with an approval, a refusal or a copy, `base_version`
  (the published number, 0 for none) with a change. A refusal carries a `code`, which
  `skillFailure()` turns into a sentence in the person's language.
- **On Review** the skills are in `#review-skills`, above the memories in `#review-list`. `readReview()` asks for
  both and draws each when it arrives, so neither waits for the other. `countSkillReviews()` is part of the number on
  the tab, and is asked wherever a shared locker is open.
- **`forgetSkills()` and `forgetReview()`** run when somebody signs out. They also make an answer that is still on
  its way count for nothing.

## The home board (`js/board.js`, `js/chart.js`, `css/board.css`)

The home screen's board is a set of panels rendered from data the Worker
already has, with no client-side invention: a panel that cannot get real data
does not render, rather than showing a placeholder or a zero.

`renderBoard(brief)` is the entry point, called once on load and again on
refresh. It clears `#board-tiles` and `#board`, builds the four tiles (memory
count from `brief.total`, connections from `GET /stats/graph`, recalls and
contradictions from `GET /stats/recalled?limit=5`), then calls every function
in `BOARD_PANELS` in order and appends whatever each one returns.

`BOARD_PANELS` is a plain array of panel-render functions, and registration
order is display order:

```
renderGrowthPanel, renderDecisionPanel, renderGraphPanel, renderRecalledPanel,
renderNightPanel, renderUpkeepPanel, renderSourcesStatusPanel,
renderCapsulePanel, renderResurfacePanel, renderLinksPanel, renderTopicsPanel
```

Each panel reads one endpoint (a few share one; see below), decides for
itself whether it has enough to show, and returns nothing when it does not.
`renderBoard` awaits each in turn inside a `try/catch`, so one panel throwing
never takes down the rest of the board.

**`boardFetch(path)` is the hide-on-missing contract every panel is built
on.** It fetches `path` against `WORKER_URL` with the caller's bearer token
and returns `null`, never throwing and never returning a partial or
fabricated shape, on any of: a network error, a non-ok HTTP status, or a body
with `ok: false`. Every panel renderer checks its own required fields on the
result and returns early (rendering nothing) when they are missing. This is
the same pattern `brief.js` already used for `/brief` against an older
Worker, generalized to every board panel: a 403 or 404 from an endpoint an
older Worker does not have yet, or a field a newer Worker has not started
returning yet, makes that one panel not exist rather than rendering broken or
half-empty.

**`boardFetchOnce(key, path)`** memoizes the first fetch of a render pass in
a `Map` that `renderBoard` clears at the top of every call, so two readers of
the same endpoint in one render share a single request instead of hitting the
Worker twice. `GET /stats/graph` backs the connections tile, the "how it
connects" graph preview, and the "kinds of links" panel; `GET
/stats/recalled?limit=5` backs the recalls tile, the contradictions tile, and
the "what you keep coming back to" panel. Both go through `boardFetchOnce`
keyed `'graph'` and `'recalled'` respectively; every other panel's endpoint is
read once per render and goes through plain `boardFetch`.

**Endpoints each panel reads:**

| Panel | Endpoint |
|-------|----------|
| Growth chart ("Memories over time") | `GET /stats/activity?days=N`, falls back to `brief.activity` |
| Needs a decision | `brief` (insights, notes that may disagree, stale claims; no separate fetch) |
| How it connects (graph preview) | `GET /graph?limit=120`, tile count from `GET /stats/graph` |
| What you keep coming back to (most recalled) | `GET /stats/recalled?limit=5` |
| Last night | `GET /stats/night` |
| Upkeep | `GET /stats` |
| Sources | `GET /integrations` |
| Prompt capsule | `GET /prompt-capsules/core` |
| Worth re-reading | `brief` (resurface field, no separate fetch) |
| Kinds of links | `GET /stats/graph` |
| Topics | `brief` (topics field, no separate fetch) |
| Rail note (version, index health, connected host) | `GET /health` |

**Fallback behavior against an older Worker.** The growth chart is the one
panel with a real degraded mode rather than a binary show/hide: it always
fetches `/stats/activity?days=90` first, and if that comes back live (an
array of per-source series) it renders the full chart with a 30/90/365 range
control and a table toggle. If it does not, the panel still renders from the
14-day single-series strip `brief.activity` already carries, but the range
control and table toggle are removed outright rather than shown disabled,
with a muted note (`board.chartNeedsUpdate`) explaining that sources and
longer ranges need the Worker update this dashboard ships with. Every other
panel is a hard hide: no data, no partial render. The contradictions tile is
the clearest example: it only appears when `total_contradictions` is a
number in the `/stats/recalled` response, so an older Worker's brain shows
three tiles, not a fourth tile reading zero. The last night panel makes the
same distinction one level deeper: a `null` `ranAt` means a real response
from a Worker that has the endpoint but has not completed a nightly run yet,
and is treated the same as a missing endpoint (the panel hides), while a
non-`null` `ranAt` with `insightsProposed: 0` still renders (that row alone
hides at zero, since the weekly insight pass does not run every night).

## The destructive-action sheet (`js/confirm-sheet.js`)

One `#confirm-dialog` element, parameterised. Every irreversible action in the
dashboard goes through it; there is deliberately no second sheet, because two
would diverge the first time either was restyled.

```js
openDangerConfirm({
  title, body, confirmLabel,          // already translated
  checkboxLabel,                      // optional modifier; '' or omitted hides the row
  onConfirm: async (checked, done, progress) => { /* … */ done() },
  onClose: () => { /* reset the caller's own state */ },
})
```

`facts` puts short lists under the body (`#confirm-facts`: a title, name and value pairs, a text, all
written as text), and `more` a link to a help page. Only "Make admin" uses them.

`choices` is the other optional part: a pick-one list (`#confirm-choices`, a
native radio group). The accept button stays disabled until something is picked,
then reads `choices.confirmLabel(value)`, and the value arrives as `onConfirm`'s
fourth argument. Moving one memory or several uses it to ask which locker, through
`lockerChoices()` in `js/teams.js`. The sheet holds the group along with the button
while an action runs.

Four rules. Rules 1 and 2 are about the sheet; rules 3 and 4 are the ones that
have actually bitten, and both are about the order you touch your own state in.

**1. The sheet does not close on accept.** The action decides when it is done,
which is what lets it show progress copy on the accept button (`confirmForget`
writes `t('memories.forgetting')` there). Close it yourself, with `done()`.

So every path through your action has to reach `done()`. If none does, nothing
closes the sheet: it stays on screen with its accept button still disabled,
because the sheet releases the double-submit guard when your action resolves
but only re-enables the button when your action *throws*. The user can then
neither accept nor retry — only Cancel or the backdrop gets them out. Leaving
the sheet open on a failure path is a legitimate choice, and `confirmForget`
makes it deliberately so the user can retry after a failed forget;
`disconnectIntegration` takes the other option and closes on both paths,
reporting the failure in a toast. What is never right is falling off the end of
an action without having done either.

**2. Close with the `done()` you were handed — never with `closeConfirm()`.**
`done` is the second argument to `onConfirm`. It is bound by lexical scope to
the question your action is answering, and it does nothing once that question
has been dismissed and replaced. That matters because your POST can resolve
long after the user moved on: without it, a slow disconnect closes — and fires
the `onClose` of — whatever sheet is on screen by then.

The same applies to the words on the accept button, which is why `onConfirm`
gets a third argument. `progress(text)` writes `#confirm-accept-btn` and is
scoped by the same lexical generation, so it goes quiet once your question has
been superseded. **Anything you write to the sheet AFTER an `await` has to go
through it**; a write before your first `await` is on your own question by
definition, which is why `confirmForget`'s single "Forgetting…" is safe written
directly. The bulk layer move is the caller that proves the rule: it writes
"Moving 3 of 3…" from inside a loop, and writing the element directly meant a
batch the user had dismissed went on labelling the *forget* question that
replaced it — "Forget this memory?" under a button reading "Moving 3 of 3…".

`closeConfirm()` takes no argument and closes whatever is currently open. The
rule is about where it is called FROM, not about how many places call it: it is
for ambient dismissals — a caller that genuinely means "close what is on
screen" — and it must never be called from inside an action. It is not scoped,
and nothing in the sheet can make it so: an action can be suspended at an
`await` while another action runs, so there is no "currently running action"
for a module-level variable to hold.

In tree the sheet has sixty-two callers: erasing the name of a removed person (`people.js`), another email address for somebody (`tone: 'primary'`, `people.js`), turning off a way to sign in, codes by email included (`sign-in-methods.js`), or one beside single sign-on, and limiting Google to some domains (`sso-rules.js`), removing one of one's own two sign-ins (`team.js`), confirming whose account waits for a directory group (`tone: 'primary'`, `directory-groups.js`), joining a locker as the owner (`tone: 'primary'`, `lockers.js`), picking somebody's role (`tone: 'primary'`) and, after that, giving it (`tone: 'primary'`) or ending it (`people.js`), undoing a merge (`tone: 'primary'`) and making one final (`moves.js`), what is deleted when the My Lockers of removed people are no longer kept, and bringing such a person back (`tone: 'primary'`) or deleting theirs (`leavers.js`), a company instead of a family while somebody is a parent or a child (`lockers.js`), ending a legal hold (`holds.js`), marking a parent or child (`tone: 'primary'`), deleting a child's note and disconnecting their app, all through `askFamily()` (`family.js`), "Save anyway?" for sensitive data (`tone: 'primary'`, `sensitive-check.js`), stopping a stream of the activity log (`organization.js`), turning off the backup to the install's own storage (`own-storage.js`), linking a directory group to a locker (`tone: 'primary'`) and ending that (`directory-groups.js`), archiving a skill (`tone: 'primary'`) and discarding a draft of one (`skills.js`), starting a restore from a backup, asking for the key of an encrypted backup file (`tone: 'primary'`, `backup-key.js`), replacing and turning off the account
sync token (`account-sync.js`), the offer to create a first passkey (`tone: 'primary'`) and removing one (`passkeys.js`), disconnecting an AI app (`ai-apps.js`), leaving an append or an edit with unsaved text (`memory-crud.js`), turning token sign-in off or on and disconnecting the AI tools a token approved (`token-sign-in.js`), memory forget, Delete forever and link
removal (`memory-crud.js`), Restore this version on a history row
(`history-view.js`, `tone: 'primary'`), integration disconnect and the move of
an integration's already-synced memories into its current layer, and clearing an
integration's team (`integrations.js`), token rotation, suspension, removal and unlinking a
sign-in (`team.js`), taking someone off a team, leaving one, giving up one's own
role and deleting a team (`team-admin.js`, which also shows the sheet's extra
`#team-delete-extra` picker and name field and keeps polling `/team/delete/continue` from its action), removing a webhook (`team-notices.js`), revoking a backup token, switching off a script key, clearing a saved sign-in or email value and resetting the saved settings key (`settings-page.js`, all four closing with their `done()`), which of two accounts a browser goes on with (`auth.js`,
`tone: 'primary'`), the
memories list's bulk move to another locker (`recent.js`), project deletion
(`projects.js`), a mirror-locked restore confirm (`trash.js`), moving one
memory to another locker (`openMove`, `api.js`), closing a locker and turning
Team Lockers on before making one (`lockers.js`), and the home
board's "AI tools changed N memories" line's Undo all/Release all
(`ai-changes.js`, `tone: 'primary'` for Release all) — and every
one of them closes with its `done()`. The
bulk move is the one whose action is long enough for the double-submit guard to
matter in practice: it posts one `/share` per selected row, sequentially, and
closes with the `done()` it was handed after the last of them, never with
`closeConfirm()`. `closeConfirm` itself has seven callers, all ambient. `forgetOrganization()`
(`organization.js`) takes away whatever is asked when the page passes to somebody else, who would answer it as
themselves; that holds also when an action found the sign-in ended, because its own question goes with it. The browser's back button
(`settings-page.js`) answers an open question over Settings with no. `closeFamily()`
(`family.js`) takes its own question away when its page goes, by sign-out or a
change of person, because it names something of a child. Three
are the user dismissing what they can see: the Cancel button in `index.html`,
the backdrop listener in `app.js`, and the Escape handler in
`confirm-sheet.js`. The last is `confirmForget`'s `done || closeConfirm`
fallback (`memory-crud.js`), which only takes effect when something invokes
`confirmForget()` directly rather than through the sheet — a test, or Phase 1
code — so it is not an action-internal call either.

Three of the `team.js` callers were written against an earlier draft of this API
that passed a generation token, and closed ambiently for a release; the bug
that produced was a rotation resolving after its sheet had been replaced,
closing the forget question that replaced it and nulling `pendingForgetId`.
`test/ui/sheet-caller-isolation.test.ts` loads `team.js` and `memory-crud.js`
over one sheet specifically to keep that from coming back: a per-module suite
asserting its own outcomes cannot see damage done to another module's question.

**3. Snapshot your state BEFORE you close.** Closing fires your `onClose`, and
`onClose` is where your state reset lives, so anything you read *after* your own
`done()` reads `null`. `confirmForget` copies `pendingForgetId` and
`pendingForgetCard` into locals as its first act, and depends on that.

**4. Set your pending state AFTER calling `openDangerConfirm`, not before.**
Opening dismisses the sheet it replaces, and that dismissal runs the outgoing
caller's `onClose`. If the sheet being replaced was one of your own, its
`onClose` clears exactly the state you just set. `openConfirm` opens first and
assigns afterwards for this reason.

Two hazards the sheet handles for you, both created by replacing a modal
`confirm()`: a second `runConfirmAction()` while your action is in flight is
dropped and the accept button is held down for the duration (no double POST),
and the button is released again if your action throws. Your action's errors
propagate — the sheet does not swallow them.

**The double-submit guard is per QUESTION, not per caller**, and dismissing a
sheet does not cancel the action it started. So an action long enough to be
dismissed mid-flight owns two things the sheet cannot: stopping itself, and
refusing to start twice. The bulk layer move does both — an `onClose` that sets
a `cancelled` flag its loop checks at the top of every turn, and a
`bulkMoveInFlight` flag it returns early on (and renders its two buttons
disabled from, so it is a held control rather than a dead one). Without them,
Escape mid-batch and a re-confirm ran two loops over the same ids: six POSTs
for three rows, and with opposite targets, two `/share` calls racing over one
row with its final layer decided by whichever response landed last.

`openDangerConfirm` returns the question's generation number. It is there for
tests and logging; it is not how you close, and nothing is load-bearing on it.

**Keyboard and screen reader.** The sheet replaced `confirm()`, which was
Escape-dismissable and announced as a dialog for free, so it restores both
rather than losing them in the swap. `#confirm-dialog` carries `role="dialog"`,
`aria-modal="true"`, `aria-labelledby="confirm-title"`,
`aria-describedby="confirm-body"` and `tabindex="-1"`; opening moves focus onto
it and closing returns focus to whatever invoked it; Escape closes through
`closeConfirm` (the ambient path, same as Cancel) and Tab cycles inside the
sheet. Callers get all of this by using the sheet — there is nothing to opt
into. Covered by `test/ui/confirm-sheet-a11y.test.ts`.

## Signing in (`js/auth.js`)

With a token, `AUTH_TOKEN` holds it and every call site sends it. With single
sign-on the browser holds a session cookie scripts cannot read, so `AUTH_TOKEN`
holds the stand-in `SESSION_AUTH` (`js/state.js`) and the same call sites keep
working: the one fetch wrapper (`installAuthWatch`) removes the stand-in from
every request and adds `X-SB-Session: 1` to requests to this Worker only. The
Worker refuses a session request without that header, reads included. It also
adds `X-SB-User`, the person this page was opened for: tabs share the cookie, so
without it an open page would act as whoever signed in last.

Signing out reloads the page, and so does connecting as anyone but the person the
page was showing, so nothing of one person is left for the next. The desktop app's
window stores its own token again on every page load, before the page runs, which
would sign that one back in. So `startOver()` keeps in `sessionStorage` who is to
be signed in after the reload, or nobody, and `init()` takes it out again before
anything is asked. It counts for that one load only.

So a new feature calls `fetch` as the others do, and never puts `AUTH_TOKEN`
anywhere else: not on screen, in a link or a copy button, or in storage. A link
that opens an API address directly cannot work in a session; fetch it instead.
`test/ui/session-auth.test.ts` holds both rules.

## Tests

Vitest covers `utils.js` (`test/ui/utils.test.ts`, `test/ui/graph-clusters.test.ts`) and dashboard module load order / inline-handler contract (`test/ui/dashboard-modules.test.ts`). Feature modules use classic globals; test pure helpers via `utils.js` dual CJS export.

## Deploy

No build step. Wrangler serves `public/` as static assets; `installer/scripts/bundle-worker.mjs` copies the tree recursively into `worker-dist/assets/`.

## Split status

Completed: all CSS and JS extracted from the monolithic inline blocks. `index.html` is markup + external link/script tags only. Duplicate unused `filterRecent` was dropped during the split (dead code; filtering uses `onTagChange` / `applyRecentFilters`).
