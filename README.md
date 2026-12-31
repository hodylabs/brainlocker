![Brain Locker](assets/repo_banner.png)

# Brain Locker

Brain Locker is one private memory for you and all your AI apps: save something in one, and the others can find it. It runs in your own Cloudflare account, so your notes stay with you.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hodylabs/brainlocker)

[Website](https://brainlocker.dev) · [Docs](https://docs.brainlocker.dev) · [Help pages](docs/help/index.md) · [Reference](docs/reference.md) · [Privacy](docs/help/privacy.md) · [Report a security problem](SECURITY.md)

Made by HodyLabs.

## What it does

Claude, ChatGPT, Gemini, Grok Build and other AI apps do not know what you told each other. You explain the same projects, plans and preferences again in each one. Brain Locker gives them one place to look things up and to save them.

- **Find by meaning.** Ask in your own words. Search looks at meaning and at exact words, so a note is found even when you wrote it differently.
- **Use it from any app.** AI apps connect through MCP, the standard way to give them tools. You can also use the dashboard in a browser or on your phone.
- **Keep track of time.** A note can hold a date, a task or a promise, and your phone can remind you. A fact can also stop being true, and you can still ask what was true before.
- **Write down how a job is done.** A skill is a page of steps that your AI apps can read, and save for you when you ask. In a shared locker, somebody who may approve there reads it first.
- **Undo.** Every note keeps earlier versions, and a deleted note waits in the trash, 14 days unless you change it.
- **Share only what you choose.** Notes stay in My Locker unless you put them in a shared locker, or a default that you or an admin set does.

![The memories of a small company. Each note shows the app it came from, its locker and who wrote it.](assets/screen-memories.webp)

## Who it is for

- **Yourself:** one memory across your AI apps and devices.
- **A family:** shared plans, addresses and how-tos, next to what stays your own.
- **A company:** what a team knows, with roles, reviewed notes and single sign-on.

It is the same Brain Locker each time. Start alone and add people later. It is free for you and your family, and for a company while fewer than 5 of its people can sign in to Brain Locker. From 5 people on, a company needs a [Business license](COMMERCIAL-LICENSE.md).

## Lockers

A note lives in exactly one locker, and the locker decides who can see it.

| Locker | In a family | Who can open it |
| --- | --- | --- |
| **My Locker** | My Locker | You. In a family, parents too in [two cases](docs/help/lockers.md#family-controls) |
| **Team Lockers** | Shared Lockers | The people you put in each one |
| **Company Locker** | Family Locker | Everyone here |

![The lockers of a family in Settings: My Locker, two Shared Lockers and a Family Locker for everyone.](assets/screen-lockers.webp)

The owner picks the company or the family names, and an admin can turn the shared lockers on and off. If you are alone, you may only ever see My Locker. More: [Lockers](docs/help/lockers.md) and [People and approvals](docs/help/teams-and-approvals.md).

## Put it online

You need a [Cloudflare](https://dash.cloudflare.com/sign-up) account, and a GitHub or GitLab account to hold your copy of the code. You can start on the free plan, which has daily limits. For a team that uses it all day we recommend the Workers Paid plan: see [AI limit and costs](docs/help/ai-limit-and-costs.md).

**1. Press the button** and follow Cloudflare's page. It copies the code to your account and creates what Brain Locker needs. If you have several Cloudflare accounts, it asks which one to use.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/hodylabs/brainlocker)

Free for you, your family, and companies where fewer than 5 people can sign in to Brain Locker. From 5 people on, a company needs a [Business license](COMMERCIAL-LICENSE.md) after 30 days.

The first time, Cloudflare sends you to GitHub to give it access, and may then show a page called "Select a repository". Go back to this page and press the button again.

**2. Fill in the form.** At the top, choose your Git account. Then scroll down to these three fields, and leave the rest as it is:

- **Dimensions:** `512`
- **Metric:** `cosine`
- **SETUP_CODE:** let your password manager make a random password of 40 characters, save it there, and paste it.

Press **Deploy**. It takes about a minute.

**3. Open your new address.** Enter the code and create a passkey. From then on you sign in with your fingerprint, face or screen lock.

That is all. The code works once, and you do not have to delete it anywhere. Now add a second passkey on another device, in **Settings > Sign-in > Your passkeys**: it is your way back in if you lose the first. If you lose them all, see [Signing in](docs/help/signing-in.md#if-you-lost-every-passkey).

If something is different:

- **You are back on the form after pressing Deploy.** Scroll to the top of it: the error is there, in red.
- **"You can create no more than 50 tokens".** Your Cloudflare user already has 50 API tokens. In Cloudflare, open **My Profile > API Tokens** and delete one you do not use. Then press **Deploy** again with another project name, because the first try left an almost empty repository in your Git account. You can delete that one.
- **The page asked for no code, or the code is refused.** In the Cloudflare dashboard, open your Worker, then **Settings > Variables and Secrets**, and add a secret named `SETUP_CODE` with at least 32 characters. Wait two minutes and try again. Until then nobody can get in, you included.
- **"There is nothing here yet".** Cloudflare can say this for about a minute on a new address. Wait, then open it again.
- **Several people will use it.** Look at the end of the build log in Cloudflare before you save many notes. If it does not say that the search index is ready, see [The locker index](docs/reference.md#the-locker-index).

Do you prefer the command line? See [Getting started](docs/help/getting-started.md).

## Connect your AI apps

Every app needs the same address:

```text
https://YOUR-ADDRESS/mcp
```

The app opens a page of your Brain Locker. Sign in, check which app is asking, and agree. For tools in a terminal, one line is enough:

```bash
claude mcp add --transport http brainlocker "https://YOUR-ADDRESS/mcp"
codex mcp add brainlocker --url "https://YOUR-ADDRESS/mcp"
gemini mcp add --transport http brainlocker "https://YOUR-ADDRESS/mcp"
```

[Connecting your AI apps](docs/help/connect-ai-apps.md) has the steps for Claude, ChatGPT, Gemini, Grok Build (was Cursor) and others, and a text that tells an app when to use its memory.

Having connection issues? See [Connecting your AI apps: troubleshooting](docs/help/troubleshooting.md#ai-apps) (Opera warnings, Grok Build sign-in, Claude Code tool visibility).

## Save from elsewhere

- **Notion, termynl, calendars, Gmail and iCloud Mail:** copies of them, next to your own notes. See [Connected apps](docs/help/connected-apps.md).
- **Your browser:** a [bookmark](integrations/bookmarklet.js) that saves the page you are on, or the text you selected.
- **iPhone and iPad:** [a shortcut you make yourself](integrations/ios-shortcuts/README.md), for typing, dictating or sharing.
- **Coding tools:** these look up your project when a session starts. The first five can also save the conversation at the end: [Claude Code](integrations/claude-code-hooks/), [Codex CLI](integrations/codex-cli-hooks/), [Grok Build, was Cursor](integrations/cursor-hooks/), [Devin](integrations/devin-hooks/), [OpenCode](integrations/opencode-plugin/), [VS Code Copilot](integrations/vscode-copilot-hooks/) and [Gemini CLI](integrations/gemini-cli-hooks/).
- **Your own scripts:** a key that can do only what you tick. See [Script keys](docs/help/script-keys.md).

## Help

The same pages are in the app, at `/help/` on your address.

- **Start:** [Getting started](docs/help/getting-started.md) · [Signing in](docs/help/signing-in.md) · [Connecting your AI apps](docs/help/connect-ai-apps.md)
- **Every day:** [Saving and finding](docs/help/saving-and-finding.md) · [Lockers](docs/help/lockers.md) · [People and approvals](docs/help/teams-and-approvals.md) · [Skills](docs/help/skills.md) · [Connected apps](docs/help/connected-apps.md)
- **Look after it:** [Backup and restore](docs/help/backup-and-restore.md) · [A daily copy in git](docs/help/git-backup.md) · [AI limit and costs](docs/help/ai-limit-and-costs.md) · [Updating](docs/help/updating.md)
- **For the owner:** [Logs](docs/help/logs.md) · [Security](docs/help/security.md) · in a company [Account sync](docs/help/signing-in.md#account-sync) · in a family [Family Controls](docs/help/lockers.md#family-controls)
- **When something is wrong:** [Troubleshooting](docs/help/troubleshooting.md)

## Updating

Brain Locker only updates itself if you turn that on. When it can see that a newer version is out, it tells the owner on the Home screen. Download a backup first, in **Settings > Backup > Download everything**.

- **You used the button:** Cloudflare deploys what is in your own copy of the code. On GitHub, add an update button to that copy once, and press it for every new version: see [Updating](docs/help/updating.md#if-you-used-the-deploy-to-cloudflare-button). On GitLab it takes [a few commands](docs/reference.md#update-a-copy-made-by-the-button).
- **You used the command line:** follow [Updating](docs/help/updating.md).

Your notes stay where they are, and the database is brought up to date by itself. If Brain Locker says that search must be rebuilt, see [Rebuild the search index](docs/help/updating.md#rebuild-the-search-index).

## Security and privacy

What protects your notes:

- They are in your own Cloudflare account. The makers of Brain Locker cannot see them.
- You sign in with a passkey, or with your company account if you set that up. A passkey is not a password that can leak.
- The server checks on every request who is asking and which lockers they may open.
- Text that looks like a password or a key is refused. This knows common formats only.
- Text that looks like a hidden instruction to an AI is held back from search until you look at it. This can miss some.

What it does not protect against:

- **Whoever controls the Cloudflare account can read everything**, My Locker included. Notes are not encrypted against that person.
- **An admin can take back a person's account**, and could then sign in as that person. That never works for the owner.
- **An AI app you connect can do almost everything you can**: read, save, change and delete notes. What it reads goes to the company behind it. Connect only apps you trust.
- **Notes are text that an AI reads.** A note from someone else, or from a connected mailbox, can try to give your AI app orders.
- **A skill steers an AI app.** An AI app can save one for you. In My Locker it is in use at once, so read what the app wants to save. In a shared locker a person approves it first. Each skill comes with a notice to ask you before anything risky. That helps, but it cannot guarantee that an AI is never misled.

Your browser also looks for a new version at GitHub. No notes are sent with that. [Privacy](docs/help/privacy.md) says where everything is and what leaves your account.

Found a weakness? Please report it privately: see [SECURITY.md](SECURITY.md).

## For developers

- [Reference](docs/reference.md): API, settings, roles, deployment and MCP tools
- [How it is built](src/ARCHITECTURE.md) and [the dashboard](docs/dashboard-architecture.md)
- [Contributing](CONTRIBUTING.md), and [running it offline](docs/reference.md#run-it-offline)
- [What differs from the project it is built on](docs/FORK.md)

## License

Copyright (C) 2026 HodyLabs LLC.

You can read the code, change it for your own use, and send us changes. Who may use Brain Locker, and for what, is in the [LICENSE](LICENSE):

- **You, your family and friends:** free, for private use.
- **A company with fewer than 5 people in Brain Locker:** free.
- **A company with 5 people or more:** needs a [Business license](COMMERCIAL-LICENSE.md) for each deployment, with unlimited users. The first 30 days of a deployment are free, to try it.

You may not remove the license check, sell Brain Locker, or offer it to others as a service. The license covers the code, not the name or the logo: see [NOTICE](NOTICE). Versions 0.2.0 to 0.5.1 were given out under the GNU AGPL, version 3, and copies of them stay under it.

Brain Locker is built on Second Brain, the project by [Rahil Pirani](https://github.com/rahilp). The parts that come from there are under the MIT license and stay under it. The original notice is in [LICENSE-UPSTREAM](LICENSE-UPSTREAM), and [docs/FORK.md](docs/FORK.md) names the original project and what we changed. Thank you, Rahil.
