# Updating

The person who put Brain Locker online also updates it. With a copy of the code on GitHub, it can also [update itself](#automatic-updates), if the owner turns that on. Your notes stay where they are.

When you update by hand, always download a backup first, in **Settings > Backup > Download everything**. Before you go back to an older version, read [what stops working there](#before-you-go-back-to-an-older-version): some things that are closed now open again.

## If you used the Deploy to Cloudflare button

The button made your own copy of the code, on GitHub or GitLab. Cloudflare puts online what is in that copy. New versions do not get there by themselves, but on GitHub you can add a button for it. You do that once.

### Add the update button (GitHub, once)

1. In Brain Locker, open **Settings > General > Updates** as the owner, at the address you normally use. Enter the address of your copy on GitHub, for example `https://github.com/OWNER/REPO`. You find it in your list of repositories on GitHub.
2. Press **Add the update button on GitHub**. GitHub opens with a new file, and its name and text are filled in. If the large field is empty, paste: the text is on your clipboard too.
3. Press **Commit changes**. Cloudflare now builds the version you already have once more. That is fine.
4. Go back to Brain Locker and press **I already added it**.

If GitHub says that the file exists already, you have the button: just press **I already added it**. Brain Locker only remembers the address of your copy. It has no key for GitHub and cannot look or change anything there.

### Update (GitHub, every time)

1. In **Settings > General > Updates**, press **Download a backup first**, and download it.
2. Go back and press **Update now**. The page of the button opens on GitHub.
3. Press **Run workflow**, tick the box about the backup, and press the green **Run workflow**.
4. After a minute, open the run that appears in the list. Its page says what happened.

What it can say:

- **Done:** Cloudflare puts the new version online in a few minutes. Open Brain Locker once, and it brings the database up to date.
- **Not online yet:** you changed or deleted something in the code yourself, or the version brings a new setting. Read what it says, follow the link, press **Create pull request**, then **Merge pull request**. Until you do, nothing changes. If Cloudflare shows a preview link there, do not open it: it may work on your real notes.
- **Nothing to do:** you have the newest release.

Your names, IDs and own variables in `wrangler.jsonc` stay. It only takes finished releases, and nothing changes unless you press the button or turn on automatic updates. You trust whoever controls the `hodylabs/brainlocker` repository on GitHub, as you did when you installed Brain Locker: an update puts their code online with your notes.

If you see no **Actions** tab, or it says that Actions are disabled, open **Settings > Actions > General** in your copy, choose **Allow all actions and reusable workflows**, and press **Save**. If that choice is grey, the owner of your GitHub organization has to allow it.

If the run says **Done** but the old version stays, look in Cloudflare: open your Worker, then **Deployments**.

### From 0.5.1 or older to 0.6.0

This one update asks you to look, also if you changed nothing. The run says **Not online yet** and names more than 150 files as if you had changed them. You did not: our code on GitHub started anew with 0.6.0, so the button cannot recognize our older files. If you never changed the code yourself, press **Create pull request**, then **Merge pull request**. If you did, look for your own files in the list: the new version replaces them. Later updates are as before.

**A company where 5 or more people can sign in** needs a [license](license.md) from 0.6.0 on. Nothing stops with the update: you have 30 days to enter one. For families, and for companies where fewer than 5 people can sign in, it stays free.

**A family** can no longer turn on what is for companies: single sign-on, account sync, sending logs to a security system, allowed networks, rules for AI apps, and a set time for notes. What is on already stays on, and you can change it and turn it off. See [What a family cannot turn on](license.md#what-a-family-cannot-turn-on).

### Without Settings

If you cannot open Settings, or your version has no **Update now** there yet, do the same on GitHub:

- **Add the button:** download [update-brain-locker.yml](../../integrations/easy-update/github.yml) and open it in a text editor. In your copy, press **Add file**, then **Create new file**. As the name, type `.github/workflows/update-brain-locker.yml`. Paste the text and press **Commit changes**.
- **Update:** open the **Actions** tab of your copy, choose **Update Brain Locker** on the left, and go on with step 3 above.

This file needs version 0.3.0 or newer in your copy. Update an older one once [with commands](https://github.com/hodylabs/brainlocker/blob/main/docs/reference.md#update-a-copy-made-by-the-button). A button you added before keeps working: you do not have to replace it.

### Automatic updates

These are off until the owner turns them on. They only work with a copy on **GitHub**, not on GitLab and not if you used the command line.

1. [Add the update button](#add-the-update-button-github-once) from Settings. That file has your address in it.
2. If you added the button with the file from this page, that address is missing. In **Settings > General > Updates**, press **Download the update file** and replace the text of `.github/workflows/update-brain-locker.yml` in your copy with it. The button keeps working.
3. The next day, look in **Settings > General > Updates**. It shows the day it was last asked. If it still says that GitHub has not asked yet, open the **Actions** tab of your copy and see what the last run says.
4. Set **Automatic updates** to **On**.

Once a day, GitHub then asks your Brain Locker whether the switch is on. If it is off or there is no clear answer, nothing happens. If it is on:

- It writes down when your copy first saw each release, and takes one only 48 hours after that. This gives us time to withdraw a bad release. While a repair such as 0.2.2 waits, 0.2.1 waits with it. The first update therefore comes two or three days after you turn it on.
- If you changed nothing in the code and there is no new setting, the new version goes online. **Nobody looks at it first.**
- Otherwise you get a proposal, once for each release. That run counts as failed on purpose, because GitHub then sends an email, if your GitHub notifications allow it. It goes to one person: whoever set up, changed or last turned on that schedule, so look at the **Actions** tab now and then. Open the run and follow the link. If you do not want that version, leave the proposal's branch where it is: without it, the proposal comes back the next day.

Before you turn it on, know this:

- **No backup is made.** Cloudflare can take the database back to any minute of the last 7 days, or 30 days on the Workers Paid plan: see [Go back to an earlier moment](backup-and-restore.md#go-back-to-an-earlier-moment). That brings back your notes, not the older version of Brain Locker. A copy outside Cloudflare is safer: set up [the daily copy in git](git-backup.md) for your shared lockers, and download a backup now and then for your own.
- **You trust us more.** A release goes online with your notes without you seeing it. The wait helps against mistakes. It does not protect you from somebody who takes over our repository and stays unnoticed for two days.
- **It can stop.** In a public copy, GitHub turns the workflow off after 60 days without any change in the copy, and the button with it. Open the **Actions** tab, choose **Update Brain Locker** and turn it on again. A private copy does not have this limit.
- **The address has to stay right.** If you move Brain Locker to another address, download the file again and replace the old one. If a sign-in page such as Cloudflare Access stands in front of Brain Locker, GitHub cannot ask it.
- The day of the last question is a hint, not proof: anybody who knows your address can ask, and only gets the word on or off. The list of runs in the **Actions** tab is the proof.

To stop, set the switch to **Off**. You can leave the file where it is.

### Not on GitHub

There is no update button for GitLab. It takes a few commands on a computer: see [Update a copy made by the button](https://github.com/hodylabs/brainlocker/blob/main/docs/reference.md#update-a-copy-made-by-the-button). If you never used the Deploy button, go on below.

## If you used the command line

1. Download a backup in **Settings > Backup > Download everything**.
2. Get the new code into the folder you use, for example with `git pull`.
3. In that folder, run:

```
npm install
npm run deploy
```

4. Open Brain Locker once. It brings the database up to date by itself.

You do not have to connect your AI apps again. Only if an app does not see a new tool, disconnect it and connect it once more. In ChatGPT, press **Refresh** instead, in a browser: Brain Locker is among your apps in **Settings** there. Then start a new chat. The owner sees in **Settings > General**, under **Updates**, which version you have and whether a newer one is out. **Check now** looks again. A newer one also shows as a line on the Home screen.

If something is wrong after an update, see [Troubleshooting](troubleshooting.md). It is safer to wait for a repair than to go back.

## Before you go back to an older version

An older version starts on the same database, and your notes are still there. But it does not know the rules that came after it. When you update again, those rules apply again, but what happened in between stays.

**From 0.9.0 to 0.8.5:** termynl stops syncing. Its copies stay. If you update again within 30 days of the last sync it usually goes on. If the card then says that the access has ended, connect it again. To stop for good, disconnect it before you go back.

**From 0.8.5 to 0.8.4:** nothing stops working, and your notes stay as they are. A summary that was hidden because a note behind it was deleted or marked **Wrong** shows again there. One in the trash can be restored, but goes back to the trash when you update again. A note from Notion or your calendar that you deleted can come back once.

**From 0.8.4 to 0.8.3:** nothing stops working. Only the old look comes back.

**From 0.8.3 to 0.8.2:** nothing stops working. **Renew by itself** does nothing there, so enter the text of a renewed license by hand. If the switch was on, it is on again when you update.

**From 0.8.2 to 0.8.1:** nothing stops working. Signing in with a passkey may need a reload of the page again there, and so does signing out.

**From 0.8.1 to 0.8.0:** nothing stops working. Only the repairs of 0.8.1 are gone there.

**From 0.8.0 to 0.7.0:**

- **Some text that waits to be deleted from the search index stays there.** The older version does not know the new list of what still has to go. Deleting that goes on only when you are back on 0.8.0. Brain Locker never shows that text.
- Guessing a short `AUTH_TOKEN` is no longer slowed there, and the published example value works again if you still have it.

If you go back further, what follows comes on top.

**From 0.7.0 to 0.6.0:**

- **An [encrypted backup](backup-and-restore.md#encrypt-the-files) stops there.** The older version cannot open the saved keys, says so, and sends nothing: never a file that is not encrypted. It goes on after you update again. If you enter the keys of your storage there, the older version writes files that are not encrypted. Turn encryption on again after the update.
- **Notifications on your devices do not arrive there.** They come again after you update. But a device that missed five in a row is taken off the list and does not come back by itself: its owner turns notifications on again there, in **Settings > Notifications**. A reminder that was due in between does not come later. No device can turn them on there.
- **Encrypted files cannot be restored there** with the button. Open them with [the script](backup-and-restore.md#encrypt-the-files) first.

If you go back further, what follows comes on top.

**From 0.6.0 to 0.5.1 or 0.5.0:**

- **The [license](license.md) of a company** is not asked for there. It stays in the database, and counts again when you update. The 30 days are not given again.
- **[Auditor and People manager](teams-and-approvals.md#auditor-and-people-manager): end these roles first.** Those versions take somebody with such a role for a plain member. Any admin can then reset how that person signs in, and a directory group can bring them into its locker. Ending the role there changes nothing: it counts again when you update. Only if somebody changed **Used by** to a family there, it does not count, and the owner can end it on the person's page.
- **A [way to sign in that you turned off](signing-in.md#turn-a-way-to-sign-in-off-or-on)** opens again if it is passkeys, Google or single sign-on. If it has to stay closed there, delete the client ID and secret of Google or single sign-on first, or remove those passkeys on the page of each person. Codes and tokens that are off stay off.
- **Who was signed out,** and the AI apps that were disconnected, stay out until they sign in or connect again. Admins cannot use the switches there, whatever you chose. When you update again, what you turned off is off again.
- **Keep a way in that is on here.** Those versions take a way that you turned off here for one that works. So before you turn tokens off there, or remove a passkey or a link of yours, make sure that you have another way in that is on here. Otherwise only [a setup code](signing-in.md#if-you-lost-every-passkey) gets you in after the update.
- **Searches** are in the web address again, where [Cloudflare's own logs](logs.md#cloudflares-own-logs) can keep them if they are on. Our hooks for coding tools go on working. A script of yours that uses `POST /recall` has to use `GET /recall` there.

If you go back further, all of this is the same, and what follows comes on top. Google does not exist before 0.5.0.

**[Google beside single sign-on](signing-in.md#sign-in-with-google):** 0.5.0 and 0.5.1 know one link for each person. For whoever has both, that is single sign-on. This goes for the owner too.

- **Their Google does not open anything there,** nor do the AI apps they connected with it. All of it works again after you update. Whoever has only Google signs in with it as before.
- **Before you go back,** everybody who has both and uses Google needs another way in that they have tried: single sign-on, or a passkey, in **Settings > Sign-in > Your passkeys**. While single sign-on is required, passkeys are refused, so it has to be single sign-on. For the owner, `AUTH_TOKEN` is also enough while tokens are on. If you are locked out as the owner, [use a setup code](signing-in.md#if-you-lost-every-passkey).
- **Removing a sign-in there takes both links,** also when the owner removes their own. They are gone here too. Nobody can add a second one there.

**The [rules for people with single sign-on](signing-in.md#what-people-with-single-sign-on-may-also-use)** and the Google Workspace domains do not count in 0.5.1 or older. They count again when you update, also for whoever signed in meanwhile.

**From 0.5.0 to 0.4.0:**

- **[Google](signing-in.md#sign-in-with-google) and [codes by email](signing-in.md#codes-by-email) do not work there.** Whoever has nothing else cannot sign in until you update again. **Before you go back, add a passkey for yourself**, in **Settings > Sign-in > Your passkeys**, and ask your admins and everybody who uses Google to do the same. Send a new invite to whoever has only codes. If you require single sign-on, passkeys are refused, so make sure that you can sign in with that. If you are locked out as the owner, [use a setup code](signing-in.md#if-you-lost-every-passkey).
- **Who signed in with Google or a code** is signed out there. After you update again, they are signed in as before if less than a day has passed.
- **AI apps that were connected with Google or a code** stop there. They work again after you update, or after they are connected again with a passkey or single sign-on.
- **To take away somebody's access there, suspend them.** That also ends their codes by email here, and so does a new token. Do not only unlink their sign-in: if they have nothing but codes and are signed out, that changes nothing, and they can sign in again after you update.
- **Confirmed addresses:** after you suspend somebody there, give them a new token, change their address or make them an admin, or after they remove their own last passkey there, they have to confirm their address again before they can use codes here.
- **A [merge of lockers](lockers.md#merge-two-lockers) that is being undone:** let it finish first. If 0.4.0 finishes it, the old locker may not come back into the scheduled backup. Afterwards, look at which lockers are picked there.

If you go back further, to 0.3.3 or 0.3.2, all of this is the same, and what follows comes on top.

**From 0.4.0 to 0.3.3:**

- **[Legal hold](security.md#legal-hold): do not go back while you have to keep something.** Nothing is held there. Notes and lockers can be deleted for good, and the trash is emptied after its usual time, from the first night on. A backup does not hold the trash.
- **[AI app rules](security.md#ai-app-rules):** an app you blocked works again, and one that may only read can write again. Before you go back, ask everybody who connected it to disconnect it, in **Settings > Sign-in > Your connected AI apps**.
- **[Allowed networks](security.md#allowed-networks):** the dashboard and script keys work from every network again.
- **[Sensitive data check](security.md#sensitive-data-check):** card numbers and the like go into shared lockers without a question.
- **Admins:** until you update again, every admin can do what only the owner can do in 0.4.0: add another admin, change another admin's email address, unlink their sign-in, invite them again and give them a new token. They can also change **Used by**, but what you chose in 0.4.0 counts again after you update. Nobody but the owner can change the owner. Look at your admins after you update again: whoever was made an admin stays one, and a changed address or sign-in stays too. An invite link that was made for an admin in 0.3.3 still works.
- **The owner in a shared locker:** until you update again, the owner can add themselves to a locker without its people being told, and it is not shown to them later either. It is in the activity log, as an ordinary added person.
- **[Family Controls](lockers.md#family-controls):** parents see nothing of a child's notes. A child can delete a note for good, and when a note is changed, its oldest versions may go. Every admin sees in **Activity** who opened whose locker, and what was answered. A link that invites a child does not say that it is for a child account. They are asked after you update again.
- **[Directory groups](signing-in.md#directory-groups):** everybody keeps the lockers they have. Who is taken out of a group stays in its locker, until you take them out by hand.
- **[Merged lockers](lockers.md#merge-two-lockers):** the notes go to the locker you chose, also if the merge was not done yet. An undo that is not done yet turns back, and ends as merged too. The old locker is deleted within a few nights, and then the merge **can no longer be undone**. If you want it undone, do that first and wait until it is done.
- **[My Locker of people you removed](teams-and-approvals.md#keep-my-locker-of-people-you-remove):** one that waits stays, and nobody can open it or share it until you update again. But if somebody removes that person once more, from a page that was still open, it is deleted. So close Brain Locker everywhere first. If you shared one, **Activity** also shows the owner and admins when that person had shared a note from it before and taken it back, but not the text. If you remove somebody in 0.3.3, their My Locker is deleted at once.
- **Notices:** if you set a time for the notes of a locker just before you go back, notices about waiting requests may not go out. Look at **Review** yourself.
- **Logs, warnings, the backup to your own storage and the set time for notes** stop. Before you go back, download the activity log and a backup.

All of this is the same for 0.3.2. With 0.3.2, a note also loses the day its text was last edited when it was put in the trash there or restored there, and so does one from a backup that was made or put back there.

If automatic updates are on, turn them off first, or the newer version comes back by itself.

Afterwards, everybody who has Brain Locker open should reload the page. A page of the newer version shows settings that the older one does not have, and cannot save them.

**To a version before 0.3.0:** delete the `SETUP_CODE` secret in Cloudflare if it is still there, also if you used the code already: open your Worker, then **Settings > Variables and Secrets**. Such a version does not know every code that was used. Look there once more after you went back: going back to an earlier version in Cloudflare can bring the secret back with it. It may also not know today's way of signing in. A version from before lockers does not know that a locker is closed: its members can read those notes again.

## Check that a release is really ours

You do not need this to update. It is for people who have to check software before they use it. You need the [GitHub command line](https://cli.github.com), signed in with any GitHub account.

**The version.** GitHub signs each release: this version number belongs to exactly this commit, and nobody can move it later. This prints the commit:

```
gh release verify v0.9.0 -R hodylabs/brainlocker
```

If you work with a copy made by `git clone`, `git rev-parse v0.9.0^{commit}` must show the same commit.

**The files.** Releases from 0.6.0 on come with two files: the code as an archive (`.tar.gz`), and a list of the parts it runs (`.cdx.json`). Download them from the [releases](https://github.com/hodylabs/brainlocker/releases) and check each one. In place of COMMIT, put the commit that the first command printed:

```
gh attestation verify brainlocker-0.9.0.tar.gz -R hodylabs/brainlocker --signer-workflow hodylabs/brainlocker/.github/workflows/release-files.yml --source-ref refs/heads/main --source-digest COMMIT
```

It says that the check succeeded, or it ends with an error. Then do not use the file. "Source code" on the same page is an archive that GitHub makes itself, and this check does not work for it.

**What it proves:** the file was made on GitHub's computers, by our public workflow, from exactly the commit of that release, and nobody changed it since. **What it does not prove:** that the code is good or safe. You trust GitHub for the check, and us for what is in the code.

**The list of parts** is an SBOM in the CycloneDX format, which most security scanners read. It names every npm package that runs in Brain Locker, with version, license and hash, and also Second Brain, the icons and the fonts. It leaves out what only builds and tests it, such as `wrangler`, and what Cloudflare runs underneath.

## Rebuild the search index

You need this when Brain Locker says that the index has the wrong size, or after [going back to an earlier moment](backup-and-restore.md#go-back-to-an-earlier-moment). It is also the sure way to remove [text that an older version left in the index](privacy.md#delete-for-good). No note is lost, and search by words keeps working meanwhile. It uses AI units for every note. If **Settings > Upkeep** already says **Continue**, finish that rebuild before you change the index: it goes on from where it stopped, so a new index would miss the notes before that.

1. Make a new, empty index. Use a new name:

```
npx wrangler vectorize create brainlocker-vectors-2 --dimensions=512 --metric=cosine
npx wrangler vectorize create-metadata-index brainlocker-vectors-2 --propertyName=workspace_id --type=string
```

2. The last line only puts a job in a queue. Repeat this until it lists `workspace_id`, which can take a few minutes. Do not go on before that, or some notes stay hard to find:

```
npx wrangler vectorize list-metadata-index brainlocker-vectors-2
```

3. In the file `wrangler.jsonc`, put the new name after `index_name`, then run `npm run deploy`.
4. Sign in as the owner, open **Settings > Upkeep** and press **Rebuild search**. Leave the page open until it says that search is rebuilt. If you close it, press **Continue** there later: nothing is done twice. If it stops twice at the same memory, the page names it: edit that memory or move it to the trash, then press **Continue**. If the AI units of the day are used up, go on after 00:00 UTC. If the search model in your settings does not fit the new index, the button goes back to the one Brain Locker comes with.
5. When search works, delete the old index, because it still holds text of your notes. The first line shows the names of your indexes. `OLD-NAME` is the one that was in `wrangler.jsonc` before step 3, never the new one:

```
npx wrangler vectorize list
npx wrangler vectorize delete OLD-NAME
```

Upkeep is only listed when there is something to do, and only the owner sees this button.
