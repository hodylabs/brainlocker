# Backup and restore

There are four ways to be safe: Cloudflare's own history, a file you download, a scheduled backup to your own storage, and a daily copy in git. Each protects against something else.

## Download everything now

1. Open **Settings > Backup > Download everything**.
2. Press **Back up as JSON**. This is the file you can restore from.
3. Keep it somewhere private. Everything in it can be read by whoever has it.

**Export as Markdown** makes a file that is pleasant to read, but it cannot be restored.

The file holds what you can see: My Locker and the shared lockers you are in. A locker that is off is left out. It does not hold other people's own lockers, so each person makes their own backup. The [skills](skills.md) in those lockers are in it too, with their versions. Your drafts, and skills that wait or were refused, are in it only when you signed in with single sign-on or a passkey. With a token they are left out, and the page says how many.

**Not in the file:** earlier versions of notes, the trash, people and roles, settings, saved keys and sign-ins, and the [license](license.md#if-you-set-up-brain-locker-anew) of a company. You can always download a backup, with or without a license.

## Bring notes back from a file

1. Open **Settings > Backup > Bring memories back** and press **Restore from backup**.
2. Choose the JSON file. Brain Locker shows how many notes go to each locker, and which ones go to My Locker instead and why. Press **Restore** to start, or **Cancel** to change nothing.
3. If Brain Locker offers **Make searchable**, press it. Until then the notes are there, but search by meaning does not find them.

What to expect:

- Only what is missing is added. A note that still exists, or is in the trash, is skipped, so it is safe to do it twice. It does not undo changes: use the note's own history for that.
- **Notes go back to the locker they came from**, if it is still here, is on, and you may add to it. The others go to My Locker: move them yourself later. Notes from a file that does not name their locker go to My Locker too.
- A second restore does not move notes that are already here. If a note went to My Locker because its locker was off, use **Move to** once it is on again.
- In a different Brain Locker, shared notes go to My Locker, because the lockers there are not the same ones. To put many notes in lockers there, see [restoring into lockers](git-backup.md#restore-into-lockers).
- A restored skill is never more published than it was in the file.
- In a shared locker where others approve too, one text of each skill comes back and waits for approval: the newest that was published or waited. A skill that only had a draft or a refused version in the file, or that was archived, comes back as your draft. The others in the locker do not see it until you send it for approval. The page says how many versions were left out, a newer draft among them. Restoring again does not bring those back, but they are still in the file.
- If you already have 20 skill drafts in a locker, more drafts do not fit and are left out. The page says how many. Publish or discard some, then restore the same file again.
- You become the author of the restored notes, and standing instructions come back as ordinary notes.

## Go back to an earlier moment

Cloudflare keeps the history of your database by itself, at no extra cost. You can go back to any minute of the last **7 days** on Cloudflare's free plan, or **30 days** on the Workers Paid plan (read on [Cloudflare's page](https://developers.cloudflare.com/d1/reference/time-travel/) on 2026-12-22).

This is for a disaster, not for one lost note:

- It turns back **everything, for everyone**. Every note and change made since then is gone, and people, passkeys and keys are as they were. A key you switched off since then works again.
- It needs the owner of the Cloudflare account, and a computer with the command line.

1. Download a backup first, so you keep what is there now.
2. Delete the `SETUP_CODE` secret in Cloudflare, if it is still there: open your Worker, then **Settings > Variables and Secrets**. Do this also if you used the code already. Going back can make a used code work again for a while.
3. Choose a moment just before the problem began, and write it in UTC like this: `2026-01-31T09:00:00Z`. Put that same moment in place of `YOUR-MOMENT` in the next two steps.
4. Check that Cloudflare still has that moment (this shows its bookmark, not your notes): `npx wrangler d1 time-travel info brainlocker-db --timestamp="YOUR-MOMENT"`
5. Go back: `npx wrangler d1 time-travel restore brainlocker-db --timestamp="YOUR-MOMENT"`. Write down the bookmark it prints: with it you can undo this.
6. Right after that, switch off old keys and sign-ins again, if you had done so since that moment. Until you do, they work. If that moment was before the update to 0.7.0 or before the first notification after it, turn notifications off and on again on each device. If that moment was before you made your passkey, you need a new setup code: see [Signing in](signing-in.md#if-you-lost-every-passkey).
7. In the folder with the Brain Locker code, run `npm run deploy`.

If your database has another name, use that one. The search index is separate and is not turned back, so some notes may be found by their words only. A connected app may ask you to connect it again: do that on its card, without disconnecting first. What is already synced stays. The steps to rebuild it are in [Updating](updating.md#rebuild-the-search-index).

## A copy outside Cloudflare, every day

If you lost the Cloudflare account, its history would be gone too. A download protects you, but only if you remember to make one. [A scheduled backup](#a-scheduled-backup-to-your-own-storage) does it for you, and so does [a daily copy in git](git-backup.md), for the shared lockers.

## A scheduled backup to your own storage

Brain Locker can write a backup to a storage bucket of yours once a day or once a week. It is made for storage that speaks the S3 API: Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, or your own server if it is on the public internet. It is off until the owner sets it up, and only the owner can change it. Admins can see how it is doing, and an Auditor when the last one was.

**What is in it:** the lockers the owner picks, and the owner's own My Locker if they tick it. **Nobody else's My Locker is ever in it**, so everybody else still makes their own backup. Drafts, and skills that nobody approved yet, are left out.

**Whoever can read the bucket can read the notes**, unless you [encrypt the files](#encrypt-the-files). Keep the bucket private either way.

### Set it up

1. Make a private bucket at your storage provider, only for this.
2. Make a key for that bucket alone. Brain Locker only ever writes: it never lists, reads or deletes anything there. So give the key the right to write and nothing else, where your provider can do that. For Amazon S3 that is `s3:PutObject`, for Backblaze B2 `writeFiles`. Cloudflare R2 has no such key: pick **Object Read & Write**, for this one bucket.
3. In Brain Locker, open **Settings > Backup > Backup to your own storage** and press **Set up**. Enter the endpoint, region, bucket and both parts of the key. Pick the lockers, and press **Save**.
4. Press **Test**. It writes one small file, `brainlocker-test.txt`, which you can delete.

The first backup starts within the hour. **Back up now** starts one right away.

**Not tried for real yet:** this was built from what the storage providers describe, but not with a real bucket. So do press **Test**, and look in the bucket after the first backup. Then try [to restore from it](#restore-from-it) once.

What to enter, with the region of your own bucket:

- **Amazon S3:** endpoint `s3.eu-central-1.amazonaws.com`, region `eu-central-1`
- **Cloudflare R2:** endpoint `YOUR-ACCOUNT-ID.r2.cloudflarestorage.com`, region `auto`
- **Backblaze B2:** endpoint `s3.eu-central-003.backblazeb2.com`, region `eu-central-003`
- **Wasabi:** endpoint `s3.eu-central-1.wasabisys.com`, region `eu-central-1`

Do not use an Amazon bucket with Object Lock switched on by default: Amazon then asks for something Brain Locker does not send. A bucket in the same Cloudflare account as Brain Locker does not help you if you lose that account.

### Encrypt the files

It is off until you turn it on. Then every file is encrypted before it leaves Brain Locker.

1. In **Settings > Backup > Backup to your own storage**, press **Set up** or **Change**, and tick **Encrypt the files before they leave**.
2. Press **Make a key**. It is made in your browser. If your company makes its own keys, enter one: 256 random bits, as 64 digits and letters from 0 to 9 and a to f, or as base64. A password is refused.
3. Press **Copy** and store the key somewhere else than in the bucket, for example in a password manager. Then tick **I have stored the key** and press **Save**.

**Without this key nobody can open the backup, us included.** It is shown only that one time.

What it protects, and what not:

- Whoever can read the bucket sees when a backup was made, how many files it has, how big they are and which key they need (a short ID that gives nothing of the key away). No notes and no names.
- **Whoever controls the Cloudflare account could still get at the key.** It is kept there, encrypted like the other saved keys, so that the backup can run by itself. That person can read the notes in the database anyway.
- A file that was cut off or changed does not open, in the browser or with the script. The browser also refuses a part that has the name of another part. The same part from another backup it opens: it shows which backup the file is from, but does not compare. The script below compares every file with the list of the backup. **If somebody else can write to the bucket, check the folder with the script before you restore.** A file without `.enc` at the end of its name is not protected against changes.
- Files that were in the bucket before you turned this on stay readable.

**To change the key**, press **Change**, then **Use another key**. Older files keep their old key, so keep that one as long as you keep them. Each file says which key it needs, and so does the screen. If another person becomes the owner, they enter a key of their own.

**To open the files without Brain Locker**, you need the key, Node.js and [one small script](https://github.com/hodylabs/brainlocker/blob/main/scripts/open-backup.mjs). It asks for the key, writes the opened files to a new folder and says what is missing or damaged: `node open-backup.mjs DOWNLOADED-FOLDER NEW-FOLDER`. How the files are made is written down in the [reference](https://github.com/hodylabs/brainlocker/blob/main/docs/reference.md#an-encrypted-backup-file), so another program can do it too.

### How it runs

- It runs with the hourly work, a part at a time. A small Brain Locker is done in one go. A very large one takes many hours, and on Cloudflare's free plan it can take days: with 50,000 notes, about a week. The next one starts after it.
- Each backup has a folder of its own, named after its date. It holds numbered parts and, written last, `manifest.json`, which lists every part with its size, its counts and its SHA-256. Encrypted, all their names end in `.enc`, as in `manifest.json.enc`. **A folder without its manifest is not a complete backup.**
- If the owner leaves a picked locker, or one is closed, the backup waits and says so. It does not go on with less, except when you merge a picked locker into one that you did not pick: then the backup goes on without those notes, and the screen says so before you merge. If it was the only locker in the backup, the whole backup stops until you pick lockers again. Pick the other locker first if you want to keep them in the backup.
- When you turn it off or save other settings, a backup under way stops. One file that is on its way at that moment can still arrive in the old bucket. If that is the manifest, that folder is a complete backup.
- If two backups in a row do not get through, the owner is told once.

### Old backups

Brain Locker never replaces or deletes an older backup, so they add up. Use your provider's own lifecycle rule to delete files after, for example, 90 days. **A note you delete in Brain Locker stays in the older backups until then.**

### Restore from it

1. Download all the parts of one folder that has a `manifest.json`, or `manifest.json.enc` if the files are encrypted.
2. Bring them back with [Restore from backup](#bring-notes-back-from-a-file), one after another, **beginning with `part-0001.json`** (encrypted: `part-0001.json.enc`). Each part is a normal backup file. The order matters for links: a link comes back only when both of its notes are already here. For [encrypted files](#encrypt-the-files), Brain Locker asks for the key once. They are opened in your browser, and the key is not sent anywhere.
3. If you stopped halfway, go on with the first part that did not finish, and then do every part after it in order, also the ones you did before. If you are not sure, begin again with the first part. What is already here is skipped.
