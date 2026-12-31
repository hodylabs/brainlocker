# How Brain Locker relates to upstream

Brain Locker is a fork of [second-brain-cloudflare](https://github.com/rahilp/second-brain-cloudflare) by Rahil Pirani (MIT). From 0.6.0 on, Brain Locker is under the [Brain Locker License](../LICENSE): free for private use, and for companies while fewer than 5 people can sign in. The parts that come from upstream stay under MIT, with Rahil Pirani's notice in `LICENSE-UPSTREAM`. The history here up to commit `d879365b` is upstream's, with the name changed. We keep taking upstream's work for as long as it is practical. This page says what differs and how to bring their changes in.

## Remotes and branches

| Name | What it is |
| --- | --- |
| `origin` | `hodylabs/brainlocker` |
| `upstream` | `rahilp/second-brain-cloudflare`, fetch only (`git remote set-url --push upstream DISABLED`) |
| `main` | Our product |
| `upstream-renamed` | Upstream's `main` with `scripts/rename-upstream.mjs` run over it. Never edited by hand |

## Taking upstream's changes

Their commits use the old product name, ours do not. The rename is done by a script, so we rename their side first and then merge. The rename itself never conflicts.

```bash
git fetch upstream
git checkout upstream-renamed
git merge -s ours --no-commit upstream/main          # record their head as a parent
git rm -rq . && git checkout upstream/main -- .      # take their tree exactly
git checkout main -- scripts/rename-upstream.mjs     # always use main's script
node scripts/rename-upstream.mjs
git add -A && git commit -m "chore: rename upstream at $(git rev-parse --short upstream/main)"
git checkout -b sync/$(date +%F) main
git merge upstream-renamed                            # real conflicts only
```

Rehearsed on 2026-12-21 by advancing a copy five commits: the result matched a fresh rename of upstream's head.

`LICENSE` and `CHANGELOG.md` are ours: if a sync conflicts there, keep ours. If upstream changes its own `LICENSE`, put that text in `LICENSE-UPSTREAM` and in `public/licenses.txt`.

Open one pull request for the sync and merge it with a **merge commit** (how: below). A squash loses the merge base, and every later sync then conflicts on everything.

## Whose name is on our commits

Commits of ours say `HodyLabs <noreply@brainlocker.dev>`. Other people's commits keep their own names, upstream's too. Set it once in every clone; worktrees share it:

```bash
git config user.name HodyLabs
git config user.email noreply@brainlocker.dev
```

GitHub's merge button and `gh pr merge` write the name of whoever uses them into `main`. So merge with our workflow. Its merge commit is by `github-actions[bot]`:

```bash
gh workflow run merge.yml -R hodylabs/brainlocker -f pr=12 -f head=<the last commit you reviewed, all 40 characters>
```

It merges only when the required checks are green and nothing was pushed after that commit. The run shows who started it; the commit does not. Then it starts CI on `main`, because GitHub starts nothing by itself after such a merge. The full eval is left out there.

The `identity` job in CI checks our pull requests and each merge on `main`. It leaves pull requests from forks alone. Merge somebody else's work through their own pull request, because in a branch of ours the check refuses their name.

## Version numbers

People see one number: Brain Locker's version, then the Second Brain release it is built on. `0.9.0.4.2.5` is Brain Locker 0.9.0 on Second Brain 4.2.5, the one we are on. In `src/env.ts`, `SB_VERSION` is upstream's: a sync brings it, never edit it. `BRAINLOCKER_VERSION` is ours: raise it for each release, together with `package.json`, `package-lock.json` (two places) and `server.json` (`test/unit/version-consistency.test.ts` compares them). `/health` sends upstream's as `version`, which the hooks compare, and the whole number as `product_version`, which the installer and the dashboard's update notice compare.

## Making a release

A published release is locked on GitHub: no file can be added, changed or taken away, and its tag cannot move. So the files come first. Everything runs on the same commit of `main`, after CI is green there. If `main` moves on in between, start again at step 1.

1. Make and sign the two files, then find the run and fetch them:

```bash
gh workflow run release-files.yml -R hodylabs/brainlocker --ref main
gh run list -R hodylabs/brainlocker --workflow release-files.yml --limit 1
gh run download RUN-ID -R hodylabs/brainlocker -n release-files -D release-files
```

2. Check that both files come from the commit you want to release, and publish. It is one command, so that nothing is published when a check fails. COMMIT has all 40 characters. `gh` makes a draft, adds the files and then publishes:

```bash
(for f in release-files/*; do
  gh attestation verify "$f" -R hodylabs/brainlocker --signer-workflow hodylabs/brainlocker/.github/workflows/release-files.yml --source-ref refs/heads/main --source-digest COMMIT || exit 1
done) &&
gh release create v0.9.0 release-files/* -R hodylabs/brainlocker --target COMMIT --title v0.9.0 --notes-file NOTES.md
```

3. Look at it as everybody can: `gh release verify v0.9.0 -R hodylabs/brainlocker` prints COMMIT. Do not make the tag yourself. `gh` makes it, at COMMIT.

The workflow cannot start from the published release, because that is too late for the files. It has no right to change the code, a tag or a release. A signature stays in a public log for good, also when no release follows.

## The releases before 0.6.0

The code of 0.2.0 to 0.5.1 is not in this repository, and neither are its tags. `npm run test:upgrade` needs them: it updates installs of those releases, and of 0.6.0, to the new code. 0.6.0 comes from this repository (`git fetch origin tag v0.6.0`). Tell it where a clone with the older tags is:

```bash
OLD_RELEASES=/path/to/the/old/clone npm run test:upgrade
```

Never fetch those tags or commits into a clone of this repository: one `git push --tags` would publish them. CI cannot run these tests and says so in its log, so run them before each release.

## What the rename script does

`node scripts/rename-upstream.mjs` rewrites every tracked text file and path. `--check` lists leftovers and fails (CI runs it).

- Every spelling of the old name becomes ours: `Second Brain`, `second-brain`, `SECOND_BRAIN`, `SecondBrain`, `secondbrain`, `second_brain`.
- Upstream's repo address and MCP Registry name become ours, so releases, raw files and update checks point at `hodylabs/brainlocker`.
- Left alone on purpose (`SKIP_FILES` and `KEEP` in the script):
  - `LICENSE`, `NOTICE`, `public/licenses.txt`, `CHANGELOG.md`, and the credits files.
  - The recall eval sets and two tests whose content is locked by a hash or needs the old words.
  - Upstream's wiki links, other repos, CLI package (`second-brain-cf-cli`) and Obsidian plugin.
  - The short `sb-` and `SB_` prefixes. They never match the script's pattern.

## If you run a changed version

You may change Brain Locker for your own use. If you pass a changed version on, the [license](../LICENSE) asks three things: say in it that you changed it, give the license, `NOTICE` and `LICENSE-UPSTREAM` with it, and leave the license check as it is. It also needs a name and a logo of its own. Point the **Source code** link in **Settings > General > About and source code** to your code: the address is in `public/credits.js`. Change it in `NOTICE` and `public/licenses.txt` too.

## Which code is ours

Upstream never touches these, so they never conflict in a sync. New features of ours go in a folder of their own beside them, not inside upstream's files.

| Area | Where |
| --- | --- |
| Merging under the project's name | `.github/workflows/merge.yml`, `scripts/ci/commit-identity.mjs` |
| Approvals | `src/approvals/`, `src/routes/approvals.ts`, `public/js/approvals.js` |
| Shared skills | `src/skills/` (its routes included) |
| Sign-in (OIDC) and sessions | `src/oidc/`, `src/lib/session.ts`, `src/oauth/policy.ts`, `src/oauth/sign-in-settings.ts`, `src/routes/sign-in.ts`. `src/routes/own-sign-in.ts` holds the rule that a token does not change how its own person signs in; `test/integration/own-sign-in.ts` has the list of routes, and a new one fails until it is on it. Sessions and AI apps of Google and of emailed codes are written so that 0.4.0 and older refuse them (`NEWER` in `src/lib/session.ts`, `NO_PASSKEY` in `src/lib/identity.ts`): those take every session that is not from a passkey for single sign-on. A new way in needs the same. `src/lib/sign-in-methods.ts` has the switches of passkeys, Google and single sign-on (rows in `sign_in_state`, no row is on), and `waysIn` and `ownerSurelyKeeps` in `src/lib/token-sign-in.ts` the one rule that the owner keeps a way in. A new way in gets its row in `METHOD_ROWS` |
| Google and single sign-on on one account | `user_identities` has one row of each kind for a person: `idx_user_identities_user` is on `(user_id, issuer = 'google')`. Both in one table, because 0.5.0 deletes a person's rows there when an admin removes the sign-in, and a second table would keep a door open. That version reads the first row by the index, which is single sign-on's. No two rows of a person have the same `created_at`, by which an AI app's grant names its link. What a business allows beside single sign-on: `src/lib/sso-rules.ts`. The attacks: `test/integration/two-sign-ins.test.ts` |
| Sign in with Google | `src/oidc/google.ts`, `src/oauth/ways.ts`. `public/google-g.png` is Google's own file, unchanged: `Theme=Light, Show text=No, Shape=Square, Platform=Android+Web@2x.png` from `signin-assets.zip` at [Google's branding guidelines](https://developers.google.com/identity/branding-guidelines), fetched 24 December 2026. They ask for that logo on the button, in its own colours and on white |
| The ways in beside one another | The order is in `src/oauth/ways.ts` and `public/js/auth.js`. `test/integration/ways-in-matrix.test.ts` has every way against every rule that ends one: a new way gets a column there |
| Failed sign-ins | `src/lib/refused-lately.ts`: one dead key on one route is answered from memory. Upstream pauses a whole address instead, good keys included, which would lock out an office. `src/lib/guesses.ts` slows many different short keys from one place. The rules are at its top: only a key short enough to be an `AUTH_TOKEN` somebody chose, never the owner where they were before, and one answer that says nothing. A new way in that takes a key somebody typed asks `guessedTooOften` first |
| Clickable links | `public/js/clickable-links.js`, under upstream's file name and storage key, but our own code: the link says what it opens, an address with a user name stays text, and no inline handler |
| Passkeys and emailed invites | `src/passkeys/`, `src/routes/passkeys.ts`, `public/js/passkeys.js`, `public/js/passkey-ceremony.js`, `public/js/passkey-page.js` |
| Email addresses as a way in | `src/email-codes/`. The rule is at the top of `address.ts`: every statement that writes `users.email` uses `setAddressSql`, and `test/unit/address-writers.test.ts` finds one that does not, also one a sync brings. What another address does to Google, single sign-on and the account sync is there too; the button is `askPersonEmail` in `public/js/people.js`. Codes by email: `codes.ts`, `src/routes/email-codes.ts` and `public/js/email-codes.js`. The list of what a session from a code may write is in `limits.ts`; whose things is `asMember` in `src/lib/identity.ts`, for an app connected with a code too; `test/integration/email-codes.test.ts` fails for a write route that is on neither side |
| A person's connected AI apps | `src/oauth/connected-apps.ts`, `src/routes/sign-in.ts`, `public/js/ai-apps.js` |
| Account sync (SCIM) | `src/scim/`, `src/routes/scim.ts`, `public/js/account-sync.js`, `public/js/directory-groups.js` |
| Notifications and webhooks | `src/notify/`, `src/routes/notifications.ts`, `src/routes/webhooks.ts`, `public/js/team-notices.js` |
| Lockers: opening and closing | `src/lib/lockers.ts`, `src/lockers/`, `src/routes/lockers.ts`, `public/js/lockers.js` |
| Teams: roles, sharing rules, deleting | `src/lib/team-policy.ts`, `src/teams/`, `src/routes/team-delete.ts`, `public/js/teams.js`, `public/js/team-admin.js` |
| Legal hold | `src/hold/`, `public/js/holds.js`. Every statement that deletes a note, its history, its links, a skill or an event has the condition of `src/hold/condition.ts` or a comment with the reason why not: `test/unit/hold-inventory.test.ts` finds them, also the ones a sync brings |
| Keeping notes for a set time | `src/retention/`, `public/js/retention.js`: `workspaces.retention_days`, a last step in the nightly cleanup, the trash reason `retention` (`trashManyStatements` takes `onlyIf`) and the notice `retention_set` |
| Merging lockers | `src/moves/`, with the drain in `src/teams/delete.ts`, `public/js/moves.js` |
| Erasing the name of a removed person | `src/people/erase.ts`, `public/js/people.js`. The number is a row `ERASED:<user id>` of `sign_in_state` |
| The page policy of the dashboard | `public/_headers`, `public/js/actions.js`: no inline script. New HTML uses `data-onclick="..."`, never `onclick`; `test/ui/page-policy.test.ts` finds what a merge brings back |
| The My Locker of removed people | `src/leavers/`, `public/js/leavers.js`, moved by the same claim and drain. `removeMember` keeps it (`src/leavers/kept.ts`) |
| Settings page and saved keys | `src/settings/`, `src/routes/settings.ts`, `public/js/settings-page.js`, `src/integrations/app-secret.ts` (connected apps' secrets) |
| Credential check | `src/secrets/` |
| Notes that may disagree | `src/contradictions/`, the table `note_clashes`, `close` in `src/capture/duplicate.ts` and `entry.ts`, the last part of `src/runtime/night.ts` |
| AI use and the daily AI limit | `src/lib/ai-budget.ts`, `src/routes/ai-usage.ts`, `public/js/ai-usage.js` |
| Help pages | `docs/help/*.md`, turned into `public/help/` by `scripts/build-help.mjs` (`npm run help:build`) |
| Updating a copy made by the button | `integrations/easy-update/`, `scripts/update-button.sh`, `scripts/update-copy.mjs`. A release must have the tag `v` plus `BRAINLOCKER_VERSION`, sit on `main` and be published on GitHub, or copies do not take it. People keep the workflow they pasted, so `scripts/update-copy.mjs` has to keep its place, its argument, the two `refs/brainlocker/` names and its `RESULT` values. `scripts/update-button.sh` has to keep its place, `get` and `save`, and `TAG`. The copy runs the one it has, so a mistake in it stops the button there for good: test it before a release. The workflow has to stay short, because Settings puts its text into an address of GitHub (a test holds the limit) |
| The files of a release | `.github/workflows/release-files.yml` makes and signs them, `scripts/build-sbom.mjs` writes the parts list from the lock file and `public/licenses.txt`. The command in `docs/help/updating.md` names the workflow, so it has to keep its place |
| Automatic updates | `src/routes/automatic-updates.ts`, `public/js/automatic-updates.js`. The workflow people pasted asks `GET /automatic-updates` and goes on only for the word `on`: keep both. A release goes online by itself 48 hours after a copy first saw it, so withdraw a bad one before that: mark it as a pre-release or delete it. A repair with the same major and minor number holds it back only while the repair itself waits |
| Git backup | `integrations/git-backup/`, `src/lib/export-tokens.ts`, `src/routes/export-tokens.ts` |
| The license of a company | `src/license/`. `state.ts` says whether one is needed and there, `freeze.ts` what waits without one: a new route that writes has to be named there or in `test/unit/license-routes.test.ts`. The public keys in `keys.ts` are the owner's: while they are empty, `scripts/ci/license-keys.mjs` stops the release files and every pull request to main |
| Who may do what | `src/lib/permissions.ts`: every route and MCP tool with what it needs. A new route goes there, `requireAdmin` and `allowed` look it up. `test/unit/permissions.test.ts` has the approved list of checks for a role or for the owner elsewhere |
| Roles beside admin | `ROLE_MAY` in `src/lib/permissions.ts`: what an Auditor and a People manager may do. `src/lib/identity.ts` puts the role in `orgRole`, only for a session from a passkey or single sign-on, and never while a family uses this (`FAMILY_SQL`); `role` stays `member` for them, so a check for `admin` never lets them in. In SQL, protect with `role = 'member'` and never with `<> 'admin'`: a role this version does not know has to be protected too. Giving and ending is `src/people/role.ts`, and who has one is `src/people/holders.ts`. What the log tells an Auditor is the list in `src/people/auditor.ts`: a new event or field is not shown to them until it is there. A read that hangs on a permission is answered again if the role ended meanwhile (`roleEnded` in `src/lib/identity.ts`). What a People manager does with people is `src/people/manager.ts`: a new action for them goes there, with the role, the session and the person asked again in the statement that writes. `users.never_signed_in` is set on every new account and ended by the triggers `first_sign_in_passkey` and `first_sign_in_link`; `last_used_at` and `email_confirmed_at` cover the other ways in |
| Keys for scripts | `src/lib/script-key-routes.ts` (what each key may call), `src/lib/script-keys.ts`, `src/routes/script-keys.ts` |

Everything else is upstream's file, some with our edits inside. The largest of those are `src/lib/team-admin.ts`, `src/routes/admin.ts`, `src/routes/integrations.ts`, `src/entries/import.ts`, `src/lib/identity.ts` and, in the dashboard, `public/js/i18n.js`, `public/index.html` and `public/js/team.js`. Expect sync conflicts there first. List every file we added with:

```bash
git diff --diff-filter=A --name-only upstream-renamed main
```

We decided not to move our files under one folder or to split upstream's large files: our code already sits in its own folders, and a move would rewrite a few hundred import lines for no change in behaviour.

## Edits made by hand

These are ours and will show up as conflicts if upstream touches the same lines.

| File | Change |
| --- | --- |
| `README.md` | Our own front page; the reference part is in `docs/reference.md`. When upstream changes the README, carry over only what is true for us |
| Logo files (`public/brand-*.png`, `public/icon.png`, `public/icon-transparent.svg`, `public/sb-mark-square.svg`, `installer/public/brain.png`, `installer/src-tauri/icons/*`, `assets/repo_banner.png`) | Our logo, under upstream's file names. The two lockups are narrower than upstream's, so their widths in `index.html`, `main.css` and `src/oauth/pages.ts` are ours too. Take ours if a sync conflicts |
| `public/index.html` footer | No "Star on GitHub" link, and `data-no-app-download` hides the desktop download button. Remove the attribute when we ship a desktop app |
| `public/credits.js`, `public/js/install-guide.js`, end of the settings block in `public/css/main.css` | About says it is our product, developed from Second Brain. One tap installs where the browser allows it. Settings spacing and framed text boxes |
| `public/js/whats-new.js` and its test | Deleted: it announced upstream's 4.0. The card's layout tests are in `test/ui/update-banner-layout.test.ts` |
| `public/css/board.css` | `.tile` resets the browser's button border and centring; `.seg button` does not wrap |
| `src/index.ts` | `@cloudflare/workers-oauth-provider` 1.x: every AI connection is bound to `https://<hostname>/mcp` (`mcpResource`), one provider per hostname. Moving a deployment to another hostname means connecting the tools again, and so does an upgrade for the odd tool that had bound itself to the bare hostname |
| `src/constants.ts`, `src/recall/keyword-rows.ts`, `src/recall/search.ts` | Search order: a query word in a note's title or opening counts three times (`LEAD_MATCH_WEIGHT`), and small words of a question ("goes", "into") are dropped (`QUERY_FRAME_WORDS`). The closest vector match takes the fifth place when keyword matches crowd it out (`src/ARCHITECTURE.md`, "the closest note's seat"). The question itself is searched by meaning, a place by meaning weighs more, and age less unless the question is about now ("meaning, words and age"; also `src/recall/query-profile.ts`, `math.ts`, `rrf.ts`). Changing it means recording and locking the recall baseline again (`npm run eval:recall -- prepare`, `export-cache`, `lock --d1 workerd`). The committed recordings come from `@huggingface/transformers` 4.3.0, and `prepare` refuses any other version, the one in `package.json` included: first run `npm install --no-save @huggingface/transformers@4.3.0` in a separate copy |
| `test/fixtures/explain-off-golden.json`, `recall-variant-arms.test.ts.snap`, `explain-recall`, `keyword-match-levels`, `recall-reranker`, `recall-root-quality-hidden-validation`, `distill-query`, `tokenize-frame` tests | Expected scores and order for the search change above. The hidden-validation gate names the one case whose first four notes are reordered; upstream allows none. `test/helpers/recall-benchmark-scoring.ts` ages the notes of its baseline as recall does |
| `src/recall/*.ts`, `src/memory/entry-columns.ts`, `src/db/init.ts`, `src/runtime/state.ts` | The newest text first when a question asks how things stand (`src/ARCHITECTURE.md`, "questions about now"). `entries.text_changed_at` with one trigger says when a text last changed. The first request waits for the schema check, so it never meets a database without the column. Changed expectations in tests are marked `MOVED` A search as of a past day takes the last other text up to that day from `entry_versions` (`textAtThenSql`). |
| `src/text/hashtags.ts` | A hex colour such as `#fd8d27` is text, not a tag |
| `src/mcp/handler.ts` | `createLegacyMcpHandler`: the same handler as before under its supported name. The new one needs every tool in `src/mcp/server.ts` rewritten for SDK v2; do that when upstream does, or when `agents` drops this |
| `LICENSE`, `LICENSE-UPSTREAM`, `NOTICE`, `COMMERCIAL-LICENSE.md`, `public/licenses.txt` | `LICENSE` is our own text, the Brain Locker License. `test/unit/licenses.test.ts` has its fingerprint, and `scripts/ci/license-texts.mjs` stops a release until the day of the release is in its line "Date of this text:". A later text counts only for the versions that come with it. Upstream's MIT text moved to `LICENSE-UPSTREAM`, unchanged. `public/licenses.txt` puts the notices of everything the dashboard serves in one file; `test/unit/licenses.test.ts` compares it with the originals. The npm packages at its end are written by `npm run licenses:build`: run it after every dependency change, `test/unit/licenses-bundle.test.ts` fails until you do |
| `CONTRIBUTING.md` | Ends with the rights a contributor gives us, the right to sell licenses included. Links to our page about running it offline |
| `test/unit/community-health-files.test.ts` | Expects our forms: no blank issues, one link for private security reports, the contributor terms, and no `FUNDING.yml` or `dependabot.yml` |
| `CHANGELOG.md` | Ours, from 0.2.0 on. Upstream's is linked |
| `src/oauth/pages.ts`, `src/oauth/authorize.ts`, `src/routes/sign-in.ts` | The token page for an AI tool says which tool asks and where it leads, as the confirm page does, and always has the sign-in headers. An address with a user name in it is refused everywhere |
| `src/oauth/register.ts`, `src/index.ts`, `src/oauth/authorize.ts`, `src/oauth/no-expiry-migration.ts` | Upstream's 4.2.5 has `src/lib/auth-rate-limit.ts` with a required binding and the table `oauth_registration_count`: do not take them over. Registering an AI app is limited here: 16 KB, 200 a day (one row in `sign_in_state`), and 7 days until an app nobody approved is forgotten. `approveTool` keeps the others, and the pass that makes old records permanent leaves an unapproved one alone. If the library ever stores an app with more than one KV `put`, `test/integration/register-limits.test.ts` fails |
| `src/lib/http.ts`, `src/lib/identity.ts`, `src/lib/tenancy.ts` | Of upstream's 4.2.6 only the refusal of the published example password is here, in our own form: `isExampleToken` in `src/lib/http.ts`, so do not take `src/lib/owner-password.ts` over. An empty `AUTH_TOKEN` and one that was replaced already opened nothing here (`owner_secrets`), and the owner's stored token stays apart from `AUTH_TOKEN`, so an owner's token reset still works. None of our releases from 0.2.0 on has `AUTH_TOKEN` in `.dev.vars.example`. The Kanban tab (`public/js/kanban.js`, `POST /loops/move`) is not taken. Of 4.2.7 two repairs are here: dates that do not exist (`src/when/timezone.ts`, ours also for a date with a time zone), and marking the sources of a digest by ID (`src/compression/digest.ts`, `src/memory/versions.ts`). Its Spanish texts are not, and not yet its change to `src/text/chunk.ts`: it moves the ranking of long notes, so it needs new recordings for `test/eval`. Of 4.2.8 five repairs are here, see the next row; its desktop app, its Kanban changes and its rewritten instruction files are not. `SB_VERSION` stays 4.2.5 until a whole sync |
| `src/memory/retracted.ts`, `src/compression/retire.ts`, `src/integrations/mirror.ts`, `src/when/timezone.ts`, `src/compression/digest.ts`, `integrations/codex-cli-hooks/` | Upstream's 4.2.8 repairs in our own form. **#496:** a digest or a waiting insight built on a memory that was forgotten or marked Wrong is hidden by one rule every reader asks (`hiddenRetractedSql`), without a write in the person's request. At night a hidden digest goes to the trash (reason `retracted`, at most 4) and its sources lose its mark in the same batch. Upstream does that in the request and keeps the digest under a tag `digest-retired`: do not take that tag over. A new reader of `entries` that shows notes to an AI app has to ask the rule. **#495:** the item map keeps an item whose note a person deleted, marked `removed`, and our reading of the trash and the log says whether it was a person: retention, a merge and the emptying of the trash are not. **#494:** a memory marked Wrong goes in no new digest. **#492 and #505:** `msFromOffsetIso` checks every date with a time zone. **#499:** the hooks installer follows `CODEX_HOME` |
| `src/index.ts` | After a request, `keepEarlierSpentCodes` (`src/passkeys/setup.ts`) writes the setup codes used before 0.3.0 down in KV too, once per install |
| `src/index.ts` | The hourly run reads what is due and what is switched on (`readAhead`) before push, and push leaves a few of the 50 outside requests for the notices, the activity log and the backup, so a sync and push that are busy every hour do not leave them without a turn |
| `src/memory/cleanup.ts` | Of the night's rows, 1,200 stay for notes past their locker's time when a locker has one, also when a removal or a locker's deletion uses or fails on the rest. When the read for a removal fails, the locker's deletion and those notes are read on their own, and the removal is read without them |
| `src/index.ts`, `src/memory/cleanup.ts` | The nightly maintenance is `runNight` (`src/runtime/night.ts`): the same jobs one after another, the clean-up first and digests last, with the place written down before each. The free plan can end a run at any point, and the hourly runs then go on from there, one part each, in every second hour before the sync. Their order and `job()` calls are no longer in `scheduled()`: a job upstream adds to the night belongs in `PARTS`. A part that did not get to its end takes on half as much the next time, so `runGraphPass`, `runStalenessPass`, `runNightlyCompression` and `runNightlyVectorizePending` take their number as a last argument, with upstream's constant as the default |
| `src/vectorize/batch.ts`, `src/memory/trash.ts`, `src/capture/lifecycle.ts`, `src/lib/team-admin.ts`, `src/memory/cleanup.ts`, `src/routes/admin.ts` | A run can end at any call. What goes for good has its vectors deleted or queued before its rows go, and the queue leaves those a live note still lists, but keeps them for an hour, because the write that takes them off the note may still be to come. An id that Vectorize does not show yet (a write takes a minute or two) is deleted and waits for the night in a `VECTORS_TO_DELETE:` row of `sign_in_state`, and every delete that fails is queued: nothing but `src/vectorize/batch.ts` calls `deleteEntryVectors`. A batch of a rebuild (`src/migration/embedding.ts`) writes down there what it replaces before it starts. In D1, because KV takes only 1,000 writes a day on the free plan. A removal's `member_removed` event is in the batch that ends it. `test/helpers/ended.ts` ends a run after every call in turn. At most 100 ids go in one `deleteByIds` (`VECTORIZE_DELETE_BY_IDS_BATCH`): Vectorize refuses more |
| `src/integrations/mirror.ts`, `framework.ts`, `notion.ts`, `calendar.ts`, `email.ts`, `src/routes/integrations.ts`, `src/capture/lifecycle.ts`, `src/memory/trash.ts` | Each item a sync has done is written down in the batch that writes its note (rows `SYNC:...` of `sign_in_state`), and the next sync puts them on the item map first. Upstream saves the map only at the end, so a run that ends before that adds its items again. The start of a sync counts as the turn of its connection. The log events of a sync's and a disconnect's deletes are in the batch that deletes (`trashedEventsStatement`), so `flushAudit` is gone The row also says when a note with sensitive data was saved, for a sync that could not save its count. |
| `src/capture/classify.ts`, `src/when/pass.ts`, `src/vectorize/pending.ts`, `src/insight/candidates.ts` | The nightly passes save as they go, after every few notes. Upstream saves once at the end, so a run that is ended before that does the same notes again every night. `candidates.ts` is mostly moved in by one level: compare it with `git diff -w`. The last place in `candidates.ts` is saved after the query for replaced notes, so a run that ends there asks it again. |
| `src/integrations/termynl.ts` (ours), `notion.ts`, `src/settings/secrets.ts` | termynl is a connected app with a sign-in (`signIn` in `framework.ts`, `POST /integrations/:provider/start`), and its refresh key works once: `renewAppSecret` lets one run at a time spend it, under a `RENEW:` row of `sign_in_state`. The sync loop of `notion.ts` is `runPageSync` and takes the app it works for, so a change upstream makes to that loop counts for both. The names in `src/constants.ts`, `src/recall/source-trust.ts`, `public/utils.js`, `public/js/board.js`, `integrations.js` and `i18n.js` have it beside Notion |
| `src/push/send.ts` | The mark that a run in this isolate holds the lease has an end time. Upstream uses a flag, and a run that is ended never clears it, so that isolate sends no more pushes. |
| `src/when/timezone.ts` | `zonedDateParts` answers for UTC, the default, without making an `Intl.DateTimeFormat`, which costs a new isolate 5 to 9 ms of CPU. |
| `src/compression/digest.ts`, `src/capture/entry.ts` | A digest and the marks on its sources are saved in one batch (`alongside` in `CaptureOptions`). Upstream marks them afterwards, so a run that ends in between sums the same notes up again. There is no second try per source any more: a batch that fails saves neither The version and the mark ask the same about the locker. |
| `src/integrations/framework.ts`, `notion.ts`, `calendar.ts`, `email.ts` beside it, `src/routes/integrations.ts` | A connected app's secret is encrypted in the database, not in its KV record. The record names its secret (`credentials.secretId`), and writing the record is the one switch. `updateIntegration` moves an old plain secret, never writes back an old copy that KV still shows (only the end of a sync writes when the database cannot say), and takes the record a sync began with, so its items never land in another account's. A sync whose last write was refused answers `ok: false` |
| `src/mcp/server.ts`, `src/routes/capture.ts` | `append` passes the error of the daily database limit on, so the answer names the limit |
| `public/index.html`, `public/css/tabler-icons.min.css`, `public/fonts/tabler-icons.woff2`, `public/_headers` | The icons come from here, not from jsdelivr, and the static pages have security headers. The Content-Security-Policy is in `public/_headers` (see "The page policy of the dashboard" above): scripts only from our own files, styles may still stand in the page |
| `public/css/look.css`, `public/css/main.css`, `public/fonts/` | The look is ours: our colours and fonts are in `main.css`, the layout in `look.css`, which is loaded last. Keep our values when a sync changes a colour, and put a new screen's look in `look.css` |
| `public/js/update-banner.js` | Leads the owner to Settings > General > Updates, everybody else to our help page on updating. Can ask again before the 12 hours are over |
| `src/config.ts`, `src/routes/config.ts`, `src/lib/team-admin.ts`, `src/routes/admin.ts`, `src/lib/admin-audit.ts`, `public/js/activity.js` | A changed setting is in the activity log. What is in the database has its line in the same batch (`adminEventStatement`). What is in KV has it first, and is not saved without it. `LOGGED_STRINGS` names the texts whose value may be shown. The sign-in settings take a session or `AUTH_TOKEN`, and ask for the role again right before the write |
| `src/routes/integrations.ts`, `src/routes/oauth-revoke.ts`, `src/settings/secrets.ts` | Connecting or redirecting an integration has its line first (`logFirst`) or in the batch of the secret. Taking access away tries the line and goes ahead without it: disconnecting an integration, every AI app, or every app approved with a token (`src/lib/token-sign-in.ts`). The answer then has `logged: false`. Disconnecting one app (`src/oauth/connected-apps.ts`) goes ahead too: without its row the answer has `mayReturn: true` |
| `src/routes/index.ts`, `src/lib/admin-audit.ts`, `public/index.html`, `public/css/main.css`, `public/js/i18n.js`, `public/js/activity.js` | Updates: one route, three activity events, the version, the update button and the switch in Settings > General > Updates, and their texts |
| `src/db/init.ts`, `db/schema.sql`, `src/routes/index.ts`, `src/lib/admin-audit.ts`, `src/routes/admin.ts`, `public/js/i18n.js`, `public/js/activity.js` | Shared skills: three tables with their indexes and triggers, one route handler, seven activity events with their texts. The team's activity leaves out what a person does with skills in My Locker (`own_skill_`) |
| `src/memory/trash.ts`, `versions.ts`, `validity.ts`, `cleanup.ts`, `src/capture/lifecycle.ts`, `src/capture/share.ts`, `src/graph/edges.ts`, `src/graph/pass.ts`, `src/insight/weekly.ts`, `src/entries/import.ts`, `src/integrations/mirror.ts`, `src/lib/team-admin.ts`, `src/mcp/server.ts`, `src/routes/entries.ts`, `graph.ts`, `integrations.ts` | Legal hold: the condition in every deleting statement, and the answer `on_hold` where one was refused |
| `public/js/i18n.js`, `api.js`, `home.js`, `memory-crud.js`, `team.js`, `integrations.js` | Legal hold: a delete, move or removal that answers `on_hold` shows our sentence in the person's language (`heldBack()` in `i18n.js`) |
| `src/routes/*.ts`, `src/lib/team-admin.ts`, `src/approvals/requests.ts`, `src/backup/`, `src/projects/registry.ts`, `src/memory/actions.ts`, `public/js/i18n.js` | Refusals carry a `code`. `I18N_REFUSED` holds the Italian sentence for each, and `public/js/server-words.js` puts it in place of the Worker's. A new refusal needs a code and a sentence: `test/ui/server-words.test.ts` says which is missing |
| `src/lib/actors.ts`, `src/memory/history*.ts`, `src/memory/trash-list.ts`, `src/graph/types.ts` | Beside the names "Owner" and "Former member" goes a mark (`actor_kind`), so the dashboard can use its own words |
| `public/js/toast.js`, `recall.js`, `memory-crud.js`, `nav.js`, `public/css/trash.css` | Warnings wait for each other, a message stays clear of an open question, and a request that Cloudflare ended is said by `public/js/cloudflare-ended.js` |
| `src/index.ts`, `src/db/init.ts` | A schema pass that fails is answered with `503` and `database_not_ready`. Upstream lets the error through, and a person then sees an error page of Cloudflare |
| `src/memory/validity.ts`, `src/mcp/server.ts`, `src/routes/capture.ts`, `AI_Instructions/` | A day, month or year given as an end, and earlier than the start of a fact that began within it, means its last moment, or now. Upstream refuses it |
| `integrations/claude-code-hooks/README.md` | Six sentences punctuated our way. The two lines that quote a hook's output are upstream's |
| `src/recall/render.ts` | One shared date formatter: making one for each date costs CPU |
| `src/recall/search.ts` | A note's own text counts as found only among the `RECALL_DEEP_POOL_SIZE` closest pieces. That matters only inside a tag or project, where every piece is read |
| `installer/src-tauri/Cargo.toml`, `installer/src-tauri/src/app_menus.rs` | Our license and copyright |
| `src/integrations/email.ts` | `extractEmail` is exported, so a test can run the real mail parser, and a sender without an address is written without `<>` |
| `package.json` | Our version and license. The `deploy:worker`, `deploy:app`, `deploy:all` and `deploy:tag` commands are gone: they raised upstream's number or pushed a desktop release. `scripts/release.mjs` itself is upstream's. Newest versions of everything except `miniflare` (5 is a rewrite of the smoke test's options). In a sync keep our versions, add any dependency upstream added, and run `npm install` |
| `server.json` | Our site and version; upstream's icon and repository id removed |
| `.github/FUNDING.yml`, `funding.json` | Deleted. They collect money for upstream |
| `.github/workflows/ci.yml` | Runs the rename check, and the check on the names our commits carry (`identity`); a run started by `merge.yml` leaves out `eval-full`; the test job's time limit is 30 minutes (upstream: 15), and only that job may write to pull requests; third-party actions are pinned to a commit |
| `.github/workflows/installer-release.yml`, `mcp-registry-publish.yml`, `release-tag.yml` | A tag builds and publishes nothing unless the repository variable `PUBLISH_DESKTOP_APP` is `true` (`test/unit/release-workflows-gated.test.ts`); third-party actions are pinned |
| `.github/dependabot.yml` | Deleted. The Deploy to Cloudflare button copies it, and people then get weekly pull requests in their own copy. Look for updates ourselves before each release: `npm outdated` here and in `installer/`, `cargo update --dry-run` in `installer/src-tauri/`, and the pinned actions in `.github/workflows/`. Security updates are a setting on GitHub and need no file |
| `.github/ISSUE_TEMPLATE/`, `.github/pull_request_template.md`, `CODE_OF_CONDUCT.md` | The forms warn that everybody can read them, and security problems go to a private report. No desktop app in the forms. The template lists the rename and smoke checks and names the contributor terms. The code of conduct is short and links to the full one |
| `.mcp.json`, `.codex/`, `.github/hooks/`, `.ratchet/` | Deleted: upstream's personal developer files |
| `scripts/seed-test-brain.mjs`, `scripts/brief-preview.mjs` | Deleted: nothing uses them. A comment in `src/routes/admin.ts` no longer names one |
| `installer/README.md` | Says the app is not released; signing, updater key and release text match our setup |
| `scripts/ux-harness/screenshots.ts` | Screenshots go to the ignored `docs/superpowers/` |
| `public/js/daily-limit-banner.js`, `public/css/main.css`, `public/css/history.css` | Comments only |
| `test/unit/cli-package-name.test.ts` | The deleted workflow is out of its list |
| `scripts/connect-ai-clients.ps1` | Reads the exit code of `mcp get`, so a missing server is registered (upstream's check always skipped it) |
| `scripts/ux-harness/dev-server.ts` | The request keeps its port, and each cookie its own header: passkeys check the exact address, and signing in sets two cookies |
| `scripts/smoke/worker-smoke.mjs` | Masks the clock time in history answers, so the base and head runs cannot differ by a minute |
| `.github/workflows/second-brain-sync.yaml` | Deleted: it installs upstream's command line tool |
| `test/integration/oidc-sign-in.test.ts` | `PAGE_BEFORE` is the hash of our token page. Recompute it when upstream changes that page |

## Search and ranking models

We replaced upstream's two BAAI models. Both of ours run through the Workers AI binding and fit the free plan.

| Job | Model | Why these numbers |
| --- | --- | --- |
| Search | `@cf/google/embeddinggemma-2`, 512 numbers per vector | 256, 512 and 768 scored the same on our benchmark. Queries and documents get different prompts, so `embed` needs to be told which one it is given |
| Ranking | `@cf/openai/gpt-oss-20b`, 12 passages of 300 characters | Half a second and about 22 neurons a call when every passage is full. Most calls carry 10, about 19. The benchmark's shorter notes average 14. 25 passages of 400 characters cost 47 neurons and sometimes passed the 1.5 s a recall may wait |

Scores from the new search model sit higher and closer together, so the similarity settings in `src/config.ts` moved with it. They were matched on the same pairs of texts, old model against new, not copied. An install that sets its own `EMBEDDING_MODEL` must set `EMBEDDING_DIM` and those settings too.

### Recording the search benchmark

`npm run eval:recall` replays saved answers and needs no account. Recording new ones for these hosted models does, and spends neurons:

1. In `test/eval/workers-ai/`, put `EVAL_AI_KEY=<random text>` in `.dev.vars` (ignored by git) and run `npx wrangler dev`. Never deploy it.
2. Set `EVAL_AI_URL=http://127.0.0.1:8787/` and the same `EVAL_AI_KEY`, then run `npm run eval:recall -- prepare --variant baseline --max-neurons 25000`. The limit is 4,000 unless you raise it, and it is checked before the first call against a worst-case estimate: 24,456 neurons for the whole core set. Recording it really spent 7,381 on 2026-12-23 (81 for search, 7,300 for ranking), most of a day's free allowance. Then run `prepare` once each for `--variant like`, `dense-only` and `keyword-only`, which adds a handful of search calls the full test run needs. The 19 ranking answers and one search vector that 0.3.3 needed anew were recorded just after midnight UTC and carry the date of the rest, 2026-12-23: a set with two dates is refused. The set of 2026-12-24 is a whole new one. When the order of equal keyword matches changed, 45 ranking answers were recorded anew just after midnight UTC on 2026-12-25. They carry its date too and cost 639 neurons. For one question (`q-para-421`) the ranking model used up its 400 tokens twice without an answer; it was asked again until it gave one. In the app such a search keeps its own order.
3. `npm run eval:recall -- export-cache`, then `npm run eval:recall -- lock --d1 workerd`.

Use only the synthetic sets, never real notes. The ranking model does not answer the same way twice, and the search model's numbers also vary slightly between recordings, so a second recording gives slightly different numbers: compare two before believing a small gain. With the same two variables set, `npx vitest run test/eval/legacy-rerank.test.ts test/eval/local-ai.smoke.test.ts` also runs two checks against the real ranking model.

### Moving an install to a new index

An index cannot change size, and the Worker reads one index at a time. So search by meaning is empty right after the switch and fills up as memories are embedded again; keyword search covers the gap. The steps are in [Updating](help/updating.md#rebuild-the-search-index).

To go back: create a new, empty index at the old size (384, with the `workspace_id` metadata index), deploy the previous version bound to it, check that no stored `EMBEDDING_MODEL`, `EMBEDDING_DIM` or duplicate limit still names the new model (`GET /config`, then `DELETE /config/<name>`), then run `POST /migration/reset` and `POST /migration/reembed` there. Do not bind the old, still filled index again. Each memory's list of vector ids now describes the new index, and embedding again writes new ids, so nothing lists the old index's vectors any more: a later edit, delete or purge would not remove them, and the text they carry would stay. Delete the old index instead once you no longer need it.

## No upgrade path from an upstream install

Brain Locker starts fresh. A machine or Worker that ran upstream's product under the old name is not migrated: environment variables (`SECOND_BRAIN_*`), the config and cache folders, hook registrations, instruction blocks, git-backup ownership markers, and the label that derives the webhook sealing key all changed name. Set up Brain Locker as a new install and uninstall upstream's hooks first.

## Known gaps

- **Desktop app.** `installer/` is renamed but not shipped. Its updater still carries upstream's signing key, so it cannot install anything from our releases until we add our own keys. The installer-release, registry-publish and release-tag workflows only start from an `installer-v*` tag or by hand. On a tag they do nothing unless the repository variable `PUBLISH_DESKTOP_APP` is `true`: do not set it until we have our own signing keys and registry name. Before the app is released, its bundle must also carry the license notices: the dashboard files inside it bring `licenses.txt`, but nothing yet names the app's own Rust and npm packages and icons.
- **CLI.** Our fork is not public yet, and not on npm. It reads `~/.config/brainlocker`, the folder our hooks write. The desktop installer still names upstream's npm package (`second-brain-cf-cli`), whose CLI reads `~/.config/second-brain`. Change the installer to ours only after `brainlocker-cli` is published: an unpublished name in an `npm install -g` is a name someone else could register.
- **Docs.** The help pages are English only. Upstream's wiki is not linked anywhere: a merge that brings a wiki link back fails `test/unit/help-pages.test.ts`, so point it at `docs/help/`.
