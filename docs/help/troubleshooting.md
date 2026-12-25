# Troubleshooting

Find what you see, then try the steps in order.

## Signing in

- **"Open Brain Locker at that address."** The page signs in only to the Brain Locker it came from. Follow the link in the message to open the other one, and sign in there.
- **My passkey is not offered.** A passkey works only on the address it was made on. Check that you opened the same address, in a browser that has the passkey.
- **"Not ready yet" after making the first passkey.** Wait two minutes and try again.
- **The setup code is refused.** A new code can take two minutes to arrive. Each code works once.
- **My invite does not work.** It works once, for 7 days, and a newer one replaces it. Ask for a new one.
- **"This Brain Locker can only be used from the networks its owner allows."** Send the owner the address in that message, or go to a network that is allowed, such as the office or the VPN. **You are the owner:** see [If you locked yourself out](security.md#if-you-locked-yourself-out).
- **A way to sign in is gone from the sign-in page, or you were signed out.** The owner may have [turned it off](signing-in.md#turn-a-way-to-sign-in-off-or-on). Use another one, or ask the owner or an admin for an invite.
- **I lost every passkey.** See [Signing in](signing-in.md#if-you-lost-every-passkey).

## AI apps

- **The app cannot connect.** Check that the address starts with `https://` and ends with `/mcp`. Open the address without `/mcp` in a browser: you should see Brain Locker.
- **The app says it cannot register.** Brain Locker accepts 200 new apps a day. Try again after midnight UTC. Apps that are already connected keep working. An app you added but never approved is forgotten after 7 days: remove it in the app and add it again.
- **Opera shows a warning, or the sign-in page does not finish in it.** Connect the app once from another browser. The connection then belongs to the app, not to the browser.
- **Grok Build (was Cursor) does not finish signing in.** Remove the server in the app, add the address again, and complete the sign-in in the browser window it opens. Look for a window that opened behind the others.
- **Claude Code does not show the tools.** Type `/mcp` to see whether it is connected, and sign in there if it asks. A session that was already open may need a restart.
- **It is connected, but the app never uses it.** Tell it to: see [the text to paste](connect-ai-apps.md#tell-the-app-when-to-use-it).
- **It does not know a new tool, such as saving a skill.** Many apps read the list of tools only when you connect them. Disconnect Brain Locker in the app and connect it again. In ChatGPT, open Brain Locker among your apps in **Settings** instead, in a browser, press **Refresh** and start a new chat.
- **Gemini says it has no access to it.** Look at the name you gave it: see [Gemini](connect-ai-apps.md#gemini).
- **"The owner of this Brain Locker does not allow this app."** Or it can read but not save. The owner set [a rule for that app](security.md#ai-app-rules). Ask them.
- **It worked before and now asks to sign in, or says "This app was disconnected."** You disconnected it in **Settings > Sign-in > Your connected AI apps**, the passkey you approved it with was removed, the way you signed in to approve it was [turned off](signing-in.md#turn-a-way-to-sign-in-off-or-on) or refused by a new rule, or an admin set a time after which apps must sign in again. Connect it again.

## Saving

- **"Not saved: this looks like it contains ..."** The text has something like a password or key in it. Take it out and save again.
- **"Save anyway?"** or a refusal because of a card, account or ID number. The owner turned on [the sensitive data check](security.md#sensitive-data-check) for shared lockers. Take the number out, or keep the note in My Locker.
- **"This is being kept for now. Ask the owner."** The owner put [a legal hold](security.md#legal-hold) on it. You can still change it or move it to the trash, but not delete it for good or move it to a locker the hold does not cover.
- **"A name cannot contain a web address."** Take the `://` out of the name of the person or locker.
- **"... is closed."** An admin turned that locker off. Pick another: see [Lockers](lockers.md#open-and-closed-lockers).
- **My note waits for approval.** That locker reviews notes first. You can follow it on the **Review** screen.
- **A banner says a daily limit is used up.** See [AI limit and costs](ai-limit-and-costs.md#everything-else).

## Finding

- **A note I just saved is not found.** Wait a few minutes, or search for a word that is in it.
- **Notes from a backup are not found.** Open **Settings > Upkeep** and make them searchable. Upkeep is only listed when there is something to do.
- **Search matches words only.** The AI units of the day may be used up. It is normal again after 00:00 UTC. If the owner sees **Rebuild search** in **Settings > Upkeep**, press that: see [Updating](updating.md#rebuild-the-search-index).
- **A note is gone.** Look in the trash, in **Settings > Data and retention > History and trash**. It may also have moved to another locker, its locker may be off or merged into another one, or that locker [keeps notes only for a set time](security.md#keep-notes-for-a-set-time).

## Cloudflare ended a request

- **"Cloudflare ended this request."** On the free plan Cloudflare can stop a request that needs too much computing. Wait a moment, then press **Try again**.
- **It happened while saving.** Brain Locker does not save a second time by itself. What you typed is still there. Look whether it was saved, then save again if it was not.
- **It happened in an AI app.** The app then shows an error from Cloudflare, often with the number 503 or 1102. Brain Locker cannot change those words, because the request never came back to it. Ask the app to try again. After a save, ask it first to look for the note.
- **It happens often.** See [AI limit and costs](ai-limit-and-costs.md#the-work-at-night).
- **"The database is not ready yet."** This can happen right after an update. Nothing was changed. Try again in a moment. If it stays, the owner should look at the log of the Worker in Cloudflare.

## Reminders

- **On an iPhone:** add Brain Locker to the home screen first, open it from there, and turn notifications on.
- **Blocked:** allow notifications for this site in the browser's own settings.
- **They stopped after the owner pressed Reset saved keys:** turn notifications off and on again on each device.

## Scripts

- **401:** the key ended, was switched off, was copied wrongly, or may not do this. See [what each tick allows](script-keys.md#what-each-tick-allows).
- **403:** the key may not use that locker, or you may not add notes there.
- **409:** that locker is off. An admin can turn it on in **Settings > Lockers**.

## Check the server

The version is in **Settings > General**, beside **About and source code**. For more, ask for `/health` with any [script key](script-keys.md). The answer shows the version and whether the search index works, and it holds no notes.

```
curl https://YOUR-ADDRESS/health -H "Authorization: Bearer YOUR-KEY"
```
