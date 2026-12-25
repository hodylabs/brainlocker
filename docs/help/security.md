# Security

Settings for a Brain Locker that more people use: a check for card and ID numbers, warnings about odd activity, rules for AI apps, a list of networks, legal holds, and how long notes are kept. All of them are **off until the owner turns them on**, in **Settings > Security**. Admins and [Auditors](teams-and-approvals.md#what-an-auditor-sees) can see how they are set, but not change them. Each change is in the [activity log](logs.md#the-activity-log).

A company where 5 or more people can sign in needs a [license](license.md). Without one, rules for AI apps, allowed networks, a set time for notes and keeping a My Locker cannot be turned on or extended. What is on goes on working, and you can always turn it off. A legal hold can always be started and ended.

Rules for AI apps, allowed networks, a set time for notes and keeping a My Locker are for companies. [A family cannot turn them on](license.md#what-a-family-cannot-turn-on), but what is on already stays on.

Two more lines on that page are explained elsewhere: [Odd activity warnings](logs.md#odd-activity-warnings), and in a company [When somebody leaves](teams-and-approvals.md#keep-my-locker-of-people-you-remove).

Another check is on from the start, and is not here: Brain Locker refuses text with [a password or key](saving-and-finding.md) that it recognizes, in every locker.

## Sensitive data check

It looks for four kinds of numbers in text on its way to a **shared locker**:

- payment card numbers
- US Social Security numbers
- bank account numbers (IBAN)
- Italian tax codes (codice fiscale)

In **Settings > Security > Sensitive data check**, choose what happens **when one is found**:

- **Warn:** Brain Locker asks "Save anyway?" and saves it only after a yes. An AI app is told to ask the person first, but it gives the answer itself, on that person's behalf, and Brain Locker cannot check that it did ask. To be sure, use **Block**. The activity log says for whom it was saved, in which locker, and which kind of number it was. Never the number.
- **Block:** it is not saved, whatever the person answers.

It covers new notes, changes that bring in a number the note does not have yet, sharing, approvals, skills, the reason for refusing a skill, imports and connected apps. Nobody is there to answer when notes are imported or synced: **Warn** saves those without asking, and **Block** leaves them out and goes on with the rest.

**My Locker is not checked by the sensitive data check.** This is about what gets shared.

### What it misses

It is a safety net for mistakes, not a guarantee. It would rather miss a number than stop people all day. It does not find:

- names, addresses, phone numbers, health information, and ID numbers of other countries
- numbers written in words, in other digits than 0 to 9, or split up in an unusual way, for example over two lines
- a Social Security number without dashes, unless words such as "SSN" are next to it
- a card number right after a word such as "order" or "invoice", or inside a web address
- a card number of an unusual length (14, or 17 to 19 digits), unless a word such as "card" is near
- an Italian tax code in which all digits were replaced by letters, which is rare
- anything in a picture or a file
- what was in a shared locker before you turned it on

Sometimes it also stops a number that only looks like one of these.

## AI app rules

Everybody can connect their own AI apps. Here the owner decides, for each app, what it may do in this Brain Locker:

- **Allowed:** the app can do what the person can do. This is how every app starts.
- **Read only:** it can search and read, but not save or change anything.
- **Blocked:** it can do nothing. Nobody can connect it, and connections that are there already stop.

Open **Settings > Security > AI app rules**. The list shows which apps are used, by how many people, and when last. Not by whom. A rule counts from the app's next request, for everybody. If you allow an app again, it works without signing in again.

The person sees the reason in the app, or on the page where they connect it: the owner of this Brain Locker does not allow it, or lets it only read.

Good to know:

- An app is recognized by the web address its sign-in goes back to, not by the name it gives itself. For Claude, ChatGPT, Cursor and VS Code you see the maker's name. For others you see the address.
- **Apps on a computer share one rule.** Claude Code, Codex and others that run on the person's own computer cannot be told apart. An app that connects with a token falls under it too. The line is called **Apps on a computer, and apps connected with a token**.
- Connections made long ago can be listed as "Older connections without an address". Block those, and people have to connect these apps again.
- Script keys, backup tokens and the dashboard are not touched by these rules.
- It does not decide which AI apps people use elsewhere. Somebody can still copy a note and paste it into any app.

## Allowed networks

With this on, Brain Locker opens only from the networks on your list, such as your office or your VPN.

1. Open **Settings > Security > Allowed networks**. It shows the address you have now.
2. Press **Add my network** for that address, and **Add a network** for the others. A range such as `203.0.113.0/24` works too, and each can have a note. There can be 50.
3. Turn on **Allow only these networks**.

**What it limits:** the dashboard, signing in, the setup page, approving an AI app, and script keys.

**What it does not limit:** AI apps that are already connected, the daily copy in git, and account sync. They reach Brain Locker from their makers' computers, not from your network. To limit AI apps, use [AI app rules](#ai-app-rules).

Someone on another network sees that Brain Locker can only be used from allowed networks, and the address they have now. They can send you that address. Back on an allowed network, they are still signed in.

- **Home and mobile addresses change.** Use this for networks with a fixed address, or for a VPN.
- **IPv6:** add the whole network, which ends in `/64`. A single address changes all the time.
- You cannot save a list that leaves out the address you have at that moment.

### If you locked yourself out

Your own address may change later. You then need to sign in to the Cloudflare account Brain Locker runs in.

1. In the Cloudflare dashboard, open **Workers & Pages**, your Worker, then **Settings > Variables and Secrets**. Add a secret with the name `ALLOWED_NETWORKS` and the value `off`. The list then stops counting.
2. Open Brain Locker and correct the list.
3. Delete that secret in Cloudflare. The list counts again.

In a terminal, the same is `npx wrangler secret put ALLOWED_NETWORKS --name YOUR-WORKER-NAME` with the value `off`, and later `npx wrangler secret delete` with the same names.

## Legal hold

Use a hold when notes may be needed later, for example in a dispute. While it stands, nothing under it can be deleted for good, by anybody. That includes you, the nightly cleanup and connected apps.

1. Open **Settings > Security > Legal hold** and choose **Add hold**.
2. Give it a name and a reason. Admins can read both, so leave out what they may not know.
3. Choose what it keeps: one shared locker, all shared lockers, or what one person wrote in shared lockers.
4. Press **Start the hold**.

Every admin sees a hold in the list, also after it ended: its name, its reason, and which locker or person it is for. That can be a locker they are not in. They see its name, and nothing that is in it.

People can go on working. They can change notes and move them to the trash, and every earlier text stays. When a hold stops something, they read "This is being kept for now. Ask the owner", and what stays as it was. They do not see the name or the reason.

While a hold stands:

- A note under it cannot leave for a locker that the hold does not cover, or for My Locker.
- A shared locker with something under a hold in it cannot be deleted. If a hold starts while a locker is being deleted, the rest of it waits, and the page of the hold says so.
- A locker with something under a hold in it cannot be [merged into another](lockers.md#merge-two-lockers).
- A person under a hold cannot be removed. You can suspend them. If they were removed before, their name and address [cannot be erased](teams-and-approvals.md#erase-a-removed-persons-name).

To end it, open the hold and choose **End**. This alone deletes nothing. From then on the usual cleanup goes on, so notes that are long in the trash can go that night.

### What a hold does not cover

- **My Locker, of anybody.** Also with a hold on that person, and also for a note that they moved there before the hold started.
- What was deleted for good before the hold started.
- Copies outside Brain Locker, such as backups, exports and the daily copy in git.
- Your Cloudflare account. Whoever can sign in there can delete the whole database.

There can be 20 holds at a time. A hold has no end date: it stands until you end it.

## Keep notes for a set time

Each shared locker can let go of old notes by itself. Notes that nobody changed for the number of days you choose go to the trash at night.

1. Open **Settings > Security > Keep notes for a set time** and choose a locker.
2. Type the days, from 30 to 3650, and choose **See what would go**. It shows how many notes would go now.
3. Choose **Save**.

The first notes go 7 days later, and the people in the locker get one notice. The 7 days start again when you make the time shorter. A longer time, or **Turn off**, counts at once.

**What stays:**

- open tasks, also late ones and those without a date
- trusted notes and standing instructions
- decisions with a date still to come
- everything under a [legal hold](#legal-hold)
- skills, and everything in anybody's **My Locker**

Good to know:

- Notes always go to the trash first. You can restore them until [the trash](saving-and-finding.md) is emptied. A restored note starts its time again, and so does one that somebody changes.
- Every admin sees the names of the lockers that have a set time, also of those they are not in. They cannot read those.
- Reading a note does not count as a change. A note that people only look up goes too.
- At most 400 notes go each night, over all lockers together. With many old notes it takes weeks or months.
- A very large note, too big for the trash, stays.
- The activity log and copies outside Brain Locker are not touched.
