# Reference

The details behind Brain Locker, for people who run it, write scripts for it or work on the code. For everyday use, start with the [help pages](help/index.md).

- **Run it:** [Deploy from the command line](#deploy-from-the-command-line) · [The locker index](#the-locker-index) · [Update a copy made by the button](#update-a-copy-made-by-the-button) · [Secrets](#secrets) · [Settings](#settings) · [Sign-in](#sign-in) · [Email](#email) · [Account sync (SCIM)](#account-sync-scim) · [Logs and SIEM](#logs-and-siem)
- **Use the API:** [Who may call it](#who-may-call-it) · [Notes](#notes) · [Lockers and teams](#lockers-and-teams) · [Reviewed notes](#reviewed-notes) · [Skills](#skills) · [Webhooks](#webhooks) · [Connected apps](#connected-apps) · [Export and import](#export-and-import) · [Scheduled backup](#scheduled-backup) · [Rebuild search](#rebuild-search)
- **Work on the code:** [Run it offline](#run-it-offline)
- **For AI apps:** [Memory tools](#memory-tools) · [Projects](#projects) · [Prompt Capsules](#prompt-capsules)

## Words

The API and the MCP tools use older words than the screens:

| On the screen | In the API |
| --- | --- |
| Note | Memory, or entry |
| My Locker | `workspace` is `personal` |
| Team Lockers, Company Locker | `workspace` is `company`, and `team` is the ID of one of them |
| Text that is not indexed yet | "Pending" |

The person who made the first passkey is the **owner**. An **admin** looks after people and settings. Every admin right below is also the owner's.

## Deploy from the command line

You need a Cloudflare account and Node.js 22.19 or newer.

```bash
npm install
npm run vectors:create
openssl rand -base64 32
npx wrangler secret put SETUP_CODE
npm run deploy
```

[Getting started](help/getting-started.md) explains each line and the first sign-in. Brain Locker uses one Worker, a D1 database, a Vectorize index (512 numbers per vector, cosine), a KV namespace and Workers AI. The names are in [`wrangler.jsonc`](../wrangler.jsonc). It makes and updates its database tables by itself. To keep the database in the EU or the US, [choose that before the first deploy](help/getting-started.md#keep-the-database-in-the-eu-or-the-us).

To check a deployment, use a [script key](help/script-keys.md) that may add notes:

```bash
curl -X POST https://YOUR-ADDRESS/capture \
  -H "Authorization: Bearer YOUR-KEY" \
  -H "Content-Type: application/json" \
  -d '{"content":"Brain Locker is working","source":"test"}'
```

The answer looks like this. A script should read it as JSON, not search it as text, because of the spaces and line breaks:

```json
{
  "ok": true,
  "id": "0b0e7c1e-5d0f-4a55-9f0e-2f6c1f0f7a11",
  "tags": [],
  "held": null
}
```

`GET /health` shows the version and whether the search index is there and has the right size. `admin` says whether whoever asks is an admin: it is only a hint for a screen, and every request checks that right again.

## The locker index

Search by meaning asks Vectorize only for notes in lockers you can open. For that the search index needs a "metadata index" on `workspace_id`.

`npm run deploy` takes care of it, and so does the Deploy to Cloudflare button, which runs the same command. It makes what is missing and never changes or empties an index that is there. The last lines before the upload say what it found:

- **`ready`**: nothing to do.
- **`could not be checked or finished`**: the reason follows, and the deploy went on. After the button this is probably a missing permission: Cloudflare does not list Vectorize among those it gives its build token. In Cloudflare, open **My Profile > API Tokens**, edit the token the build uses, add **Account > Vectorize > Edit**, and run the build again before you save notes.
- **`has notes in it but no locker index`**: it was left alone, because notes that were indexed before are **not found by meaning** until they are embedded again.

Without it everything works, and you still only get your own results, but search looks at the whole index. When several people save a lot, notes of others can push yours out of the closest matches. `GET /health` then shows `"supported": false` under `vectorize.workspaceFilter`, once a search has run into it.

To add it when you already have notes, use the `index_name` from your `wrangler.jsonc`:

```bash
npx wrangler vectorize create-metadata-index YOUR-INDEX --propertyName=workspace_id --type=string
npx wrangler vectorize list-metadata-index YOUR-INDEX
```

The first line only puts a job in a queue. Wait until the second one lists `workspace_id`, then [rebuild search](#rebuild-search) right away.

## Update a copy made by the button

The button copies the code into a repository of your own. Cloudflare deploys every change on its main branch, but does not bring in new versions. On GitHub, the short way is **Settings > General > Updates**: add the update button once, then press **Update now**. See [Updating](help/updating.md#if-you-used-the-deploy-to-cloudflare-button).

On GitLab, or if you like a terminal better, do the same with commands. You need git and Node.js 22.19 or newer. Download a backup first, in **Settings > Backup > Download everything**. Then, in a folder with your copy (`git clone`), with the number of the [newest release](https://github.com/hodylabs/brainlocker/releases) in the first line:

```bash
TAG=v0.9.0
git fetch --no-tags https://github.com/hodylabs/brainlocker.git "+refs/tags/$TAG:refs/brainlocker/release" +refs/heads/main:refs/brainlocker/main &&
RELEASE=$(git rev-parse --verify "refs/brainlocker/release^{commit}") &&
git merge-base --is-ancestor "$RELEASE" refs/brainlocker/main &&
git update-ref refs/brainlocker/release "$RELEASE" &&
git show "$RELEASE:scripts/update-copy.mjs" > ../update-copy.mjs &&
node ../update-copy.mjs "$TAG"
```

If it stops without a word after the fetch, the release is not part of our main branch: do not use it.

It makes one commit and says what changed. Read that, then run `git push`. To drop the commit instead: `git reset --hard HEAD~1`.

What it does, in both ways:

- It replaces our files with those of the release. It knows a file is ours because our history has the same content, so it needs no shared history with your copy. Our history starts anew with 0.6.0, so the first update from an older version names more than 150 files that you did not change.
- Files you added stay. If you changed a file of ours, the new version replaces it, and one you deleted comes back: the text names both. On GitHub you then get a proposal to look at instead of a change on your main branch.
- In `wrangler.jsonc`, your names, IDs, own variables and own settings stay. New settings and new resources of the release are added. Cloudflare can make most kinds of resources by itself on the next deploy; the release notes say when you have to do something. If anything has to change there, the comments in that file are lost.
- Files in `.github/workflows/` stay as they are, because GitHub does not let an update change them. The button brings none of ours into your copy.
- The workflow on GitHub is short: it asks whether automatic updates are on, checks the box about the backup, and then runs `scripts/update-button.sh` as it is in your copy. A release that is not in your copy yet cannot change that script, so it cannot shorten its own wait. If that script ever fails, use the commands above.
- It stops without a change when the release is not part of our main branch, when the version in the release is not the one in its tag, or when it is not newer than yours. The first is checked before anything of the release runs.

With [automatic updates](help/updating.md#automatic-updates), the workflow also runs once a day. It first asks `GET /automatic-updates`, which is open to anybody and answers only `on` or `off`. The first question of a day is written down, whoever asks. The owner reads and changes the switch with `GET /automatic-updates/status` and `POST /automatic-updates/switch` `{ "on": true }`. `POST /automatic-updates/copy` `{ "copy": "OWNER/REPO", "added": true }` keeps the name of your copy for the links in Settings. Your Worker never sends a request there. It takes the newest release that your copy first saw at least 48 hours ago, with the same commit. While 0.2.2 waits, it does not take 0.2.1 either. What it saw is in your copy under `refs/brainlocker/seen`, which is not a branch: `git fetch origin refs/brainlocker/seen && git show -s FETCH_HEAD` shows it. There is no token for GitHub or Cloudflare in Brain Locker.

What you trust: whoever controls the `hodylabs/brainlocker` repository. These checks catch a mistaken or stray release. They do not protect you from someone who can change our main branch and publish releases. An update runs code from the release in your repository, and then your Worker runs it with your notes.

## Secrets

Set one with `npx wrangler secret put NAME`. None is needed to deploy, but without `SETUP_CODE` nobody can make the first passkey.

| Name | What it is for |
| --- | --- |
| `SETUP_CODE` | A one-time code of at least 32 characters. It makes a passkey for the owner at `/setup`. A used code opens nothing, so you can leave it there. See [Sign-in](#sign-in) |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Single sign-on. You can also save these in **Settings > Sign-in > Single sign-on** |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | [Sign in with Google](help/signing-in.md#sign-in-with-google). You can also save these in **Settings > Sign-in > Sign in with Google** |
| `RESEND_API_KEY`, `SMTP2GO_API_KEY` | Email. You can also save these in **Settings > Notifications > Email settings** |
| `SENTRY_DSN` | Optional. The address (DSN) of your own Sentry project, for error reports. A report says which kind of error happened and where in the code, never what a note, a search or a key says. Errors in the scheduled jobs and in the tools an AI app uses are reported too. A request that Brain Locker answers itself with an error 500 is not reported. The owner can also save it from the dashboard |
| `NOTIFY_KEY` | Optional. Encrypts webhook addresses instead of the key Brain Locker makes itself. If you change it, webhooks added under it must be added again |
| `ALLOWED_NETWORKS` | Only as a way back in: `off` stops the list of [allowed networks](#allowed-networks). Delete it afterwards. No other value does anything |
| `AUTH_TOKEN` | Only for an install where people sign in with tokens: see [Tokens](#tokens) |

A Cloudflare secret always wins over a value saved in Settings. The page then says **Set in Cloudflare**.

Values saved in Settings are encrypted in the database with a key kept in KV. They are never in an export and never shown again. If that key is lost, the owner chooses **Reset saved keys** in **Settings > Sign-in** and enters the values again. The key that signs notifications is among them and is then made anew, so everybody turns notifications off and on again on each device.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /settings/secrets` | Which values are set, and where. Never a secret | Admin |
| `PUT /settings/secrets/NAME` `{ "value": "..." }` | Save one | Owner |
| `DELETE /settings/secrets/NAME` | Clear one. For the `OIDC_` values this ends the single sign-on sessions, for the `GOOGLE_` values those of Google | Owner |
| `POST /settings/sso/test`, `POST /settings/email/test` | Try what is saved | Owner |

## Settings

Most of these have a switch in **Settings**. The API can change all of them:

- `GET /config`: the settings in use (`config`), the ones you changed (`overrides`) and the `defaults`. Everyone who can sign in may read them, so never put a secret here.
- `PATCH /config` with, for example, `{ "TIMEZONE": "Europe/Rome" }`: change some. Admin only. A value that cannot be right is refused with `400`, nothing in the request is saved, and `error` says what is allowed. Each setting that changes is in the activity log as `setting_changed`, with `name`, `old` and `new`; for `PUSH_CONTACT`, `DASHBOARD_URL` and `EMAIL_FROM` with `name` alone. If that cannot be written, the answer is `503` and nothing is saved. When saving `REQUIRE_SSO`, `MAX_SIGN_IN_AGE_DAYS` or `APPROVALS_WITHOUT_SSO` fails after that, a second entry has `save failed` as `new`. It says nothing about the value in use.
- `DELETE /config/NAME`: back to the default. Admin only.

| Name | Default | What it does |
| --- | --- | --- |
| `LOCKER_WORDS` | `work` | Who uses this: `family` says Shared Lockers and Family Locker, and never needs [a license](#the-license-of-a-company). Only the owner can change it. While somebody is an Auditor or People manager, `family` gets `409`, code `roles_held`, with their names in `people`. While something for companies is on, a company that chooses `family` gets `409`, code `company_settings_on`, with what is on in `on`. Turning on something for companies saves `work`, and is refused with `409`, code `family_not_company`, while it is `family` |
| `TEAM_DEFAULT_WORKSPACE` | `personal` | Where new notes go for someone who chose nothing. `company` shares them. No other value is taken: it is the kind of locker, not the ID of one |
| `TIMEZONE` | `UTC` | The time zone for dates without a time |
| `TRASH_RETENTION_DAYS` | `14` | How long a deleted note waits, 1 to 365 |
| `VERSION_KEEP` | `20` | Earlier versions kept for each note, 5 to 500. In [Family Controls](#family-controls), a child's notes in My Locker keep them all, except notes a connected app syncs |
| `AI_DAILY_LIMIT` | `on` | Hold back AI use near the daily number below: see [AI limit and costs](help/ai-limit-and-costs.md) |
| `AI_DAILY_LIMIT_NEURONS` | `8000` | That number. `0` is no limit |
| `SECRET_CHECK` | `on` | Refuse text with a password or key in it: see [the credential check](#the-credential-check) |
| `AUTO_REWRITE_SIMILAR` | `off` | `on` lets a model merge, replace or close older notes when a similar one is saved. It can mix up notes about different things |
| `NOTICE_CONTRADICTIONS` | `off` | `on` names an older, very close note when a new one is saved, and lists pairs that may disagree on Home: see [Notes that may disagree](#notes-that-may-disagree) |
| `TEAM_INSIGHTS` | `off` | Weekly insights over the shared lockers too. With several, each week serves one |
| `EMAIL_PROVIDER` | `off` | `resend`, `smtp2go` or `cloudflare` |
| `EMAIL_FROM` | empty | The sender, on a domain you verified with that provider |
| `DASHBOARD_URL` | empty | The address used for links in notices. Empty: the address where someone last turned browser notifications on |
| `REQUIRE_SSO` | `off` | Only single sign-on counts. Passkeys and Google stop working |
| `MAX_SIGN_IN_AGE_DAYS` | `0` | Connected AI apps must sign in again after this many days, 1 to 365. `0` is never |
| `APPROVALS_WITHOUT_SSO` | `off` | Let tokens approve notes. Works only while token sign-in is on and no `OIDC_` value is set. An AI app that holds an approver's token could then approve |
| `TOKEN_SIGN_IN` | `on` | Whether tokens sign anybody in. A new install that starts with a `SETUP_CODE`, or without an `AUTH_TOKEN`, has it `off`. Changed as the four below |
| `PASSKEY_SIGN_IN`, `GOOGLE_SIGN_IN`, `SSO_SIGN_IN` | `on` | Whether that way signs anybody in: see [the switches](#the-switches-of-the-ways-in) |
| `ADMINS_CHANGE_SIGN_IN` | `off` | Whether admins may move those three, `TOKEN_SIGN_IN` and codes by email. Only the owner can change it |

The other names in `defaults` tune search and the choice of AI models. [`src/config.ts`](../src/config.ts) explains each one. For a model only the form of the name is checked, like `@cf/openai/gpt-oss-120b`, not whether Cloudflare has it. If you change `EMBEDDING_MODEL`, `EMBEDDING_DIM` must match it and the index, and search must be [rebuilt](#rebuild-search).

The shared lockers are opened and closed with [`POST /lockers/switch`](#lockers-and-teams), not here.

### Notes that may disagree

Off by default (`NOTICE_CONTRADICTIONS`, or the switch in **Settings > Data and retention > AI use**). It changes no note by itself.

- **On saving.** If a current note in the same locker has a closeness of 0.85 or more, the answer names the closest one. `remember` says so in its text, `POST /capture` in `close_note` (`id`, `text`, `created_at`). No model is asked. A script key that can only save is not told.
- **At night.** Each such pair waits for the night. A model gets up to 20 pairs, one question each. A pair counts only if the model quotes different words from each note that are really there. Nothing else the model writes is stored or shown. It reads the first 2,000 characters of each note, as they are written in JSON. With the default model it takes about 13 AI units a pair, 50 with two long notes in English, and 316 with the densest text we could make. It waits when 70% of the daily limit is used, or 10% by this check alone, and can go past that by one pair. An answer that cannot be read is asked for again, three nights in a row at most.
- **On Home.** `GET /brief` has `contradictions` (`total`, and two `items` with `id`, `version`, `older` and `newer`). It shows a pair only to somebody who may change both notes now. In a shared locker that is an admin or the author of both, as far as the locker's own rules allow it. The access log names the shared notes that Home showed.
- **The answer.** `POST /contradictions/answer` `{ "id": 1, "answer": "newer", "version": "..." }`, signed in or with a token, not with a script key. `newer` gives the older note an end date, the day the newer one starts. `older` marks the newer one as deprecated. Both are taken back with `POST /undo` on the note in `retired`. `both` changes no note and the pair is never asked about again, `ask_again` takes that back and needs no `version`. `version` is the one that came with the pair you read. If a note has changed since, the answer is `409` with the code `changed`, nothing is done, and `pair` has both notes as they are now, with their `version`. Without `pair`, there is nothing to decide any more, or it is not yours to decide.

Left out: held notes, ended or deprecated ones, notes that wait for an approver, digests and insights, prompt capsules, two notes with different projects, and closed lockers. Imports, connected apps that sync, and edits do not start a check. A pair that was edited after the check is asked about again. A new pair waits 30 days at most.

What we measured on 2026-12-24 with the default models, on made-up notes only: of 30 pairs written to disagree, 26 were recognised and 23 were also close enough to be asked about. Of 40 pairs that are similar but agree, none was listed. Among 1,423 everyday notes 28 pairs were close enough, 2 were listed, and neither really disagreed. The question was tuned on 1,000 of those notes, not on the pairs.

### The license of a company

A company where 5 or more people can sign in needs a license. Everybody who can sign in counts, also somebody invited who has not come yet. A family and a company with fewer people need none, whatever they use.

- **Who it is:** "Used by" in **Settings > Lockers** (`LOCKER_WORDS`). While nobody has chosen, a feature for companies that is on counts as "a company".
- **For 30 days without one** everything works. These days come once for each deployment, from the first day a license was needed, and once more after a license has ended.
- **After that these wait**, with `403` and the code `license_needed`: adding people, and turning on something for companies. While nobody has chosen who uses this, the code is `who_uses_this`.
  - `POST /team/members`, `POST /team/members/let-in`, and `POST /team/members/suspend` when it restores somebody who was never in.
  - `POST /team/members/role` for an Auditor or People manager, `POST /settings/scim` while account sync is off, `PUT /settings/scim/groups/:id`, `POST /settings/scim/groups/confirm`, `POST /siem/streams`, `PATCH /siem/streams/ID` for one that is off, `PUT /networks` and `POST /leavers/settings` when they turn it on, the first rule with `PUT /app-rules`, a new or shorter time with `POST /retention`, and the first set-up of single sign-on with `PUT /settings/secrets/*`. Changing, repairing and turning off what is on goes on: a new token for account sync, a new secret for single sign-on, and a new key for a log stream. For that last one `POST /siem/streams` with the same kind and address as a stream that is on replaces its key and adds none. If two could be meant and their saved addresses can no longer be read, it changes nothing: `409`, code `which_stream`. Remove the old one first.
- **New people from a directory** come in all the same while they have to wait, so the sync goes on without errors. They are suspended, and the directory reads `active: false`. `GET /team/members` marks them with `waitsForLicense`. A license alone lets nobody in: `POST /team/members/let-in` does, or the directory when it next sends `active: true`.
- **A family** cannot turn on something for companies: `409`, code `family_not_company`. If nobody has chosen, turning it on writes down that a company uses this. Choosing a family while something for companies is on gets `409`, code `company_settings_on`, with the list in `on`.
- **Never held up:** signing in, reading, writing, searching, AI apps, export, backup, updates, letting back in who was there before, legal holds, and everything that takes access away. If the state cannot be read, nothing waits.
- **A license is for one deployment**, which has a random ID in its database. It stays the same with a new domain or version. A new database has a new one, and needs a new license: write to licensing@brainlocker.dev. No export and no backup has the ID or the license in it.
- **It is checked here**, with public keys that come with the app (`src/license/keys.ts`). The app asks nobody about it and sends nothing, unless **Renew by itself** is on.
- **Renew by itself** is off until the owner or an admin turns it on. Then the nightly run sends the license text to `https://buy.brainlocker.dev/api/renew`, once a night from 14 days before the end of a yearly license until 30 days after, and enters the next one (`src/license/renew.ts`). The address is no setting.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /license` | `state` (`not_needed`, `licensed`, `reminder`, `frozen`), `usedBy` (`family`, `company`, `unsaid`), and for a company `people`, `freeBelow`, `daysLeft`, `clockWrong`, `license`, `deployment`, the ID, and `renew`: `null` while **Renew by itself** is off, else `result` (`on` before it asked, `none`, `renewed`, `failed`) and `at`, when it last asked, or with `on` when it was turned on. While `frozen` also `waits`: the routes that may refuse something new now | Owner and admins |
| `PUT /license` `{ "license": "BL1...." }` | Enter one. With `"check": true` it answers what the license says and saves nothing. Refused with `license_unreadable`, `license_newer`, `license_ended` or `license_elsewhere` (it is for another deployment: `for` and `here` are the two IDs) | Owner and admins |
| `PUT /license` `{ "renew": true }` | Turn **Renew by itself** on, or off with `false`. `"logged": false` in the answer: it is off, but the activity log could not be written | Owner and admins |

### The credential check

Brain Locker refuses text with a private key block, a key or token from AWS, GitHub, GitLab, Slack, Anthropic, OpenAI, Google or Stripe, or a password in a web address. The answer is `Not saved: this looks like it contains ...`, with status 422 in the API. It names the kind, never the value.

- **It knows these formats only.** Any other password or key is saved like normal text.
- **It looks at** notes, tags, project names, names of people and teams, imports, synced items, sharing, undo and restore.
- **In an import or a sync**, an item with a key is skipped and the rest goes on. An email that was skipped is not looked at again.
- **Older notes** that already hold a key keep working. They cannot be shared until it is taken out.

### The sensitive data check

Off until the owner sets `SENSITIVE_CHECK` to `warn` or `block`. It looks at text that goes into a **shared locker**: notes, tags, projects, skills and the reason for refusing one, shares, approvals, undo, restore, imports and synced items. My Locker is never checked. A change to a note counts only for a number that the note does not have yet.

- **It knows four kinds:** payment card numbers (`payment_card`), US Social Security numbers (`us_ssn`), IBANs (`iban`) and Italian codici fiscali (`codice_fiscale`). Each has to pass its own check (a check digit, or the ranges in use). It still can miss one, or stop a number that only looks like one: a row of 4-digit figures with only spaces between them is the most likely. One card in the middle of a row of eight or more such figures is not found, unless a word such as "card" is near.
- **`warn`:** the answer is `409` with the code `sensitive_warning`, the `kind` and the locker (`team`, with `id` and `name`), and nothing is saved. The same call with that locker's ID as `"confirm_sensitive"` saves it. The yes counts for that locker only: if the memory went to another one meanwhile, you are asked again. The activity log says who did and which kind, never the number. An AI app is told to ask you first. Whoever approves a waiting change is asked again.
- **`block`:** the answer is `422` with the code `sensitive_blocked` and the `kind`. A confirmation changes nothing.
- **In an import or a sync** there is nobody to ask: `warn` saves the item and counts it, `block` skips it and the rest goes on.
- **Older text** in a shared locker stays. A change to the setting can take a minute to arrive everywhere.

### Warnings about odd activity

Off until the owner turns them on, with one switch for all of them (`on`) and one for each kind (`kinds`): `GET` and `PATCH /warnings`. They only tell the owner, with a notice and an entry in the activity log. They never block, sign out or slow anybody down.

| Kind | When |
|---|---|
| `reading` | Somebody read, searched or exported 1,000 notes or more within an hour, and more than three times what they did in their own busiest hour of the last 30 days. Needs the log of who reads and searches (`ACCESS_LOG`), and knows only the days it keeps. Somebody whose reading grows step by step, each hour less than three times the one before, is not noticed. |
| `deleting` | Somebody deleted 25 notes or more within an hour. What a sync removes does not count. |
| `export` | Somebody exported shared lockers. Exports with a script key or an export token, such as a nightly backup, do not count. |
| `new_access` | Somebody connected an AI app, also one they had before, or made a key for scripts or exports. |
| `failed_sign_ins` | Signing in failed 50 times or more within an hour by the clock. Counting stops at 200. |
| `new_admin` | An account was made with the role admin, or the owner made somebody an admin, an Auditor or a People manager later. |

- **A warning says** who, which kind, how many and when. It never says which note, title, search words or locker.
- **At most one a day** for each kind and person. It comes with the next hourly run, at most ten at a time.
- **Nothing from before** a kind was turned on is warned about. After you turn it on, exports, AI apps and failed sign-ins can take up to an hour to be counted everywhere.
- **For failed sign-ins** only the number for each hour is kept, for a day: no address, and nothing of what was tried.

## Sign-in

[Signing in](help/signing-in.md) covers passkeys, invites, single sign-on and what to do when every passkey is lost. Some details for whoever runs it:

- **Everything needs https.** Over plain `http` the Worker sends a page on to `https` and refuses any other request with `403` and the code `https_only`, and its `https` answers tell browsers to use only `https` for this host name for a year. Only `localhost` is left alone. Cloudflare serves the files of the dashboard itself, also over `http`; they hold none of your data, and the dashboard moves itself to `https`. To close that too, turn on **Always Use HTTPS** for your domain in Cloudflare.
- **A passkey works on one host name.** If you move to another, the owner makes a new one there with a new `SETUP_CODE`.
- **A used `SETUP_CODE` stays used.** Its SHA-256 hash is kept in the database, which lets each code through once, and in the KV namespace, so taking the database back to an earlier moment does not bring the code back for good. KV can take a while to show it everywhere, and versions before 0.3.0 do not look there. So delete the secret before you take the database back or go back to an older version, and check after it that the secret is still gone: a rollback in Cloudflare can bring it back. If KV cannot be read, no code is accepted. If KV cannot be written, the setup page asks you to delete the secret.
- **A code used before version 0.3.0** is written down in KV by itself, right after the first request to the new version, and tried again until it worked. **Settings > Sign-in > Token sign-in** tries too, and tells the owner when the code that is set now could not be written down. Then delete the secret before you take the database back.
- **A new install, or a new KV namespace, knows no used codes.** If you also bring your database along, the codes in it stay used. Otherwise choose a new code: the old one would work there once.
- **A passkey is not post-quantum.** It is a normal public-key signature (Ed25519, ES256 or RS256).
- **Single sign-on:** register `https://YOUR-ADDRESS/sign-in/callback` with your provider for every host name people use. `OIDC_ISSUER` must be exactly what the provider calls itself, including a slash at the end.
- **Google** has its own address to register: `https://YOUR-ADDRESS/sign-in/google/callback`. The issuer is fixed, `https://accounts.google.com`. Changing the client ID or secret signs nobody out, because Google gives every client the same ID for a person.
- **Google is not single sign-on**, so `REQUIRE_SSO` turns it off. If it should count, enter Google as the single sign-on provider: the button of its own goes away, and people [link again](help/signing-in.md#sign-in-with-google). A link counts only for the place it was made in. An invite made by the person it is for opens nothing, neither here nor with single sign-on.
- **`OIDC_ISSUER` is compared letter by letter**, with discovery, with the ID token and with each link. While `REQUIRE_SSO` is on, an AI app from a link that differs only in a slash at the end or in capitals gets `503`, not `401`, and keeps its connection.
- **A link belongs to one provider.** The same ID at two providers is two people, also when Google is first the button and then single sign-on. One person has at most two links: one with the Google button and one with single sign-on. Linking the provider that is set up now replaces a link with a former one. `GET /team/members` shows admins a link with a former provider as `formerSignIn`, and `POST /team/members/unlink` removes it.
- **An accepted invite ends every way in from before**, in one step with the new one: passkeys, links with any provider, their sessions, AI apps and push devices. The token, its AI apps, script keys and codes by email stay. If the invite was not spent by this request, nothing ends. It never opens the owner's account, nor one that got a way in after the invite was made.
- **Adding a way in needs its line in the activity log first:** `503`, code `not_logged`, and nothing is added. Exceptions: a passkey with a setup code, and the owner's first way in.
- **Nobody gets an account by signing in.** People are matched by the provider's own ID for them, never by email. If you change the issuer, unlink and invite everyone again: sessions from the old provider stop, and with `REQUIRE_SSO` on its AI apps have to connect again. If `REQUIRE_SSO` is on and no provider is set up, AI apps from single sign-on get a `503` and work again once the same provider is back.
- **`REQUIRE_SSO`** can be turned on only after the owner has linked their own sign-in. If the provider breaks, a new `SETUP_CODE` lets the owner in and turns the rule off.
- **`REQUIRE_SSO`, `MAX_SIGN_IN_AGE_DAYS` and `APPROVALS_WITHOUT_SSO`** are changed by an admin who is signed in to the dashboard with a passkey, Google or single sign-on, or by the owner with `AUTH_TOKEN`. Any other token gets `403` and the code `sign_in_first`.
- **Which ways are on** has [switches of its own](#the-switches-of-the-ways-in).
- **`REQUIRE_SSO` and `MAX_SIGN_IN_AGE_DAYS` do not touch script keys**, which have their own end date. While tokens are on, they do not stop a token on the API and the dashboard either.

| Request | What it does | Who |
| --- | --- | --- |
| `POST /team/members/invite` `{ "id": "<user id>" }` | Make a sign-in link that works once, for 7 days | Admin; for another admin, or anybody whose role is not `member`, only the owner, as with the next one, `POST /team/members/token` and an `email` in `POST /team/profile`: `403`, code `admin_protected`. Nobody for themselves: `403`, code `own_invite`. A People manager: with `email`, only for an ordinary member who never signed in. It is emailed and the answer has no link; if it cannot be emailed, there is none. After 50 in a day by all People managers together: `429`, code `too_many_invites` |
| `POST /team/members/token` `{ "id": "<user id>" }` | Reset a person's token. Their passkeys, links, sessions, script keys and backup tokens end with it; the owner keeps their passkeys and link | Admin. Not your own with a stored token, if you have another way to sign in or an open invite: `403`, code `own_sign_in`. The same goes for a new `email` of your own in `POST /team/profile`, and for `POST /team/members/suspend` with your own ID |
| `POST /team/members/unlink` `{ "id": "<user id>" }` | Remove a person's passkeys and their link with Google or single sign-on, and end their sessions | Admin. Not your own with a stored token: `403`, code `own_sign_in` |
| `POST /sign-in/google/link`, `POST /sign-in/link` | Start linking Google, or single sign-on, to your own account. Answers with the address to go to. One of each: `409`, code `already_linked`. If the rules below do not allow Google: `403`, code `not_beside_sso` or `google_domain` | Anyone signed in to the dashboard, or the owner with `AUTH_TOKEN`; any other token gets `403`, code `sign_in_first` |
| `POST /sign-in/passkey/remove` `{ "id": "<passkey id>" }` | Remove one passkey of your own. Ends your sessions with a passkey and the AI apps approved with this one. If you would have no way in left: `409`, with the same codes as the next one | Anyone signed in to the dashboard with a passkey, Google or single sign-on, or the owner with `AUTH_TOKEN` |
| `POST /sign-in/remove-one` `{ "way": "google" }` | Remove one link of your own. Ends the sessions and AI apps that came through it, and nothing else. `"way": "sso"` is only for the owner, else `403`, code `sso_by_admin`. The owner keeps a way in, as with the switches below: `409`, code `last_way_in`, `sign_in_with_link` or `sso_required`. Anybody else gets `409`, code `your_last_way_in`, if they would have none left | Anyone signed in to the dashboard, or the owner with `AUTH_TOKEN` |
| `GET /sign-in/apps`, `POST /sign-in/apps/disconnect` `{ "id": "<id>" }` | List your own connected AI apps, page by page (`?after=`), or disconnect one. `mayReturn: true` in the answer: the connection is deleted, but the database could not save that, so a refresh under way could bring the app back | Anyone signed in to the dashboard with a passkey, Google, single sign-on or a code by email, not with a token |
| `POST /oauth/revoke-all` | Disconnect every AI app. The line in the activity log, `all_apps_disconnected`, comes first and says that it was asked for. If some stayed, a second one has `"incomplete": true`. If it cannot be written, the apps are disconnected all the same and the answer has `"logged": false` | Owner |

### The switches of the ways in

`PASSKEY_SIGN_IN`, `GOOGLE_SIGN_IN`, `SSO_SIGN_IN`, `TOKEN_SIGN_IN` and `ADMINS_CHANGE_SIGN_IN` are saved with `PATCH /config`, each alone in its request (`400` otherwise), and `DELETE` does not take them. They are in D1, in the table `sign_in_state`, not in KV, so a change counts at once. The code is in `src/lib/sign-in-methods.ts` and `src/lib/token-sign-in.ts`. Codes by email have `PUT /sign-in/codes`.

- **Who:** the owner, in the dashboard or with `AUTH_TOKEN` itself. `TOKEN_SIGN_IN` is the exception: the owner moves it only signed in to the dashboard, and `AUTH_TOKEN` gets `403`. With `ADMINS_CHANGE_SIGN_IN` on, also an admin signed in to the dashboard with a passkey, Google or single sign-on. Never a script key, an AI app, any other token, a session from a code, an Auditor or a People manager. The write asks again who it is.
- **Off** ends the sessions of that way in the same step. An AI app approved that way gets `401` at its next request, and its connection is deleted, as with `REQUIRE_SSO`. No key, passkey or link is deleted.
- **The owner keeps a way in.** A change after which the owner would not surely get in on the address of the request gets `409`, code `last_way_in`. Two changes at the same moment cannot do it together either. The same question is asked for the four switches, for `REQUIRE_SSO` on, and when the owner removes a passkey, removes one of their two links, ends their own sign-in, or deletes or changes the settings of Google or single sign-on (`ownerSurelyKeeps` in `src/lib/token-sign-in.ts`). Settings of a provider that the owner has no link with can always go. These count:
  - `AUTH_TOKEN`, while it signs the owner in. That `TOKEN_SIGN_IN` is on does not say so: it may be deleted in Cloudflare, or ended by a setup code.
  - For the owner's own request, a passkey of this address. Google or single sign-on counts only in a session that was opened with it, after the provider's saved values last changed: nobody can tell otherwise whether the provider still accepts them. Without that the code is `sign_in_with_link`. An owner who has both needs the session of the one that stays. The same goes for removing one of the two.
  - For an admin's request, only a passkey that the owner made or used on this address in the last 30 days. Google and single sign-on never count.
  - A passkey and Google do not count for two minutes after somebody required single sign-on, also when that was turned off again: `sso_required`.
- **Requiring single sign-on while `AUTH_TOKEN` does not sign the owner in** is for the owner alone, and only signed in with single sign-on. An admin gets `409`, code `owner_requires_sso`. The owner's passkeys would not work any more, and no admin can know whether their link does. Where it is on already, it stays on.
- **New values for the owner's only way in** are not refused. `GET /settings/secrets` tells the owner with `onlyWayIn`, which is `google`, `oidc` or `null`, and the page warns before they save.
- **The activity log** has each change as `setting_changed`. Turning a way on needs that line first: `503`, code `not_logged`, and nothing changes. Turning one off, or the switch for admins, goes ahead without it, and the answer has `"logged": false`.
- **A setup code** turns passkeys on again and stops requiring single sign-on, also when the activity log cannot be written. That is the way back for an owner who is locked out.
- **If the database cannot be read**, nobody is signed in at all, and no way opens that was off. It works again by itself. An unknown value in the table counts as the default.

| Code | When |
| --- | --- |
| `last_way_in` (`409`) | The owner would have no way in left |
| `sign_in_with_link` (`409`) | The owner has Google or single sign-on, but this session was not opened with it. Sign in with it once, then try again |
| `sso_required` (`409`) | `SSO_SIGN_IN` off while `REQUIRE_SSO` is on. Any of these changes when only a passkey or Google is left and `REQUIRE_SSO` was turned on less than two minutes ago |
| `settings_unread` (`503`) | It cannot be read whether single sign-on is required |
| `owner_only` (`403`) | For the owner, or for admins once the owner lets them |
| `owner_turns_on` (`409`) | An admin turns tokens on after `AUTH_TOKEN` was changed while they were off |
| `changed` (`409`) | Somebody else changed it meanwhile |

`GET /sign-in/methods`, for the owner, admins and Auditors, says for each way whether it is `on`, whether it is `set_up`, and `only_way`: how many active people, the owner apart, have no other way in that works at this address. Somebody whose passkey belongs to another address of this install counts for passkeys too, because turning passkeys off ends it there as well. A token never counts as another way. `may` is `settings` for the owner, `switches` for an admin who may move them, and `null` otherwise. `admins_may` is the switch for admins.

`rules` in the same answer is what people with single sign-on may also use, and in `google_domains` the Google Workspace domains Google is accepted from, for everybody and without single sign-on too: `{ "passkey": true, "google": true, "email": true, "google_domains": [] }`. `PATCH /sign-in/rules` changes one of them at a time. Who may, and what happens without the activity log, is as for the switches above: what is stricter goes ahead (`"logged": false`), what is looser does not.

- They are rows of `sign_in_state` (`SSO_ALSO_PASSKEY`, `SSO_ALSO_GOOGLE`, `SSO_ALSO_CODES`, `GOOGLE_DOMAINS`), asked in the statement that looks a person up. No row allows it. The code is in `src/lib/sso-rules.ts`.
- **Who has single sign-on:** whoever has a link with the provider that is set up now, also while it is switched off. A link with a former provider does not count. Never the owner.
- **Whom a rule refused signs in again** once it is loosened: sessions and AI apps from before do not come back.
- **`google_domains`:** up to 20, compared as a whole and in small letters with the signed `hd` claim, never with the address. `bücher.example` and `xn--bcher-kva.example` are the same. They hold wherever the provider is Google, also as single sign-on. It is saved with the link at each sign-in, so a change at Google shows here at the next one. An AI app of a link without a saved `hd` gets `503` until then and stays connected.
- **Whom domains would shut out:** ask `GET /sign-in/methods?google_domains=corp.example,lab.example` before you save them. For whoever may change the rules, the answer then has `outside`, `{ "refused": { "people": 2, "only_google": 1, "names": ["Dana"] }, "unknown": { ... } }`: `refused` have an account from elsewhere, for `unknown` Google has not said it yet. `only_google` have no other way in here, and `names` are the first ten of them. The owner is never counted. `PATCH` does not ask this by itself.

| Code | When |
| --- | --- |
| `bad_rule` (`400`) | Not exactly one of the four, or not `true` or `false` |
| `bad_domains`, `too_many_domains` (`400`) | Something is no domain, or there are more than 20 |
| `owner_only` (`403`), `changed` (`409`) | As for the switches |

### Rules for AI apps

Every app is allowed until the owner sets a rule for it: `read-only` or `blocked`. A rule works from the next call on, also for connections that are there already.

- **An app is known by the host its sign-in goes back to**, like `claude.ai`, never by the name it gives itself. Apps that run on a computer cannot be told apart, so they share one rule, `@computer`. So does everything that opens `/mcp` with a token. Connections from before Brain Locker kept that host are `@unknown`.
- **Read-only** leaves out the tools that change something, and refuses them. **Blocked** also refuses a new connection. The connection itself stays, so `allowed` brings it back without a new sign-in.
- Script keys, backup tokens and the dashboard have nothing to do with these rules.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /app-rules` | The apps in use, how many people use each, when last (kept once a day), and the rules | Admin |
| `PUT /app-rules` `{ "app": "claude.ai", "rule": "read-only" }` | Set a rule: `allowed`, `read-only` or `blocked` | Owner |

### Allowed networks

Off until the owner turns it on. Then the dashboard, script keys and tokens on the API work only from the addresses and ranges on the list. So do signing in, the setup page's code and approving an AI app.

- **Not limited:** connected AI apps, backup tokens, the account sync and public pages. The service behind an AI app has addresses of its own.
- **The address is the one Cloudflare saw** (`CF-Connecting-IP`). Anybody else gets `403` with the code `network_not_allowed` and the address they have now, so they can tell the owner. Their session is kept and works again on an allowed network.
- **IPv6:** allow the network (`/64`), because the last part of the address changes all the time.
- **You cannot lock yourself out by mistake:** a list without your own address is refused with `409`. If your address changes later, run `npx wrangler secret put ALLOWED_NETWORKS` and enter `off`. Correct the list, then run `npx wrangler secret delete ALLOWED_NETWORKS`.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /networks` | The list, whether it is on, and your own address | Admin |
| `PUT /networks` `{ "on": true, "networks": [{ "range": "203.0.113.0/24", "note": "Office" }] }` | Replace the list, at most 50, and turn it on or off | Owner |

### Codes by email

Off until the owner turns it on, which needs working email settings. The rule for whose address counts is in `src/email-codes/address.ts`, the limits are in `src/email-codes/codes.ts`.

- **The code** has 8 digits, works once for 10 minutes with 5 tries, and only with the cookie of the browser that asked. Only a keyed hash of it is stored. A code asked for on the way to an AI app does not open the dashboard, nor the other way round. The mail says which of the two it is, without the app's name, because whoever registers an app chooses that.
- **Limits**, kept in the database: 10 requests in 15 minutes for one client address (IPv6: one `/64`), 3 an hour for one client and one email address together, 6 an hour and 20 a day for one email address, and 100 an hour and 1000 a day for everybody together. The page says `429` only for the first and the last, whatever the address, and not which one it was.
- **Whose address opens nothing**: the owner's, a child's in a family, and with only `on` that of an admin or anybody else whose role is not `member`. `admins` is for those.
- **When an address is changed**, the old one gets a mail: at most one a minute for each address and 5 an hour for one account.
- **It is not single sign-on.** With `REQUIRE_SSO` on, codes do not work.
- **In a session from a code**, reading works as usual, but only the writes on the list `WRITES_WITH_A_CODE` in `src/email-codes/limits.ts` do. Every other one gets `403` with `code_not_enough`, one added later included. Not on it: anything that makes lasting access, gives access to others, sends data out, changes rules for others or deletes for good. `GET /team/me` says `byCode: true`.
- **Connecting an AI app** with a code is allowed. It is in the activity log, and it stops while codes are off or the address is not the confirmed one.
- **Whose things**: such a session, and an app connected with a code, act as a plain member (at most a contributor in a locker), also for an admin or a locker's owner, like a script key. Somebody else's script key or app gives `404`. `POST /forget` and the `forget` tool refuse a note too large for the trash instead of deleting it for good.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /sign-in/code`, `POST /sign-in/code`, `POST /sign-in/code/check` | The pages: ask for a code, then use it | Anyone, on an allowed network |
| `GET /sign-in/codes` | Whether it is on and how your own address stands. For the owner, admins and Auditors also the switches | Any member |
| `PUT /sign-in/codes` `{ "on": true, "admins": false }` | The two switches | Owner. With `ADMINS_CHANGE_SIGN_IN` on, also an admin signed in to the dashboard, but `admins` stays as it is: `403`, code `owner_only` |
| `POST /sign-in/codes/address`, then `POST /sign-in/codes/confirm` `{ "code": "12345678" }` | Confirm your own address | A person signed in with a passkey, Google or single sign-on |

### Family Controls

Only while the owner's choice "Used by" (`LOCKER_WORDS`) is `family`. The owner marks who is a parent and who is a child. A parent can open a child's My Locker, change, remove and bring back notes there, see and disconnect the child's AI apps, and gets alerts and a weekly summary. A child cannot delete notes for good, and every earlier version of a note in a child's My Locker is kept, whatever `VERSION_KEEP` says. A note that a connected app syncs goes by `VERSION_KEEP` until the child changes it.

- **A child account needs that person's yes.** A new person gives it by accepting an invite that says "Child account". Somebody who had an account already is asked on their own screen, and nothing opens before that.
- **Parents do not see each other's My Locker**, unless one of them lets the others in, for reading. Nobody can turn that on for them. It turns off again when the owner adds another parent.
- **All of it works only for a person signed in to the dashboard.** No token, key or AI app can use it, and a child's notes never show up in a parent's own search, export or AI apps. In the dashboard, somebody signed in with a token gets `sign_in_first`, or `sign_in_to_answer` when a question waits for them.
- **Choosing "a company" ends it at once.** Going back to a family starts from nothing.
- What a parent opens or changes is in the activity log, for the owner alone. Alerts and summaries hold counts and kinds, never a note's text.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /family/me`, `POST /family/me/answer` `{ "yes": true }` | What you are here, and your answer when you are asked to be a child account | Everyone |
| `POST /family/me/open` `{ "on": true }` | Let the other parents read your own My Locker, or no longer | Parent |
| `GET /family` | The people, and who is what | Owner, parent |
| `PUT /family/people/<id>` `{ "as": "child" }` | Mark a person: `parent`, `child` or `none` | Owner |
| `GET /family/people/<id>` and below it `/notes`, `/skills`, `/trash`, `/apps`, `/activity` | A child's week in numbers, and what is in My Locker | Parent |
| `GET /family/people/<id>/notes/<note>/versions?before=<next>`, `GET .../versions/<number>`, `POST .../versions/<number>/restore` | A note's earlier versions, 50 at a time, the text of one, and bring it back. That makes a new version | Parent |
| `PATCH /family/people/<id>/notes/<note>` `{ "content": "..." }`, `DELETE` on the same path | Change or remove a note. Without `content` a change is answered with `400` | Parent |
| `POST /family/people/<id>/trash/<note>/restore` `{ "nonce": "..." }` | Bring back a note. The `nonce` is in the list at `/trash`; without it the answer is `400` | Parent |
| `DELETE /family/people/<id>/apps/<app>` | Disconnect an AI app | Parent |

### Tokens

Tokens are the way in from before passkeys. The owner signs in with `AUTH_TOKEN`, other people with a token an admin gave them. You do not need them on a new install.

- Turn them off in **Settings > Sign-in > Token sign-in**, once everyone has a passkey, Google or single sign-on. The page first shows who would be left without a way in.
- Script keys, backup tokens and the account sync token are something else and keep working.
- **Never change or delete `AUTH_TOKEN` to get back in.** While tokens are on, a changed value counts as a leaked password: the owner's passkeys, sign-in link, sessions, script keys and backup tokens end. Never let two Workers with different values share one database.
- **Deleting `AUTH_TOKEN` in Cloudflare does not end the old value:** it still signs the owner in while tokens are on. Setting a value never used here before ends it.
- **The example value `your_memorable_token_here` counts as not set.** A setup form from before Brain Locker could fill it in, and everybody can read it on GitHub. The Worker's log says so. Set a random value of your own: that also ends what was made with the example. If token sign-in is off, a new value ends nothing: use a `SETUP_CODE` and tick "end everything else of mine".

What to do when somebody else may have got in is in [SECURITY.md](../SECURITY.md#if-someone-may-have-got-in).

## New AI apps

An AI app registers by itself before anybody signs in, so anybody who knows your address can do that. It gives no access: a person still has to approve the app. These limits keep strangers from using up Cloudflare's free storage writes:

- At most 200 new apps a day for the whole Brain Locker, counted from midnight UTC. After that new apps have to wait until the next day. Connected apps keep working.
- An app nobody approved is forgotten after 7 days. An approved one stays, also after you disconnect it.
- Optional: a limit per address with Cloudflare's [rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/). Add `"ratelimits": [{ "name": "REGISTER_LIMIT", "namespace_id": "1001", "simple": { "limit": 5, "period": 60 } }]` to `wrangler.jsonc` and deploy. It is not there by default, because Cloudflare does not say whether it works on the free plan and with the deploy button. An IPv6 address counts by its first 64 bits, which is what one home or company has.

## Failed sign-ins

- **An old key or token that keeps trying** does not cost database reads for ever. After 50 refusals in a minute of the same key on the same route, the same `401` comes from memory for a minute, then the database is asked again. Those answers are not counted as failed sign-ins, so the number in a warning about [odd activity](#warnings-about-odd-activity) can be lower than what was tried. The warning itself still comes: it needs 50 in an hour. A key that starts to work again, such as after an admin restores somebody, may have to wait for up to a minute. Each running copy of the Worker counts by itself.
- **Guessing:** tokens, script keys, sign-in links and setup codes are random, or at least 32 characters, and too long to guess. Emailed codes have [their own limits](#codes-by-email). `AUTH_TOKEN` is the one value you choose yourself, so it can be short. Use at least 32 random characters: if yours is shorter while tokens are on, **Settings > Sign-in > Token sign-in** tells the owner, and nobody else.
- **Many different short keys from one place are slowed.** After 10 different ones in a minute, every further key of fewer than 32 characters from there gets `429`, code `too_many_tries`, with `Retry-After`, until a minute after the first one. It is the same for the dashboard, scripts, `/mcp` and the page that connects an AI app, and the same whatever your real `AUTH_TOKEN` is. A place is one IPv4 address, or the first 64 bits of an IPv6 one.
  - **Nobody else there is refused.** A key of 32 characters or more, a passkey, Google, single sign-on, a session and a connected AI app work as always, whatever a neighbour does. `/setup` is not slowed either: it is the owner's last way back in, and its code has at least 32 characters.
  - **The owner with a short `AUTH_TOKEN`** is never refused at a place where it was accepted in the last 90 days, except for what a page of another website sends from their browser, such as a bookmarklet, what a browser extension sends, and the page that connects an AI app in an old browser that sends no `Sec-Fetch-Site`. That, and everything elsewhere, waits for up to a minute if somebody at the same address is guessing, and again if they go on. Another way in always works.
  - **It is a brake, not a wall.** Each running copy of the Worker counts by itself, a guesser can have many addresses, and at a place the owner uses nobody is slowed but pages of other websites. If you use a short token through a VPN or from a CI service, everybody behind that address can guess unslowed for 90 days. The one address that the Workers of all Cloudflare customers [share](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests) is never remembered. A long `AUTH_TOKEN`, or token sign-in turned off, is what helps.
  - **What is kept:** for each place where the owner's token was accepted, a hash made with `AUTH_TOKEN`, in `sign_in_state`, for about 90 days. A new `AUTH_TOKEN` makes them worth nothing. Of anybody else nothing is written down. Somebody who has both the token and the database can work out the owner's addresses from these.
  - **Somebody who can read the database** can guess a short `AUTH_TOKEN` there, with nothing to slow them. Only a long random one is safe from that.
  - Cloudflare's [rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) is not used for this. Read on 2026-12-25: it counts for each Cloudflare location and not worldwide, only roughly, over 10 or 60 seconds, and Cloudflare does not say whether the free plan has it. It also cannot tell you from a neighbour at the same address.
- **Floods:** every request counts toward the 100,000 a day of Cloudflare's free plan, also a refused one, and nothing in Brain Locker can change that. With your own domain you can add a [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) at Cloudflare, which stops requests before they get here. It counts by internet address, so set it high enough for everybody who shares one.

## Email

Emails are for notices about [reviewed notes](#reviewed-notes) and for invites. The owner sets them up in **Settings > Notifications > Email settings**:

- **Resend or SMTP2GO:** verify your domain there, make a key that can only send, and save it.
- **Cloudflare:** add your domain to Email Sending in the Cloudflare dashboard, add `"send_email": [{ "name": "EMAIL" }]` to `wrangler.jsonc`, and deploy.

Then pick the provider, enter the sender and press **Send me a test**. Anyone can turn their own emails off with `POST /notifications/me` `{ "email": false }`. Notices that could not be delivered after 5 tries are in `GET /notifications/failures`, for the owners of that team.

## Account sync (SCIM)

An identity provider such as Microsoft Entra ID or Okta can add people here and switch them off when they leave. The owner makes the token in **Settings > Sign-in > Account sync (SCIM)** and enters it in the provider, with the address `https://YOUR-ADDRESS/scim/v2`. There is one token at a time, shown once.

| The provider | What happens here |
| --- | --- |
| Adds a person | They become a plain member. An admin still sends them a sign-in invite. Without an address the dashboard asks them for one |
| Finds someone by email who is here already | It looks after them from then on, admins included |
| Changes a name or email | Changed here too, but not the name of an account that was here first and that the owner has not [confirmed](#groups-that-give-lockers): that one changes in the person's own Settings, or by an admin with `POST /team/profile`. The old address gets a mail about it, if email is set up. With another address, unused invites for them end. The event `member_profile_updated` then has their number as `invites`. An address that is missing or empty, also in a `PUT`, leaves the one here, and the answer has the address that is stored |
| Switches someone off | Suspended: sessions and passkeys end, and their tokens and AI apps stop |
| Switches them on again | Restored, but only if the sync suspended them. They need a new invite if they used a passkey |
| Deletes someone | Suspended and hidden from the provider. Their notes stay until an admin removes the person |
| Adds a deleted person again | The same account if the `externalId` is the same, else a new one |

It cannot change the owner, give or end a role, or suspend the last active admin. Send an `externalId` that is never given to someone else: in Entra ID, map it to `objectId`.

### Groups that give lockers

The provider can send its groups too. A group does nothing until the owner links it to a locker that is already here. The sync never makes or deletes a locker, and everybody a group brings in is a plain member.

| What happens | Who is in the locker |
| --- | --- |
| The owner links a group | Everybody in it who has an active account comes in, and sees every note there |
| Someone joins or leaves the group | They come in or go out |
| Someone is switched off and on again | Out, then in again if they are still in the group |
| The provider deletes the group | Everybody it brought in goes out |
| The owner ends the link, links the group to another locker or turns account sync off | Nobody goes out. The answer says how many stay, and the owner takes them out by hand |

- A group takes out only people a group brought in. Anyone added by hand stays, and so do the locker's owners.
- A group never brings in an admin, because an admin manages every locker they are in. The preview and the list name them, and the owner adds them by hand. Somebody who became an admin later goes out with the group, unless nobody else would manage the locker.
- Someone in two groups for the same locker goes out when they are in neither.
- What people wrote stays in the locker when they go.
- Take someone out in the provider, not only here: while they are in the group, its next change or theirs brings them back.
- A role above member that you gave someone a group brought in is lost if they go out and come back.
- An ID in a group that nobody here has is left out. Sync the people before the groups.
- Two groups cannot have the same name, whatever the case.
- `"members": null` is refused with a 400, on purpose. RFC 7643, section 2.5, reads it as an empty list, but many programs write `null` for "not set", and then everybody would lose the locker. Leave `members` out to change nobody, or send `[]` to empty the group.

The owner's side, with a browser session or the owner's token. Admins may read the first one.

| Call | Answer |
| --- | --- |
| `GET /settings/scim/groups` | Every group, how many people it has, and its locker. For the owner also `waiting`: accounts a linked group brings in only after a confirmation, each with `address`, `since` (`before`, `unknown` or `changed`), `setBy` and `seen` |
| `POST /settings/scim/groups/confirm` `{ "id": "…", "seen": "…" }` | Confirms one of them. `seen` comes from the list: if the account or the directory's person has changed since, the answer is 409 `person_changed` |
| `PUT /settings/scim/groups/:id?preview=1` `{ "locker": "…" }` | Who would come in, by name, and who would wait (`waiting`). Changes nothing |
| `PUT /settings/scim/groups/:id` `{ "locker": "…" }` | Links it. The locker must be one you own |
| `DELETE /settings/scim/groups/:id/link` | Ends the link |

Google Workspace describes no way to send groups.

Account sync is built and tested against what Microsoft and Okta document, not yet against a live tenant of either.

## Logs and SIEM

[Logs](help/logs.md) explains these from the screen, with the steps for Splunk, Microsoft Sentinel and Elastic. None of it was tried with a real account at any of them yet. The error reports were tried with a real project at sentry.io. All of it is off until the owner turns it on. Anybody who is neither the owner nor an admin gets `404`.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /siem/streams` | The systems the log is sent to, and how each is doing. Of an address only the host, never a key | Admin |
| `POST /siem/streams` `{ "kind": "...", "name": "...", ... }` | Add one, at most 3. The fields for each kind are below | Owner |
| `PATCH /siem/streams/ID` `{ "enabled": false }` | Pause it, or go on from where it stopped. A batch already on its way still arrives | Owner |
| `DELETE /siem/streams/ID` | Remove it, with its key | Owner |
| `POST /siem/streams/ID/test` | Send one event called `log_stream_test`, at most one a minute | Owner |
| `GET /siem/download?from=2026-01-01&to=2026-01-31&format=csv` | The log as a file, `csv` or `jsonl`, at most 31 days. A date alone is a whole day in UTC. Each download is in the activity log. When the last line has the ID `incomplete:…` and the event `download_incomplete`, the file stops early: ask again with the same `from`, `to` and `format`, and `after` with what `detail.after` says, for the rest | Owner, [Auditor](#what-an-auditor-reads) |
| `GET /access-log?limit=50` | Who read or searched, newest first. Also takes `before` (the `next` of the page before), `person` (an ID) and `action` (`searched`, `read` or `exported`) | Admin, for the shared lockers they are in. The owner sees all, and an [Auditor](#what-an-auditor-reads) all without the words |
| `GET /error-reports`, `POST /error-reports/test` | The state of the [error reports](help/logs.md#error-reports), and a test. The address is saved as [`SENTRY_DSN`](#secrets) | Admin, Owner |

The fields of `POST /siem/streams`:

| `kind` | Fields |
| --- | --- |
| `splunk` | `url`, `token` |
| `sentinel` | `endpoint`, `tenant`, `app_id`, `secret`, `rule_id`, `stream` |
| `elastic` | `url`, `api_key`, `index` |
| `generic` | `url`. The answer holds a `signing_key`, once |

The log of reads has three settings: `ACCESS_LOG` (`on` or `off`), `ACCESS_LOG_WORDS` (`on` or `off`) and `ACCESS_LOG_DAYS` (7 to 730, normally 90). They and `SENSITIVE_CHECK` are changed with [`PATCH /config`](#settings) too, but only by the owner, and not in one request with other settings.

An event is the same everywhere, in a stream and in the file:

```json
{
  "id": "access:42",
  "at": "2026-01-31T09:00:00.000Z",
  "source": "access",
  "event": "searched",
  "actor": { "id": "...", "name": "Sam" },
  "subject": null,
  "locker": { "id": "...", "name": "Marketing" },
  "app": "claude",
  "detail": { "channel": "mcp", "count": 3, "notes": ["..."] }
}
```

- **`source`** is `admin` (people, settings, lockers), `note` (notes in shared lockers) or `access` (reads and searches). A note is only ever an ID.
- **`subject`** is the person or the note it happened to. **`locker`** is `null` when there was none, or several: then they are in `detail.lockers`. My Locker has a name and no ID.
- **A row of the CSV file** has the same fields, with `detail` as JSON. A cell that a spreadsheet could run as a formula begins with an apostrophe.
- **Delivery** is in order for each source and at least once: use `id` to drop repeats. It runs after a request that wrote an event, and every hour. After 24 hours without success, `log_stream_failing` is in the activity log, once.
- **Splunk** gets `source` `brainlocker` and `sourcetype` `_json`. **Elastic** gets the `create` action with `id` as `_id`, plus `@timestamp`, and `detail` as text. **Sentinel** gets `EventId` instead of `id`, plus `TimeGenerated`.
- **A signed webhook** gets one event per line (`application/x-ndjson`), a batch at a time. Check `X-SB-Signature` as for [other webhooks](#webhooks), over the whole body. Any answer from 200 to 299 counts as received. A redirect does not.

## Who may call it

Send `Authorization: Bearer <key>` with a [script key](help/script-keys.md). A script key can do only this:

| Tick | Allows |
| --- | --- |
| Read notes | `POST /recall`, `GET /recall`, `/list`, `/count`, `/brief` |
| Add and change notes | `POST /capture`, `/append`, `/update`, `/import`, `/vectorize-pending` |
| Move notes to the trash | `POST /forget` |
| Export | `GET /export` |
| Any | `GET /health` |

Everything else here needs a person who is signed in to the dashboard, or a token while [tokens](#tokens) are on. To call one of those from the browser console of your signed-in dashboard, write the full address, because the page signs only those:

```js
await (await fetch(location.origin + "/lockers")).json()
```

A key or token in the web address is never accepted.

AI apps use `https://YOUR-ADDRESS/mcp` with OAuth. Add `?client=NAME` so that the dashboard can say which app made a change.

Common refusals: `401` is an unknown or ended key, or one without the right tick. `403` is not allowed. `409` cannot be done as things are now, and `code` says why. Nearly every refusal has a `code`: read that and not the sentence, which can change. `413` is a note over 128 KB, or a search over 16 KB. `422` is [the credential check](#the-credential-check) or [the sensitive data check](#the-sensitive-data-check).

`503` with the code `database_not_ready` means that the database could not be prepared, and nothing was done: try again after the seconds in `Retry-After`. Any other `503` in JSON is Brain Locker's too: read its `code`, or its `error` where there is no code. An answer that is not JSON, with a `503` or another number, comes from Cloudflare, which ended the request: look whether a save arrived before you send it again.

These are the codes of a `409` that a script is most likely to see:

| Code | What it means |
| --- | --- |
| `changed` | Something changed while this was being saved. Nothing was saved: read it again, then try again |
| `locker_closed` | That locker is off |
| `admin_merges` | An admin has to merge these two lockers |
| `on_hold` | It is under a [legal hold](#legal-hold), so it cannot be deleted for good or moved away |
| `sensitive_warning` | The text looks like it has a card number or the like in it: see [the sensitive data check](#the-sensitive-data-check) |
| `synced_note` | The note comes from a connected app. Change it there |
| `already_waiting`, `already_decided` | A reviewed note has a request already, or somebody decided it |
| `lockers_off` | The shared lockers are off |
| `who_uses_this` | The owner has to say first who uses this Brain Locker: see [The license of a company](#the-license-of-a-company) |
| `has_sign_in` | This person has a passkey, Google or single sign-on already, so there is no invite. Remove their sign-in first |
| `id_taken`, `slug_taken`, `email_taken` | There is one with that ID, project name or email |

## Notes

| Request | What it does |
| --- | --- |
| `POST /capture` `{ "content": "..." }` | Save a note. Optional: `tags`, `source`, `project`, `workspace`, `team`, `when`, `valid_from`, `valid_until` |
| `POST /append` `{ "id": "...", "addition": "..." }` | Add to a note |
| `POST /update` `{ "id": "...", "content": "..." }` | Replace its text |
| `POST /recall` `{ "query": "..." }` | Search. Optional: `topK` (5, at most 20), `tag`, `project`, `kind`, `after`, `before`, `as_of`, `full`. At most 16 KB |
| `GET /recall?query=...` | The same with everything in the address, for older scripts. Logs can keep an address, so prefer `POST` |
| `GET /list` | The newest notes. Optional: `n` (20, at most 100), `tag`, `project`, `after`, `before` |
| `GET /entry?id=...` | One note with its history |
| `POST /forget` `{ "id": "..." }` | Move it to the trash |
| `GET /trash`, `POST /restore` `{ "id": "..." }` | Look in the trash, bring one back |
| `POST /undo` `{ "id": "..." }` | Take back the last change |
| `POST /share` `{ "id": "...", "workspace": "company", "team": "<team id>" }` | Move it to a shared locker. `"workspace": "personal"` takes it back |
| `POST /status` `{ "id": "...", "status": "canonical" }` | `canonical`, `draft` or `deprecated` |
| `POST /link`, `POST /unlink` `{ "source_id": "...", "target_id": "..." }` | Connect two notes in the same locker, or undo that |
| `GET /count`, `GET /tags`, `GET /brief`, `GET /ai-usage` | Counts, tags, what needs attention, and AI use |

- **Reads** cover every open locker you are in. Add `workspace` and `team` to look in one.
- **A save that names no locker** goes to your usual one. If that is off, it goes to My Locker and the answer has `fell_back_from`. If you share by default, are in several teams and chose none of them, it is refused until you name one.
- **The same text again** gives `"ok": false` with `"duplicate": true` and the ID of the first one, with status 200.
- **Who wrote it:** beside `actor_name`, `actor_kind` is `owner` or `former` when the name is not a person's own name but "Owner" or "Former member". A screen can then use its own words.
- **At most 64 tags** of 128 characters each.
- **A new note is found by its words at once**, and by meaning after it is indexed. `POST /vectorize-pending` indexes 25 that were left behind; `"index_refused": true` in its answer means the index took no more, [it may be full](help/ai-limit-and-costs.md#when-the-search-index-is-full). It needs an admin, or a script key of an admin, which then covers only the lockers of that key.

## Lockers and teams

| Request | What it does | Who |
| --- | --- | --- |
| `GET /lockers` | Your lockers, which are open, and where new notes go | Everyone |
| `POST /lockers/default` `{ "id": "personal" }` or a team ID | Choose where your own new notes go | Everyone |
| `GET /lockers/closing?which=teams` or `company` | What closing would affect | Admin |
| `POST /lockers/switch` `{ "which": "teams", "on": false }` | Close or open all lockers of that kind | Admin, signed in |
| `GET /team/workspaces` | Your teams, your role in each, and who may add. `ownerVisits` says when the owner joined one without being added, and when that ended: the newest ten. `?people=1` adds the people, for teams you own | Everyone |
| `POST /team/workspaces` `{ "name": "Platform" }` | Make a team and become its owner | Admin |
| `GET /team/lockers/all` | Every shared locker: its name, how many people, who runs it, whether you are in it, and whether it is off (`closed`) or `busy`. Nothing about its notes | Owner, signed in |
| `POST /team/lockers/join` `{ "id": "<team id>" }` | Go into a shared locker you are not in, as a member. Everybody in it is told. Refused with a code: `not_found`, `personal_locker`, `child_locker`, `locker_closed`, `team_busy`, `too_many_lockers` or `changed` | Owner, signed in |
| `POST /team/workspaces/members` `{ "team": "...", "id": "..." }` | Add a person. `email` can be used instead of `id`. The owner adding themselves is the same as joining, above | Team owner |
| `POST /team/workspaces/members/remove` `{ "team": "...", "id": "..." }` | Take a person out, or leave yourself | Team owner, or that person |
| `POST /team/workspaces/members/role` `{ "team": "...", "id": "...", "role": "contributor" }` | Change a role | Team owner |
| `POST /team/workspaces/mode` `{ "team": "...", "mode": "restricted" }` | Choose who may add | Team owner |
| `POST /team/workspaces/rename` `{ "id": "<team id>", "name": "..." }` | Rename a team | Team owner |
| `POST /team/delete` `{ "team": "...", "to": "authors", "confirmName": "..." }` | Delete a team: see below | Team owner, signed in |
| `GET /team/me` | Who you are here. `can` lists what this sign-in may do for the organization: `logs`, `settings.see`, `people.see`, `people.manage` and `run`. An admin has all of them, a member none | Anybody |
| `GET /team/members`, `POST /team/members` `{ "name": "...", "email": "..." }` | List people, with their passkeys (`passkeysAt`: when each was made) and single sign-on; add one. Without an address: `400`, code `email_required`, unless it is a child account. An address that is no text, or has a character nobody can see, gets `400`, code `email_invalid`, everywhere. `emailConfirmed` says whether they typed a code that was sent there. With `"role": "admin"` only the owner can, signed in or with `AUTH_TOKEN`; anybody else gets `403` with the code `admin_by_owner`. An [Auditor](#what-an-auditor-reads) gets the list too, with fewer fields. For an admin, `addedBy` is the name of the People manager who added them | Admin. A People manager gets fewer fields, and `may` for each person: `suspend`, `restore`, `invite`. `fromDirectory` says that only an admin can restore them. They add with `name` and `email` only (else `400`, code `plain_member_only`), and the answer has no token |
| `POST /team/profile` `{ "id": "<user id>", "name": "...", "email": "..." }` | Change a name or an address. Without `id`, your own. An address can be changed, not emptied (`400`, code `email_required`), but for a child account. Another address ends every unused invite for that person: `invites_ended` says how many, and `needs_invite` that a new one is needed. The same address, also in other letters, ends none. Passkeys, Google, single sign-on and the token stay | Yourself, or an admin. For the address of another admin, or anybody whose role is not `member`, only the owner |
| `POST /team/members/remove` `{ "id": "<user id>", "keep": true }` | Remove a person. `202` with `done: false` means call again. With `keep`, nobody is removed (`409`, code `not_kept`) unless their My Locker is kept for an admin | Admin |
| `POST /team/members/suspend` `{ "id": "<user id>", "suspended": false }` | Restore a person; without `suspended`, suspend them. A suspension ends sessions, passkeys and unused invites. After a restore the token, script keys, the link with Google or single sign-on, and AI apps connected with the token or that link work again. To end all of it, remove the person | Admin. Restoring somebody whose role is not `member`: only the owner, signed in or with `AUTH_TOKEN`, else `403`, code `restore_by_owner`. A People manager: ordinary members only, else `403`, code `not_plain_member` or `from_directory` (restoring somebody who comes from the directory) |
| `POST /team/members/let-in` `{}` | Let in everybody the directory added while new people waited for a [license](#the-license-of-a-company). Answers how many as `let_in` | Admin |
| `POST /team/members/role` `{ "id": "<user id>", "role": "admin" }` | Make a person an `admin`, an `auditor` or a `people` manager, or a `member` again. Says which lockers they now own, and how many backup tokens ended. `invites_ended` counts unused invites: for a new admin those that others than the owner made for them, for an Auditor or People manager all of those for them, for a member those they made. `made_invites_ended` is always the number they made. For an Auditor or People manager, sign-ins with a code by email end too, and new ones need `EMAIL_CODES` at `admins`. Unless they become a member, their token stops, and `needs_invite` says whether they have no other way to sign in. In a family, the two roles get `409`, code `roles_not_in_family`. Somebody suspended can only be made a `member`, else `409`, code `person_suspended` | Owner, signed in |
| `GET /team/activity` | What was changed in people and settings | Admin, [Auditor](#what-an-auditor-reads) |
| `GET /team/members/removed` | People who were removed and still have a name here, at most 200: those whose name can be erased first, then the newest. `stops` says why the name cannot be erased now: `locker_waits`, `on_hold` or empty. `sync`: account sync is on | Admin |
| `POST /team/members/erase` `{ "id": "<user id>" }` | Erase the name and email address of a removed person for good. The answer has their `name` from then on, such as `Removed person 3`. Refused with a code: `not_removed`, `erased`, `locker_waits`, `on_hold`. The activity log gets `member_erased` | Admin |

An admin who is in a team counts as its owner. An admin who is not in it does not, and gets "not found" like anyone else.

**Closing deletes nothing.** Notes in a closed locker are not found, listed, exported or announced, and nothing can be saved there, until it is open again. My Locker is always open. On a new install both kinds are closed, and making the first team opens the Team Lockers.

### What an Auditor reads

Only while signed in with a passkey or single sign-on, and only with `GET`. Not while a family uses this. A sign-in with Google does not carry the role, but there the person can add a passkey, and with that it counts. So protect that Google account with two-step verification. The answers have what is listed here and nothing else. Every other route answers as for a member.

| Request | What is in it |
| --- | --- |
| `GET /team/members` | `userId`, `name`, `email`, `role`, `suspended`, `lastUsedAt` (`null` when nothing says when), `seen` (they signed in at least once), `passkeys` (how many) and `signIn` of each person |
| `GET /team/activity` | `at`, `kind`, `event`, `actor`, `subject`, `locker` (its name) and `detail`. `entryId` and `title` are always `null`. A line about a note only from a locker they are in. No lines of a family, none about a legal hold, and none of a My Locker. Of a locker that is deleted only what happened to the locker itself |
| `GET /access-log` | Every line, with `words` always `null` and `notes` empty. `count` leaves out My Locker, and is `null` when only that was read |
| `GET /siem/download` | The same as a file. It breaks off if the role ends meanwhile |
| `GET /sign-in/codes`, `GET /sign-in/methods` | As for an admin |
| `GET /holds` | `open`: how many there are |
| `GET /backup-storage` | As for an admin, without how much is in a backup |
| The other settings an admin can see | As for an admin, with `can_change` or `mayChange` `false` |

The first time each day (UTC) that an Auditor asks for `GET /team/activity` or `GET /access-log`, `logs_opened` is written to the activity log. If that cannot be written, the log is not shown.

### Who may add

| Role | Mode `open` | Mode `restricted` | Mode `approval` |
| --- | --- | --- | --- |
| Member | Adds | Only reads | Asks first |
| Contributor | Adds | Adds | Asks first |
| Approver | Adds | Adds | Adds, and decides |
| Owner | Adds | Adds | Adds, and decides |

- "Adding" is every change to what the team shares: saving, moving in, editing, linking, undoing and restoring. You can always delete your own note or take it back.
- No role lets you change someone else's note. Only its author or an admin can.
- Connected apps, weekly insights and nightly digests add in every mode, because an admin set them up.
- A team always keeps at least one owner or admin.
- Leaving a team leaves your notes there, and you cannot reach them afterwards.

### Deleting a team

Use **Delete locker** on the page of the locker, in **Settings > Lockers**. The Company Locker cannot be deleted, only closed.

- No note is lost. With `"to": "authors"` each goes back to the person who wrote it. With `"to": "team"` and a `target`, all go to another team you own.
- Notes without an author who is still here go to whoever deletes the team.
- Notes that go to another team do not take their earlier versions along.
- The [skills](#skills) of the team are deleted. Export the ones you want to keep first.
- A connected app that saves into the team must be pointed somewhere else first.
- There is no undo. In the API, repeat `POST /team/delete/continue` `{ "team": "..." }` until `done` is true. If you stop, the move finishes at night.

### Legal hold

A hold keeps notes that somebody may ask for later, for example in a dispute. It is off until the owner starts one, and has no end date.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /holds` | The holds, open ones first. For an Auditor only `open`, how many there are | Owner, admins and Auditors, signed in |
| `POST /holds` `{ "name": "...", "reason": "...", "scope": "locker", "target": "<team id>" }` | Start one. `scope` is `locker`, `all` (every shared locker, without `target`) or `person` (`target` is the ID of the person) | Owner, signed in |
| `POST /holds/:id/end` | End one | Owner, signed in |

- Editing and moving to the trash work as always. What a hold covers is not deleted for good by anybody, by the nightly cleanup or by a connected app, and all earlier texts stay. A refused request answers `409` with the code `on_hold`.
- A hold covers a note where it is now: in the shared locker, or in the trash of that locker. A hold on a person covers the shared notes they wrote or changed.
- **My Locker is never covered.** A note that somebody moved from a shared locker to their own before the hold started is not covered either.
- A shared locker with something under a hold in it cannot be deleted, and a person under a hold cannot be removed, only suspended.
- Ending a hold deletes nothing by itself. The usual cleanup goes on from then.
- At most 20 at a time. Do not write anything in the name or the reason that the admins may not read.

### Keeping notes for a set time

A shared locker can keep its notes for a set number of days. This is off until the owner turns it on for a locker. At night, notes that nobody changed for that long go to the trash. A note that a digest sums up counts as changed that night, and so does one that comes out of a digest again.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /retention` | The shared lockers, with the days of each | Owner, admins and Auditors, signed in |
| `GET /retention/preview?team=<team id>&days=365` | How many notes would go now. Changes nothing | Owner, signed in |
| `POST /retention` `{ "team": "<team id>", "days": 365 }` | Set the days, 30 to 3650. `null` turns it off | Owner, signed in |

- The first notes go 7 days after it is turned on or made shorter, and the people in the locker get one notice. Making it longer or turning it off counts at once.
- Notes go to the trash, never straight to nothing. They can be restored until the trash is emptied, and a restored note starts its time again. So does one that somebody edits, shares into the locker or marks.
- These stay: canonical notes, standing instructions, open tasks, decisions with a date still to come, and everything under a [legal hold](#legal-hold). Skills are not notes and stay too. So does a note that is too large for the trash together with its links: it is passed over, and asked again in a later round.
- **My Locker is never touched.** The activity log and the access log are not either.
- At most 400 notes go each night over all lockers, fewer on a night with a lot of other cleanup. A locker with 50,000 old notes takes about four months.

### Merging lockers

Somebody who owns two shared lockers, or the owner of the install, can merge one into the other. The Company Locker can receive, and is never merged away.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /moves/preview?from=...&to=...` | What it would do and who will newly read the notes. Changes nothing | Owner of both |
| `POST /moves` `{ "from": "...", "to": "...", "leave": ["<user id>"], "seen": "..." }` | Merge. `seen` comes from the preview, `leave` names people who are not to come along | Owner of both, signed in |
| `POST /moves/continue` `{ "id": "..." }` | The next step while the answer is `202` | Who merged, signed in |
| `GET /moves` | Your merges, and how each went. `may_change` says whether you are signed in the way a change needs | Who merged |
| `GET /moves/undo?id=...` | What an undo would do. Changes nothing | Who merged |
| `POST /moves/undo` `{ "id": "..." }` | Undo, for 30 days | Who merged, signed in |
| `POST /moves/finish` `{ "id": "..." }` | End those 30 days now | Who merged, signed in |

- Every `POST` here needs a person signed in to the dashboard, with a passkey or Google, or with single sign-on if that is set up. A token gets `403` with the code `sign_in_first`, also where `APPROVALS_WITHOUT_SSO` is on. The same goes for [My Lockers of removed people](#when-somebody-leaves-the-company).
- The owner of the install can do all of this for every merge. Whoever merged has to own the other locker still.
- Notes come along with their history, trash, links, tags, projects, skills and waiting requests. People join as members, and nobody's role in the other locker changes.
- A note with exactly the same text in both is kept once, if the one in the other locker has every tag, project and date that somebody gave the merged one, and neither ever said anything else or has the status `deprecated`. The merged one goes to the trash, and its links go to the one that stays. That one also takes over the earlier start of the two, so a search as of a past day still finds it, and an undo gives it back. Otherwise both stay.
- Two projects with the same name become one. A skill with a name the other locker has gets a new name.
- Connected apps save into the other locker from then on. Script and backup keys that name the merged locker are ended. Its webhooks stop.
- The merged locker leaves the scheduled backup. Its notes are backed up from then on only if the other locker is in the backup too: nothing puts a locker in it that nobody chose. If it was the only locker in the backup, the whole backup stops until lockers are picked again, and says why. The preview says which (`backup` is `moves`, `stops` or `ends`), and the activity log has a line for the owner. An undo puts it back. Directory groups linked to the merged locker are no longer linked, until an undo. Whom one had put there comes along as if added by hand, and the preview marks them.
- If the other locker deletes old notes by itself, its number of days counts for what came along. The time starts again with the merge, so nothing goes the first night.
- While something is on hold in the merged locker, it cannot be merged. A hold that starts halfway stops the merge where it is, and it goes on when the hold has ended. A hold on either locker stops an undo in the same way. The 30 days go on meanwhile, and the answer names the last day.
- A note that holds a key goes back to its author, as when a team is deleted. So does one with a card or ID number while `SENSITIVE_CHECK` is `block`. History from before a key was taken out does not come along.
- The merged locker is closed. After 30 days it is deleted.
- An undo puts back what came from the merged locker and is still in the other, to the people who had it. Notes written in the other locker since stay there. Ended keys stay ended.
- Whom a directory group had put in the merged locker comes back only if that group can be linked to it again and still has them, and as a plain member. Somebody removed or suspended since does not come back either. The answer says how many.
- Until the 30 days are over, the locker that received cannot be deleted or merged into another.

### When somebody leaves the company

Removing a person deletes their My Locker. The owner can switch on that it is kept instead, so that an admin can turn it into a shared locker. A family is not offered this.

- Everybody is told on the day it is switched on, by a notice and by a line on My Locker. It counts for people removed after that, never for those removed before.
- An admin sees a name, a day and how many notes there are. Never a title or a text.
- While My Locker waits, nothing reads its notes: no AI job, no index rebuild, no export or backup, and no count but that one.
- The notes go into a new locker for the people the admin names, or into a locker the admin manages. The admin who makes a new locker is in it and reads the notes too. The activity log keeps who did it, for whom, and who could read it.
- The trash, the skills, what a note said before, and notes with a key in them stay in My Locker. So do notes with sensitive data, unless that check is off. After 30 days they are deleted.
- Whoever reads a shared note sees nothing of what was done with it before that day, not in its history and not in the activity.
- For 30 days it can be undone. Notes then go back to My Locker, which waits again.
- If the person comes back, an admin opens their account again. Before anything was shared, My Locker is theirs as it was. After that, the shared notes stay shared and the rest is theirs.
- They come back as a plain member of no shared locker but the first one, and nothing they had before the removal works again: no sign-in, token, script or backup key, or connected AI app. Mail that was still waiting to be sent to them is dropped. Send them a sign-in invite. Undoing a merge does not put them back in a locker either.
- Switching it on also saves that a company uses this. After that only the owner's choice under Settings can make it a family, not a `LOCKER_WORDS` saved by an earlier version.
- While somebody is an Auditor or People manager, a family is refused with `roles_held`, and the switch and what waits stay as they are.
- Switching it off deletes every My Locker that waits, so it asks first. Saying that a family uses this does the same: `PATCH /config` with `LOCKER_WORDS` then answers `409` with the code `leavers_waiting`, until it is sent again with `"erase"`. Send the `seen` from that answer as it is: the yes holds only for the people it was about. If somebody more waits by then, nothing is deleted and it asks again. What was shared stays shared.
- A hold does not cover a My Locker, so it does not stop this. It covers the notes from the moment they are shared.
- Somebody your identity provider deletes is only suspended. Remove them here for this to begin.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /leavers` | Whether it is on, who waits, and what was shared. `may_change` as for `GET /moves` | Admin |
| `POST /leavers/settings` `{ "on": true }` | Switch it on or off. `"erase"` confirms that what waits is deleted, with the `seen` from the `409` | Owner, signed in |
| `GET /leavers/preview?id=...&to=...` or `&people=...,...` | How many notes, and who will read them. Changes nothing | Admin |
| `POST /leavers/share` `{ "id": "...", "to": "...", "seen": "..." }` or `{ "id": "...", "name": "...", "people": ["<user id>"] }` | Into a locker that is there, with `seen` from the preview, or into a new one | Admin, signed in |
| `POST /leavers/continue` `{ "id": "..." }` | The next step while the answer is `202` | Who shared it, signed in |
| `GET /leavers/undo?id=...` | What an undo would do. Changes nothing | Who shared it |
| `POST /leavers/undo` or `/leavers/finish` `{ "id": "..." }` | Undo, or end the 30 days now | Who shared it, signed in |
| `POST /leavers/return` `{ "id": "<user id>" }` | Open the person's account again | Admin, signed in |
| `POST /leavers/delete` `{ "id": "<user id>" }` | Give it up. It is deleted at night | Admin, signed in |

## Reviewed notes

In a team with mode `approval`, notes and changes from members and contributors wait on the **Review** screen until an approver or owner decides. The mode can be chosen once someone here has a passkey, Google or single sign-on is set up.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /approvals?view=to_review` or `mine` | What you can decide, or what you asked for | Everyone |
| `POST /approvals/<id>/approve` `{ "version": "..." }` | Say yes to exactly the version the list showed | Approver, signed in |
| `POST /approvals/<id>/reject` `{ "reason": "..." }` | Say no. A reason is needed | Approver, signed in |
| `POST /approvals/<id>/withdraw` | Take your own request back | Its author |
| `POST /approvals/<id>/dismiss` | Remove your own request once it has ended | Its author |

- A save, share or change that waits answers `202` with `"status": "pending"`. If a note was saved but could not be sent for review, the answer is `200` with `not_sent` and the reason.
- Nobody can decide on their own request, and no AI tool can approve.
- If the note changed after it was shown, approving does nothing and you are asked to look again.
- At most 50 requests can wait for one person, and 500 for one team. Decided ones are deleted after 30 days.
- **Signed in** means single sign-on, or a passkey or Google while no `OIDC_` value is set.
- **What this does not stop:** an AI app connected by an approver, an owner or an admin adds without review. For AI apps that should be reviewed, connect them as a member or contributor.

Approvers are told when notes start to wait, then at most once an hour, and once more after 24 hours. A notice holds the team's name, how many wait, who sent the newest one, and a link. It never holds the note.

## Skills

A skill is a name, a description and a text in one locker. [Skills](help/skills.md) explains them from the screen. They are kept apart from notes: `recall`, digests, insights and the graph never show one.

AI apps use three [MCP tools](#mcp-tools). `list_skills` and `get_skill` read. Both give only published skills, from open lockers the person is in, that the person has not switched off. If the same name is in several lockers, none of them is chosen silently.

`save_skill` writes a new skill, or a new version of one. It takes `name`, `description` and `text`, and two optional fields:

- **`locker`**: the value `list_skills` prints: `personal`, the ID of a team, or `company`. Without it, My Locker.
- **`replaces_version`**: needed when the name is already in use in that locker. It must be the number of the published version, otherwise nothing is saved and the answer names the version in use.

| Where | What `save_skill` does |
| --- | --- |
| My Locker | Publishes at once, however the app signed in |
| A shared locker where others can approve | The version waits for approval |
| A shared locker where only this person can approve | Saves their draft. They approve it on **Review**, signed in |

It needs the same right as `remember`. It never overwrites a draft or a waiting version of that person, and it refuses an archived name, a closed or full locker and text that looks like a password or key. The answer gives the name, locker, version and state, never the text. The name the app gave itself is kept with the version as `client`, and is empty when a person wrote it. Any app can choose any name, so it proves nothing.

**Every request below that changes something, unlike `save_skill`, needs a person who is signed in to the dashboard.** AI apps, script keys and other tokens are refused. A script key that may read can read the skills of its own locker.

**A token or a key reads only versions that are or were in use**, also when you wrote the others yourself: an AI app may hold it. Drafts, and texts that wait or were refused, are only for a person who is signed in to the dashboard. A skill that has nothing else does not exist for a token: `404`.

| Request | What it does |
| --- | --- |
| `GET /skills` | The skills you can read, and in `lockers` where you may write one. `waiting_for_me` marks what you can approve, `waiting_mine` what you wrote, `ai_draft_for_me` a draft an AI app saved for you that you can publish yourself. `?archived=1` for archived ones |
| `GET /skills/<id>` | One skill: the version in use, the one that waits with its marked lines, your draft, and what you may do. With a token only the version in use |
| `GET /skills/<id>/versions` | Its newest 100 versions that you may read. Not for script keys |
| `GET /skills/<id>/export` | The published version as a `SKILL.md` file |
| `POST /skills` `{ "locker": { "kind": "team", "team_id": "..." }, "name": "...", "description": "...", "text": "...", "action": "publish" }` | A new skill. `kind` is `personal`, `team` or `company`. `action` is `draft` or `publish` |
| `POST /skills/<id>/versions` `{ "description": "...", "text": "...", "base_version": 3, "action": "publish" }` | A change. `base_version` is the number of the published version you started from, or 0 when none was ever published. `409` if that is not the published one any more |
| `PUT /skills/<id>/versions/<n>` `{ "hash": "...", "description": "...", "text": "...", "base_version": 3 }` | Change your own draft. `hash` is the one of the draft you opened. `base_version` as above: the number of the published version you had in front of you. `409` if either is another one by now, and nothing is saved |
| `DELETE /skills/<id>/draft` `{ "hash": "..." }` | Remove your own draft for good, if it is still the text you read: otherwise `409`. If the skill has no other version, it goes too and its name is free. Withdraw a version that waits first |
| `POST /skills/<id>/versions/<n>/publish` `{ "hash": "...", "base_version": 3, "created_at": 1767225600000 }` | Publish your draft, or send it for approval. `outcome` in the answer says which: `published` or `waiting`. All three are those of the draft you read: its text, the published version it was compared with, and when it was saved. `409` with the code `changed` if one is different by now |
| `POST /skills/<id>/versions/<n>/approve` `{ "hash": "...", "base_version": 3, "created_at": 1767225600000 }` | Say yes to exactly the change you saw, with the same three as above. `409` if one is different |
| `POST /skills/<id>/versions/<n>/refuse` `{ "hash": "...", "base_version": 3, "created_at": 1767225600000, "reason": "..." }` | Say no to exactly the change you saw. A reason of 1 to 500 characters is needed, otherwise `400` |
| `POST /skills/<id>/versions/<n>/withdraw` `{ "hash": "..." }` | Take your own waiting version back. `409` if another one waits by now |
| `POST /skills/<id>/archive` or `/restore` | Take it out of use, or bring it back. For who may, see below |
| `POST /skills/<id>/off` `{ "off": true }` | Switch it off for yourself, or on with `false` |
| `POST /skills/<id>/copy` `{ "locker": { ... }, "name": "...", "hash": "..." }` | A new skill with the same text in the locker you name. `hash` is that of the published version you saw: `409` if it has changed, and with the code `not_published` if the skill is archived. `name` is optional, but the same locker needs another one |
| `POST /skills/import/preview` `{ "file": "..." }` | Read the text of a `SKILL.md` without saving: what is kept, what is dropped, and lines to look at |

- **Who may write one:** whoever [may add a note](#who-may-add) to that locker. There is no separate right.
- **Approval:** in a shared locker, a version waits until another person who may approve there says yes. The one exception: the author is the only active person who may, and is signed in the way approving needs. Otherwise publishing answers `403` with the code `sign_in_alone`, and `needs_sign_in` in `lockers` and `may` is true. Waiting skills are part of the number on **Review** in the dashboard. No email or push message is sent.
- **Author gone:** a version whose author is suspended or no longer in the locker cannot be approved: `409` with the code `author_gone`. It can still be refused.
- **Who may archive and restore one:** in My Locker the owner. In a shared locker whoever may approve there, and the author if they may publish there alone.
- **Hash:** the server makes it, and you send back the one you got with the text. Line ends are saved as `\n`.
- **Versions:** an approved version never changes. A change is a new version, and the published one stays in use while it waits.
- **Name:** 1 to 64 small letters, digits and single hyphens between them. It is unique in its locker, archived skills included, and cannot be changed. Copy the skill to give it another name. Drafts keep their name too, so `name_taken` can mean a draft you cannot see. A name held only by drafts of people who left the locker is free: making a skill with it deletes them.
- **Size:** a description of up to 1,024 characters and a text of up to 32 KiB, with a warning above 500 lines. At most 100 published skills in one locker, and 20 drafts for each person in one locker. Both limits answer `409` with the code `full`. Withdrawing always works, also above 20. `save_skill` also stops when 20 skills of one person wait for approval in that locker.
- **Checks:** [the credential check](#the-credential-check) runs on every save. Suspicious lines and characters that do not show, in the description or the text, are pointed out to the reviewer and do not block. The Skills page takes such characters out of typed, pasted and imported text. The server keeps them.
- **Import:** the file can be up to 64 KB, the text in it up to 32 KB. Only `name`, `description` and the text are kept. Every other field at the top, such as `allowed-tools`, is dropped and listed. Scripts and extra files do not come along.

Changes to skills in shared lockers are in the activity log, without their text. Saving and removing a draft is not.

## Webhooks

A webhook tells a channel in Microsoft Teams, Google Chat, Discord or your own service that notes wait in a team. **Everyone in that channel sees it**, also people who are not in the team. Owners of a team add up to 5 on its page in **Settings > Lockers**, or here:

| Request | What it does |
| --- | --- |
| `GET /team/webhooks?team=<id>` | List them. The full address is never shown again |
| `POST /team/webhooks` `{ "team": "<id>", "format": "discord", "url": "https://..." }` | Add one. `format` is `teams`, `google_chat`, `discord` or `generic` |
| `POST /team/webhooks/test` `{ "team": "<id>", "id": "<webhook>" }` | Send a test, at most one a minute |
| `DELETE /team/webhooks?team=<id>&id=<webhook>` | Remove one. Remove it in the other app too |

For your own service (`generic`) the answer holds a `signing_key`, once. Each request is JSON with `type`, `teamName`, `count`, `url` and a ready `text`. To check that it is real, compute the HMAC-SHA256 of `<X-SB-Timestamp>.<body>` with that key, compare it with `X-SB-Signature` (hex), and refuse old timestamps (in seconds). `X-SB-Delivery` stays the same when one notice is sent twice.

## Connected apps

[Connected apps](help/connected-apps.md) explains how to connect Notion, termynl, calendars and mail. In the API their names are `notion`, `termynl`, `calendar-google`, `calendar-outlook`, `calendar-icloud`, `email-gmail` and `email-icloud`. Everyone may read `GET /integrations`. The rest needs an admin:

| Request | What it does |
| --- | --- |
| `POST /integrations/notion/connect` `{ "token": "...", "workspace": "company", "team": "<team id>" }` | Connect, and choose where its notes go. Without `workspace`, a first connection saves to the owner's My Locker |
| `POST /integrations/notion/layer` `{ "workspace": "company", "team": "<team id>" }` | Send new notes somewhere else |
| `POST /integrations/notion/sync` | Look for changes now |
| `POST /integrations/notion/move` | Bring notes that were synced before to the new place, one page at a time. Owner only. `kept` in the answer: how many of the `refused` a legal hold keeps where they are |
| `POST /integrations/notion/disconnect` | Stop |

- Synced notes belong to the owner of this Brain Locker, so the owner and the admin must both be in the team they name.
- `termynl` has a sign-in instead of a token: `POST /integrations/termynl/start` answers with the address to open and what the dashboard needs to finish. Connect it in the dashboard.
- A token for a different account is refused while notes from the first one are there. Disconnect first.

## Export and import

`GET /export` returns everything you can read: your notes, their links, projects, [skills](#skills) with their versions, and the list of your teams. `?team=<team id>` returns one team. [Backup and restore](help/backup-and-restore.md) covers the same from the screen.

`POST /import` takes that file back. Without more, every note goes to My Locker. With `?restore_teams=1`:

- Each note goes to the team it came from, if you are in it. Otherwise it goes to My Locker and is counted in `redirected_to_personal`.
- In another Brain Locker the teams have other IDs. Add `"team_map": { "<old id>": "<new id>" }` to the file. A value can also be `"personal"`. Check this map in a file that someone else gave you.
- If a team is closed, or you may not add to it, the request is refused and nothing is written. The screen avoids this by sending those notes to My Locker, with `"personal"` in the map.

A note whose ID exists already is skipped. You become the author of what you import. Not restored: earlier versions of notes, dates on tasks, people, roles and settings.

A token or a key gets no note that still waits for approval, except an export token, which is made for whole backups. Skill texts that nobody approved go only to a person who is signed in to the dashboard: every token and key, an export token too, gets only the versions that are or were in use. `skill_versions_left_out` in the answer counts what you would get besides when you are signed in the way you need to be to approve. For an export token it counts the versions that wait or were refused, never drafts.

Skills come back only when a person who is signed in to the dashboard restores the file. With a key or a token they are left out and counted in `skills_need_sign_in`. You become the author, and no approval is taken from the file. In My Locker, and in a shared locker where you are the only one who may approve, a skill is in use again and keeps its history. In any other locker one text comes back and waits for approval: the newest that was in use or waited. If it had neither, or was archived, it comes back as your draft. A draft that is newer than that text is left out, and restoring again does not add it: copy it from the file. Such a skill is counted in `skills_unpublished`, and versions that did not come back in `skill_versions_left_out`. A skill whose name is taken in that locker is left out and counted in `skills_name_taken`. A draft that does not fit, because you already have 20 in that locker, is left out and counted in `skills_drafts_full`. A skill that was in use comes back without it. Publish or discard some drafts and restore the same file again: the draft is then added, if the skill is still in that locker with the same text in use and you have no newer draft or waiting version of it. A skill that got its draft this way is counted in `skills_imported`.

One request handles 40 rows unless you set `limit`, at most 1000. It handles at most 10 skills. Repeat it with `offset`, `edge_offset`, `project_offset` and `skill_offset` from `next_offset`, `next_edge_offset`, `next_project_offset` and `next_skill_offset` in the last answer, until `remaining_entries`, `remaining_edges`, `remaining_projects` and `remaining_skills` are 0. There is [a script that does this](help/git-backup.md#restore-into-lockers). Then press **Index now** in **Settings > Upkeep** to make them searchable by meaning.

## Scheduled backup

[A scheduled backup to your own storage](help/backup-and-restore.md#a-scheduled-backup-to-your-own-storage) explains it from the screen. It was not tried with a real storage provider yet.

| Request | What it does | Who |
| --- | --- | --- |
| `GET /backup-storage` | Whether it is on, the last complete backup, what is running, the last problem, and in `encrypted` the ID of the key the files are encrypted with, or `null`. Never a key | Admin |
| `PUT /backup-storage` | Save it: `endpoint`, `region`, `bucket`, `folder`, `key_id`, `secret_key`, `every` (`day` or `week`), `lockers` (a list of IDs) and `my_locker` (`true` or `false`). Leave the two keys out to keep the saved ones. `encrypt` (`true` or `false`) with `encryption_key` encrypts the files. Leave out `encryption_key` to keep the saved one, and both to change nothing about it | Owner |
| `POST /backup-storage/test` | Write one small file | Owner |
| `POST /backup-storage/run` | Begin a backup now. The hourly work finishes it | Owner |
| `DELETE /backup-storage` | Turn it off and forget the keys. The files stay | Owner |

### An encrypted backup file

[`scripts/open-backup.mjs`](../scripts/open-backup.mjs) opens one file or a whole folder with nothing but Node. This is all another program has to know:

- **The key** is 32 random bytes. Written down it is 64 hex digits or base64.
- **Two values come out of it**, each with HKDF-SHA-256 and an empty salt. With the info `brainlocker backup v1 files`: 32 bytes, the AES key. With the info `brainlocker backup v1 key id`: 8 bytes, which as 16 hex digits are the key's ID.
- **The file** begins with one line of JSON that ends in a line break (byte 10). It has `brainlocker_encrypted_backup` (the version, `1`), `cipher` (`AES-256-GCM`), `key` (the ID of the key it needs), `iv` (12 bytes as hex, random for every file), `backup` (the name of the backup's folder) and `file` (the file's own name).
- **Everything after that line** is the AES-256-GCM output: the encrypted text, then the tag of 16 bytes. The line itself, with its line break, is the additional data, so a change to it is noticed too.
- **Inside** is the same JSON as in a file that is not encrypted.

After opening, compare `backup` and `file` with where you found the file: a file in another's place opens, but says what it really is. `manifest.json.enc` lists the parts with the size and the SHA-256 of the encrypted files, so it shows a missing part and one from elsewhere.

AES with a 256-bit key counts as safe against quantum computers too, and no public key is used here. The connection to your storage is another matter: it is as good as what Cloudflare and your provider agree on.

## Rebuild search

[Updating](help/updating.md#rebuild-the-search-index) has the steps with the button in **Settings > Upkeep**, which appears only when Brain Locker sees that a rebuild is needed. The API can always do it, for example after you added [the locker index](#the-locker-index). No note is lost, and search by words keeps working. It uses AI units for every note.

A free Cloudflare account has room for [about 9,700 pieces of text](help/ai-limit-and-costs.md#when-the-search-index-is-full). An old index counts too until you delete it.

Only the owner can. Paste this in the browser console of your signed-in dashboard, and leave the page open:

```js
const call = async (path) => (await fetch(location.origin + path, { method: "POST" })).json();
await call("/migration/reset");
let r;
do { r = await call("/migration/reembed"); console.log(r); } while (r.ok && !r.done && !r.stalled);
```

It is finished when the last line shows `"done": true`. If it shows `"stalled": true`, look at `stalledReason`:

- `budget`: the free AI units of the day are used up. Run only the last two lines again after 00:00 UTC, without the reset, and it goes on where it stopped.
- `failing`: run them once more. If it stops again, `failedId` names the note it cannot get past, when it knows. Edit that note or move it to the trash.

## Run it offline

```bash
npm ci --legacy-peer-deps
npm run dev:local
```

This runs the real Worker and dashboard at `http://localhost:8788`, with no Cloudflare account. The database is real and local. Search uses a small local model and AI answers are fixed texts, so results differ from a real install. Three more things are missing there: an AI app cannot connect, because `/mcp` and its sign-in are stand-ins, mail cannot be fetched, and nothing runs at night. `npm run smoke` uses the real `/mcp`, sign-in and nightly jobs.

| Command | What it does |
| --- | --- |
| `npm run ux:seed -- solo` | Makes a local example with notes, `3.7-solo`. `team` instead of `solo` makes `3.7-team`, with a second person |
| `UX_BRAIN=3.7-solo npm run dev:local` | Runs with that example |
| `npm run ux:demo` | Makes three examples with invented people, for screenshots: `demo-person`, `demo-family` and `demo-company`. Add `-- demo-family` to make only one. Run it with `UX_BRAIN=demo-family` |
| `npm run ux:shot -- --name=home --caption="Home"` | Takes one screenshot. Optional: `--path=/#trash`, `--viewport=mobile`, `--locale=it`, `--theme=dark` |
| `npm run ux:walkthroughs` | Clicks through the dashboard and takes screenshots |
| `npm run ux:chat` | Runs scripted conversations against the MCP tools |

`ux:shot` and `ux:walkthroughs` need Chrome or Chromium. Screenshots go to a folder under `docs/` that git ignores.

| Command | What it does |
| --- | --- |
| `npm test` | The tests |
| `npm run typecheck` | The type check |
| `npm run smoke` | Runs the built Worker and uses it like an AI app |
| `npm run test:workerd` | The main flows on the local D1 of `workerd`, the engine Cloudflare uses. Run it when you change SQL. The first run downloads a small search model |
| `npm run test:upgrade` | Fills installs with 0.2.0 and 0.3.2, updates them to your code, and goes back. It takes some minutes and needs a clone with our releases before 0.6.0, which are not in this repository: `OLD_RELEASES=<that clone>` |
| `npm run test:eval:full` | The full search benchmark. Run it before you change ranking |
| `npm run help:build` | Builds the pages at `/help/` from `docs/help/`. Run it after you change one |

[CONTRIBUTING.md](../CONTRIBUTING.md) has the rest. `npm run dev` is for local code with Cloudflare's own AI, and needs an account.

## MCP tools

### Memory tools

| Tool | What it does |
| --- | --- |
| `remember` | Save a note. It can say when a fact became or stopped being true |
| `append` | Add a dated update to a note |
| `update` | Replace a note. It can say when the old fact stopped being true |
| `recall` | Search by meaning and by words. With `as_of`, what was true on a past date |
| `brief` | What needs attention: due items, open promises, old facts and new insights |
| `resolve` | Settle one task, date, insight or old fact |
| `digest` | Read the latest automatic summary of a project or tag |
| `history` | The changes to a note, with the text before each one |
| `list_recent` | The newest notes |
| `explore_memory` | Open the Memory Explorer, a panel in the chat to browse and search without changing anything. For apps that support MCP Apps, and only when you ask for it |
| `list_teams` | The teams you are in, with their IDs |
| `list_projects` | Your projects, with descriptions and counts |
| `get_prompt_capsule` | Read a [Prompt Capsule](#prompt-capsules) |
| `get` | Read one note by its ID |
| `forget` | Move a note to the trash |
| `undo` | Take back the last change to a note, or bring one back from the trash |
| `set_status` | Mark a note `canonical`, `draft` or `deprecated` |
| `link` | Connect two notes. It changes neither of them, also with the type `supersedes`: to retire the older note, give it an end date with `update` (`valid_until`), or mark it `deprecated` with `set_status` if it was wrong |
| `unlink` | Remove that connection |
| `connections` | The notes connected to a note |
| `share` | Move a note between My Locker and a shared locker |
| `list_skills` | The [skills](#skills) you can use: name, description, locker, author and version. A word narrows the list |
| `get_skill` | The whole published text of one skill, inside a notice |
| `save_skill` | Save a [skill](#skills). In My Locker it is in use at once, in a shared locker a person approves it first. The app is told to save only when you ask, but Brain Locker cannot check that |

**Time:** a note keeps the dates between which it was true. When it is given an end date, it stays as history, and `recall` with `as_of` answers with what was true on that day.

An AI app has the rights of the person who connected it. No tool can approve notes, approve, archive or delete skills, switch them on or off, delete for good, or manage people and settings.

### Projects

A project says what a note is about. A locker says who can see it. A note can be in several projects. Call `list_projects` to see them, and pass `project` to `remember` or `recall`.

In the API: `GET /projects` (`?counts=1` adds counts), `POST /projects` `{ "name": "..." }`, `PATCH /projects/<id>` and `DELETE /projects/<id>`.

### Prompt Capsules

A Prompt Capsule is a short, fixed text made from notes you chose. It is for people who build their own AI gateway or agent and want the same context in front of every request. Normal use does not need it.

A note is part of a Capsule when it has the status `canonical` and two tags:

- **Which Capsule:** `capsule:core`, or `capsule:project:<project id>`
- **Which place in it:** `capsule-slot:<slot>`. For core: `identity`, `preferences`, `constraints`, `principles`. For a project: `current-state`, `decisions`, `open-questions`

Read one with `get_prompt_capsule`, `GET /prompt-capsules/core` or `GET /prompt-capsules/projects/<project id>`.

- Slots always come in the order above. Use one note for each slot: when two claim the same one, it is left out and named in `duplicate_slots`.
- The text is at most 12,000 characters. What does not fit is left out whole and reported, and `complete` is false.
- A Capsule of a shared locker leaves out a note that is wrong or too long and reports it. One of My Locker answers `409` for a note that is too long on its own.
- The answer has an `ETag` that changes only with its content. Send `If-None-Match` once per session.
- Everyone who can add to a shared locker can put text in its Capsules. Do not treat one as a security policy.
- To take a note out, set its status to `draft` or `deprecated`.
