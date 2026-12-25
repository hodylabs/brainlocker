# Script keys

A script or a shortcut uses a key instead of your sign-in. The key does only what you tick, and it always ends. AI apps such as Claude and ChatGPT do not use keys: they [connect by signing in](connect-ai-apps.md). The hooks you can install next to Claude Code or Codex are scripts, so they do.

## Make a key

1. Sign in with a passkey, Google or single sign-on.
2. Open **Settings > Backup > Keys for scripts** and press **Make a key**.
3. Give it a name, tick what it may do, choose which notes it reaches and when it ends: 30, 90 or 180 days, or 1 year.
4. Copy it. It is shown once.

Tick as little as you can. A key that only saves cannot leak what you know. You can have 10 working keys. **Switch off** ends one at once.

A key can never sign in here, approve notes, delete for good, or manage people and settings.

## Save a note

```
curl -X POST https://YOUR-ADDRESS/capture \
  -H "Authorization: Bearer YOUR-KEY" \
  -H "Content-Type: application/json" \
  -d '{"content":"The spare key is with Sam","source":"script"}'
```

`"ok": true` in the answer means that it was saved. If the same text is already there, the answer is `"ok": false` with `"duplicate": true`, also with status 200. The key needs **Add and change notes**.

A key that may save but not read or download gets the same answer either way, because the other one would tell it what you already have. So with such a key the same text sent twice is kept twice, and the second is marked as a possible duplicate.

## Search

```
curl -X POST https://YOUR-ADDRESS/recall \
  -H "Authorization: Bearer YOUR-KEY" \
  -H "Content-Type: application/json" \
  -d '{"query":"where is the spare key"}'
```

This needs version 0.6.0 or newer. `GET /recall?query=...` still works, but then the words are in the web address, and a log or a proxy on the way can keep that.

The key needs **Read notes**.

## What each tick allows

- **Read notes:** `POST /recall`, and `GET /recall`, `/list`, `/count` and `/brief`
- **Add and change notes:** `POST /capture`, `/append`, `/update`, `/import` and `/vectorize-pending`
- **Move notes to the trash:** `POST /forget`
- **Export:** `GET /export`

Every working key may also ask `GET /health`. Anything else is refused, as if the key did not exist.

## When a key is refused

- **401:** the key ended, was switched off or was copied wrongly, or a tick is missing. If `GET /health` answers 200 with it, the key works and a tick is missing.
- **403** with the code `key_locker`: the key is not for that locker.
- **409** with the code `locker_closed`: that locker is off. An admin can turn it on in **Settings > Lockers**. With the code `changed`, something else changed the note at the same moment: try again.

## From an iPhone or iPad

In Apple's Shortcuts app, make a shortcut with these steps:

1. **Ask for Input**, or **Dictate Text** to speak it.
2. **Get Contents of URL** with `https://YOUR-ADDRESS/capture`. Set the method to POST, add a header `Authorization` with the value `Bearer YOUR-KEY`, and a JSON body with two text fields: `content` (the text from step 1) and `source` (`ios`).
3. **Show Result**, so you see that it worked.

Do not share the shortcut: your key is in it.

## Coding tools

Claude Code, Codex, Grok Build (was Cursor) and others can look up a project when a session starts, and some can save the conversation when it ends. The scripts are in the `integrations` folder of the Brain Locker code, each with its own steps and a note on how far it was tested. They use a script key too, and read your address and key from `~/.config/brainlocker/config.json`.
