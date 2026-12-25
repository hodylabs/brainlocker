# Lockers: who can see what

A note lives in exactly one locker, and the locker decides who can see it.

- **My Locker** is your own. It is always there.
- **Team Lockers** are for some of you, one for each team. In a family these are called **Shared Lockers**.
- **Company Locker** is for everyone here. In a family it is called the **Family Locker**.

If you use Brain Locker alone, you may only ever see My Locker.

**Who can open a My Locker:** nobody else here can open an adult's, not even an admin. A company can choose that an admin may share the notes of a person who was removed: My Locker then says so in **Settings > Lockers**, and [People and approvals](teams-and-approvals.md#keep-my-locker-of-people-you-remove) says what an admin can do. In a family, a parent can let the other parents read theirs, and parents can open the My Locker of a child account: see [Family Controls](#family-controls).

## Where a new note goes

**Save to** shows the locker before you save, and you can pick another. You choose your usual one in **Settings > Lockers**, under **New memories go to**; until you do, an admin's choice counts. An AI app you connected saves there too, unless you tell it where. So its notes land in My Locker until you or an admin choose another one.

If your usual locker is off, the note goes to My Locker and the screen says so.

## Move a note

**Move to...** in the menu of a note puts a note in another locker. It is moved, not copied: people who can open the new locker see it, and people who could only open the old one no longer do.

Whoever can open a shared locker can also read what its notes said before, as long as it was written in that locker. That goes for people who join later too. If a password was ever in such a note, change the password: taking it out of the note is not enough.

Only the person who wrote a shared note, or an admin who is in that locker, can change, move or delete it. If a locker reviews notes first, yours waits for a yes: see [People and approvals](teams-and-approvals.md).

## Open and closed lockers

**Settings > Lockers** lists every locker you are in and how many people are in each. Press one for its page: its people, who can add notes, its name, and what else you may do there. An admin can make a new one, and turn the Team Lockers on and off in the list and the Company Locker on its page. Before one is turned off, the screen says what is inside. Turning it off deletes nothing:

- Its notes and [skills](skills.md) stay, but nobody finds them, in Brain Locker or in an AI app.
- Nothing can be saved in it. A script or AI app that names it is told that it is closed.
- Script keys, backup tokens and connected apps for it pause until it is on again.
- Its people and their roles stay.
- An admin can open it again at any time, and everything is back.

