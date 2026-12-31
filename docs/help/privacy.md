# Privacy

Your notes are in your own Cloudflare account, or in the account of whoever runs your Brain Locker. Nothing in them is sent to the makers of Brain Locker.

## Where things are

- **Notes, people and history** are in a database at Cloudflare (D1).
- **Search by meaning** uses a second store at Cloudflare (Vectorize), with the notes turned into numbers. It also holds the full text and the tags of those notes, My Locker included. Of a note from a connected app it holds the beginning.
- **A third store at Cloudflare** (KV) holds settings, sign-ins and connections: for an app such as Notion or a calendar, the name of the account and the IDs of what was fetched. For speed it also has copies of a few things from the database: your list of tags, the standing instructions as numbers, and the text of your [Prompt Capsules](saving-and-finding.md). An outdated copy of a Capsule is gone after an hour.
- **AI work** such as sorting and chat runs at Cloudflare too (Workers AI).
- **Cloudflare's own logs** of requests, if they are on, do not keep your notes. Since 0.6.0 they do not keep what you search for in the dashboard either. A few words can still be in the text of an error: see [Cloudflare's own logs](logs.md#cloudflares-own-logs).
- **Which country:** Cloudflare chooses, unless you asked for [a database in the EU or the US](getting-started.md#keep-the-database-in-the-eu-or-the-us) before the first start. That is about the database only: search and AI have no region to choose.
- **Where the owner signs in with `AUTH_TOKEN`:** a mark for each internet address where it was accepted, kept for about 90 days, so that somebody who guesses there cannot keep the owner out. It is made with `AUTH_TOKEN`, and the address itself is not in it. Somebody who has both the token and the database can still work the address out. Somebody who can read the database can also guess a short `AUTH_TOKEN` there, with nothing to slow them, so [use a long one](signing-in.md#signing-in-with-a-token).
- **Keys you save in Settings** for Google sign-in, single sign-on and email, the addresses of webhooks, the keys of your backup storage and security system, the key that signs notifications, and the secrets of connected apps (Notion, calendars, mail) are encrypted, and the key is kept in a different store at Cloudflare. None of them is ever in an export. An app you connected before this was added is encrypted the next time it syncs, and the key for notifications the next time one is sent.

## Who can read what

- What you put in a shared [locker](lockers.md), the people in it see.
- An admin who is not in a shared locker cannot read it. They see its name if it has [a set time](security.md#keep-notes-for-a-set-time) or [a legal hold](security.md#legal-hold). The owner can see [which shared lockers there are](lockers.md#all-shared-lockers) and join one, and can then read everything in it. The people in it are told, and the locker's page keeps a line about it.
- An [Auditor](teams-and-approvals.md#what-an-auditor-sees) sees the names of all shared lockers, and who changed or read something in them. No note, title or search word, and no number of notes in anybody's My Locker.
- Nobody else here can open an adult's My Locker in Brain Locker, not even an admin. In a family, a parent can let the other parents read theirs.
- The owner and admins see on the **People** screen how many memories each person has in My Locker. It is only a number, with no title or text.
- In a company, the owner can choose that the My Locker of a person who is removed waits, and an admin can then share its notes. My Locker says so beforehand. See [Keep My Locker of people you remove](teams-and-approvals.md#keep-my-locker-of-people-you-remove).
- In a family, parents can open the My Locker of a child account, change what is in it, and get alerts about it. See [Family Controls](lockers.md#family-controls).
- **Whoever controls the Cloudflare account can read everything in the database**, My Locker included, and can get at the saved keys. Nothing is encrypted against that person.
- An admin can take back a person's account, and could then sign in as that person. That never works for the owner. For another admin only the owner can do it.
- Only the owner can change the owner's account.
- The owner can turn on [a log of who reads and searches](logs.md#log-who-reads-and-searches). While it is on, a line at My Locker in Memories says so. For My Locker it says only that something was read and how much, never what. [Warnings about odd activity](logs.md#odd-activity-warnings) tell the owner who did something unusual and how often, never which note.
- An AI app you connect sees what it looks up, and its maker's rules apply to that. Connect only apps you trust.

## What goes elsewhere

- **Connected apps:** Brain Locker contacts only the services an admin connected, and only reads from them.
- **Your browser** looks for a new version at GitHub. No notes are sent with that. These help pages load nothing from elsewhere.
- **The license of a company** is checked here, in your own Brain Locker. Nothing about it is sent to us or anybody else, unless an admin turns on [Renew by itself](license.md#renew-by-itself). Then the license text is sent to us around the renewal, to fetch the next one. See [What we learn about you](license.md#what-we-learn-about-you).
- **Company sign-in**, if the owner set it up, sends you to that company's sign-in page, and Brain Locker checks the answer with it.
- **Notifications** on your device travel through the maker of your browser. You can hide the text of notes in them, in **Settings > Notifications**.
- **Emails** go through the email service the owner chose, if any. They never hold a note.
- **Webhooks**, if a locker has one, post in a channel (Teams, Google Chat, Discord or your own address) that a note waits for approval: who sent it, which locker and how many. The note itself is never in it.
- **Your own storage**, if the owner set up [a scheduled backup](backup-and-restore.md#a-scheduled-backup-to-your-own-storage), gets copies of the lockers the owner picked, and of the owner's own My Locker if they ticked it. Never of anybody else's My Locker. Whoever can read that storage can read them, unless the owner [encrypts the files](backup-and-restore.md#encrypt-the-files).
- **Your own security system**, if the owner set one up, gets [the activity log](logs.md#what-is-sent-and-what-is-not): who did what, when and where. Never the text of a note. If [reads and searches are logged](logs.md#log-who-reads-and-searches), it also gets who read or searched in My Locker, when, with which app and how many notes. Never which note, or what was searched.
- **Your own Sentry project**, if the owner set one up, gets [error reports](logs.md#error-reports): the kind of error and its place in our code. Never a note or a search.
- **Your company's directory**, if the owner set up [account sync](signing-in.md#account-sync), sends names, email addresses and groups here. It can also read the names and email addresses of the people here, but no notes.

## Delete for good

An admin can [erase the name and email address](teams-and-approvals.md#erase-a-removed-persons-name) of somebody who was removed.

A deleted note first waits in the trash. After that it is gone from Brain Locker, but it can still be in backups you made, and for up to 7 or 30 days in [Cloudflare's history](backup-and-restore.md#go-back-to-an-earlier-moment).

Its text leaves the search index too, as a rule within minutes. If Cloudflare does not take the delete at once, Brain Locker tries again at night. One rare case remains: if Cloudflare stops Brain Locker in the middle of changing a note, or its answer that the change was saved gets lost, text of that note can stay in the index.

**Before 0.8.0** this could happen more often, also with deleted notes. Brain Locker never shows that text, though a changed note can still turn up for its old words. Whoever controls the Cloudflare account could read it there. Brain Locker cannot look for such leftovers, because Cloudflare does not let it list what is in the index. The sure way to have nothing left is a new index: [rebuild search into a new index](updating.md#rebuild-the-search-index) and delete the old one, as the last step there says.
