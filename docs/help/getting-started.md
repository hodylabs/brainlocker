# Getting started

If someone invited you, you only need the invite link: open it, create your passkey, and go to step 3. If this will be your own Brain Locker, start at step 1.

## 1. Put it online

You need a Cloudflare account, and a GitHub or GitLab account to hold your copy of the code. Press **Deploy to Cloudflare** on [the project page](https://github.com/hodylabs/brainlocker#put-it-online) and follow Cloudflare's page.

- The first time, Cloudflare sends you to GitHub to give it access. After that it may show a page called "Select a repository". Go back to the project page and press **Deploy to Cloudflare** again.
- If you have several Cloudflare accounts, choose the one to use.

On the form, choose your Git account at the top. Then scroll down to these three fields, and leave the rest as it is:

- **Dimensions:** `512`
- **Metric:** `cosine`
- **SETUP_CODE:** let your password manager make a random password of 40 characters and keep it there. This is your **setup code**.

Press **Deploy**. It takes about a minute. Then open your new address and go to step 2.

### If the deploy does not start

- **You are back on the form.** Scroll to the top of it: the error is there, in red.
- **"You can create no more than 50 tokens".** Your Cloudflare user already has 50 API tokens. In Cloudflare, open **My Profile > API Tokens** and delete one you do not use. Then press **Deploy** again with another project name, because the first try left an almost empty repository in your Git account. You can delete that one.

### From your own computer instead

You need a Cloudflare account, the [Brain Locker code](https://github.com/hodylabs/brainlocker) on your computer, and Node.js 22.19 or newer. In the folder with the code, run these one at a time. Cloudflare asks you to sign in the first time.

```
npm install
npm run vectors:create
openssl rand -base64 32
npx wrangler secret put SETUP_CODE
npm run deploy
```

The third line prints your **setup code**. Keep it for a moment, and paste it when the fourth line asks for a value. If that line asks whether to create a new Worker, answer yes. The last line prints the address of your Brain Locker.

### Keep the database in the EU or the US

Cloudflare puts a new database near you, but it promises no region unless you ask for one. You can ask **only before the first `npm run deploy`**, and only from your own computer: Cloudflare's button makes the database at once and cannot ask. After that a database cannot be moved. You would need a new Brain Locker, and would restore a backup there.

1. After `npm install`, make the store for keys and sign-ins. Use `us` in place of `eu` for the United States: `npx wrangler kv namespace create brainlocker-keys --jurisdiction=eu`. It prints an `id`. If it asks whether to add this to your configuration, answer no.
2. Open `wrangler.jsonc` in the folder with the code. Add `"jurisdiction"` to the database and that `id` to the store, so that the two parts look like this:

```jsonc
"d1_databases": [
	{ "binding": "DB", "database_name": "brainlocker-db", "jurisdiction": "eu" }
],
"kv_namespaces": [
	{ "binding": "OAUTH_KV", "id": "THE-ID-FROM-STEP-1" }
],
```

3. Go on with `npm run vectors:create` and the lines after it.
4. See what Cloudflare says: `npx wrangler d1 info brainlocker-db --json` names the `jurisdiction`. Brain Locker cannot ask Cloudflare for it, so Settings does not show it.

**This is about the database, not about everything.** Outside that region there can still be:

- **the search index**, which holds the notes as numbers and their full text. Cloudflare has no region to choose for it
- **AI work**, such as sorting, search by meaning and chat, which gets the text it works on
- **Brain Locker itself**, which runs in the Cloudflare data center near whoever uses it, wherever that is
- **Cloudflare's logs**, and short-lived copies of what is in the store for keys and sign-ins

**Not tried for real yet:** this was built from Cloudflare's description (read on 2026-12-24) and from its command line tool, but no Brain Locker was set up this way. Look at step 4 before you save notes.

## 2. Create your passkey

1. Open your address with `/setup` at the end.
2. Enter the setup code and create a passkey. You now sign in with your fingerprint, face or screen lock.
3. In **Settings > Sign-in > Your passkeys**, add a second passkey on another device. It is your way back in if you lose the first.

The code works once. You do not have to delete it in Cloudflare, unless the page after creating your passkey asks you to.

On an address that was only just made, Cloudflare may say "There is nothing here yet" for about a minute. Wait, then open it again.

## 3. Save your first note

Type something on the **Home** screen and save it. Then ask for it in your own words, not the exact ones. A new note can take a moment before it is found by meaning.

## 4. Connect an AI app

This is where it becomes useful: see [Connecting your AI apps](connect-ai-apps.md).

## 5. Put it on your phone

Open your address in the phone's browser and add it to the home screen. On an iPhone, tap the share icon, then **Add to Home Screen**. On Android, open the menu, then **Install** or **Add to Home screen**. Reminders on an iPhone need this step.