**Used by** says whether a family or a company uses Brain Locker. It changes what the lockers are called, and a family can use [Family Controls](#family-controls). It also says whether a [license](license.md) can be needed: a family never needs one, a company does once 5 or more people can sign in. **Not said yet** means that nobody has chosen. Notes stay where they are. Only the owner can change it, and can change it back at any time. While a feature for companies is on, turn that off before you choose a family.

## All shared lockers

The owner of this Brain Locker can see which shared lockers there are, also those they are not in: **Settings > Lockers**, **All shared lockers** (in a family, **Family and Shared Lockers**). Sign in with a passkey, Google or single sign-on for it. The list shows each name, how many people are in it, who runs it, and whether it is off, or being merged or deleted. It says nothing about what is in a locker, not even how many notes. Other admins do not have this list.

**Join** puts the owner into a locker. They are a plain member there, but an admin counts as an owner in every locker they are in. So they can then read every note in it, change, delete and bring back everybody's notes, and manage its people and rules.

**Everybody in the locker sees it**, and nobody can switch that off:

- A line on the locker's page says who joined and when, and later when they were out again. It shows the last ten times, also to people who come later.
- Everybody else there gets a notification and an email, if they have those on.
- The activity log has its own lines for it, which also go to [your security system](logs.md#send-logs-to-a-siem).

It is the same when the owner adds themselves in another way, or gets to read a locker by merging it, or by deleting it with its notes going to a locker they are in. Then the people who were in that locker are told, also those who do not come along. They are told as well when only some notes come to the owner: those without a current writer, if such a locker is deleted, or a note with a key in it if it is merged. After a merge is undone, the locker's page says from when to when the owner could read it. When somebody who runs the locker adds the owner, that is an ordinary new person.

A My Locker is not in this list, and nobody can join one. For a child's, see [Family Controls](#family-controls).

## Merge two lockers

Two shared lockers can become one. You need to run both, as the owner of the locker or as an admin who is in it. For some pairs of lockers it has to be an admin, and the screen then says so. The owner of this Brain Locker can always do it, and if they get to read a locker by that, [everybody in it is told](#all-shared-lockers). Sign in with a passkey for this, or with single sign-on if that is set up: then a passkey is not enough. Both lockers have to be on. The Company Locker, or Family Locker, can take another one in, but cannot be merged away.

1. Open **Settings > Lockers**, then the locker that is to go, and press **Merge into another locker**.
2. Choose the locker its notes go to and press **See what happens**. The screen says who will newly read whose notes, how many notes, projects and skills come along, and which keys, groups and webhooks end.
3. Take the tick away from whoever is not to come along, and press the button that names both lockers, such as **Merge Design into Marketing**.

The notes keep their dates and who wrote them, and bring their earlier versions. The trash and waiting requests come along too. A note that is in both with exactly the same text is kept once, unless the one in the old locker has a tag, project or date that the other one lacks, or one of the two was edited or is marked **Wrong**. The one that stays counts from the earlier of the two dates. The one from the old locker goes to the trash, which says why, and an undo brings it back. A note with a password or key in it does not come along: it goes to whoever wrote it. So does one with a card or ID number, if [the sensitive data check](security.md#sensitive-data-check) is set to **Block**.

- **People** who come along can read everything in the other locker, as plain members there. Nobody who was there already gets another role.
- **A connected app** that saved into the old locker saves into the other one from then on. The screen says so, or that it stops.
- **Script keys and backup tokens** for the old locker stop working. Make new ones.
- **The [scheduled backup](backup-and-restore.md#a-scheduled-backup-to-your-own-storage)** keeps these notes only if the other locker is in it too. The screen tells the owner and admins if it is not. A note that went to its writer's My Locker is not in it, except in the owner's own if they ticked that.

You can close the page while it runs. It goes on by itself.

**Undo** is there for 30 days, in **Settings > Lockers**. Before you undo, the screen says what comes back. What was written in the other locker since then stays there, and so does a note you moved on. Keys that ended stay ended. After 30 days, or when you press **Make final**, the old locker is deleted and nothing can be undone.

While something in the old locker is under a [legal hold](security.md#legal-hold), it cannot be merged. A hold on either of the two also stops an undo, and the 30 days go on meanwhile.

## Family Controls

With this, parents can look after what a child keeps in Brain Locker. It is only there while **Used by** says a family, and nobody is a parent or a child until the owner says so.

Parents and the owner find it in **Settings > Family Controls**. It works only when you signed in with a passkey, Google or single sign-on, not with a token and not from an AI app.

### Set it up

1. The owner opens **Settings > Family Controls**, picks a person and chooses **Parent** or **Child**. An owner who wants to see a child's notes makes themselves a parent too.
2. **For a child who is new here**, press **Add a person** and choose **Child account**. The invite says that it is one. Once it is accepted, parents can open the child's My Locker.
3. **Somebody who has an account already is asked.** They see on their own Home screen what parents can see and do, and answer yes or no. Nothing opens before a yes, and a no changes nothing.

An admin cannot be a child account.

### What parents can do

For each child, a parent sees the last 7 days in numbers, from all lockers, and can open:

- **Notes:** read, edit and delete the notes in the child's My Locker. A note from a connected service can only be changed there. **Earlier versions** on a note shows what it said before, and brings one back.
- **Skills:** read them.
- **Trash:** bring back what was deleted.
- **Connected apps:** see which AI apps are connected and when each was last used, and disconnect one.
- **Activity:** what was saved, changed and deleted in the child's My Locker, and to which locker a note was moved. Reads and searches too, while the owner has [the read and search log](logs.md#log-who-reads-and-searches) on.

A child cannot delete a note for good. It waits in the trash like any other note and is removed after the usual time. A note that is too large for the trash cannot be deleted by a child. A parent can, and then it is gone for good.

Changing a note does not lose what it said either. While somebody is a child here, every earlier version of the notes in their My Locker is kept, however many there are. A note that a connected app keeps up to date has the usual number, until the child changes it. After that the usual number counts again, from the next change of a note.

What a parent opens and changes here is in the activity log. Only the owner sees those lines.

### What parents are told

- **Alerts** when a child connects a new AI app, deletes 10 notes or more within an hour, or saves something that looks like a phone number, a home address, or a card or ID number. At most one alert an hour for each child and each kind.
- **A summary** once a week, with numbers.

Neither holds the text of a note. The check for phone numbers and addresses knows common English and Italian ways to write them. It misses others, and is sometimes wrong.

### What it cannot do

Brain Locker decides only which AI apps connect to it. It cannot see or stop what is typed into an AI app, and it does not block apps or limit time on a phone or computer. Use the controls of the device and of the AI app for that.

### Between parents

Parents do not see each other's My Locker. A parent can turn on **Let the other parents read my My Locker**: then every parent here can read their notes, with the earlier versions, and their skills, but not change them. When the owner adds another parent, this turns off for everyone, and each parent chooses again.

### When it ends

- The owner can change a person back to **Neither** at any time.
- **If the owner changes Used by to a company, Family Controls ends at once**, for everyone. If somebody is a parent or a child, the screen asks first. Changing back to a family does not bring it back: the owner says again who is who, and a child who has an account is asked again.

## What My Locker does not protect against

Whoever controls the Cloudflare account can read the whole database, My Locker included. An admin can also take back a person's account, for example when they leave, and could then sign in as them. That never works for the owner, and for another admin only the owner can do it. If others run your Brain Locker, keep that in mind. See [Privacy](privacy.md).
