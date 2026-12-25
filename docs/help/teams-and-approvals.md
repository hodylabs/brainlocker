# People and approvals

Everybody is on the **People** screen. An admin opens a person there for their page. Who is in a [locker](lockers.md), and who can add notes to it, is on that locker's page: **Settings > Lockers**.

## Add a person

1. An admin adds them on the People screen with a name and an email address. In a family, the owner can make it a [child account](lockers.md#family-controls), which may be without an address.
2. The admin opens the person, makes a sign-in invite, and sends the link or has it emailed. It works once, for 7 days.
3. The owner of a locker can then add them to it: **Settings > Lockers**, the locker, **People**.

In a company, [the directory](signing-in.md#account-sync) can add people for you, and [its groups](signing-in.md#directory-groups) can give them their lockers.

A company needs a [license](license.md) once 5 people can sign in. The fifth person can always be added, and then there are 30 days to enter one. After that nobody new can be added until it is there, but whoever was in before can be let back in. A family never needs one.

Nobody is asked before being added to a locker. Anyone can leave a Team Locker again. The Company Locker is for everyone, so nobody leaves that one.

## Roles

An **admin** looks after the people and settings of the whole Brain Locker. On top of that, everyone has a role in each shared locker:

- **Owner:** runs the locker: its people, roles, name and rules.
- **Approver:** adds notes, and decides on notes that wait.
- **Contributor:** adds notes, also when members cannot.
- **Member:** adds notes when everyone can.

A role never lets you change someone else's note. Only its author, or an admin who is in that locker, can.

### Make somebody an admin, or end it

Only the owner decides who is an admin, also for somebody new: other admins add people as members. The owner can do both at any time on the person's page under **People**, in the line **Role**, signed in with a passkey, Google or single sign-on. It counts at once, also for their AI apps and script keys.

- **An admin can:** add, suspend and remove people, connect services, and change settings for everybody. In the shared lockers they are in, they count as an owner, and can change, delete and bring back everybody's notes, or move them to their own My Locker.
- **An admin cannot:** read a shared locker they are not in, or anybody else's My Locker. The one exception is the My Locker of a removed person, [if you keep those](#keep-my-locker-of-people-you-remove).
- **Only the owner can:** see [all shared lockers](lockers.md#all-shared-lockers) and join one they are not in. Everybody in it sees who joined and when.
- **How an admin signs in** is only for them and the owner to change, and so is their email address: another admin cannot reset it, remove it or make an invite for it. For your own, be signed in to the dashboard: a token cannot change your address, renew itself or remove your sign-in once you have another way in.
- **Which ways to sign in are on** is for the owner to change. The owner can [let admins do it too](signing-in.md#turn-a-way-to-sign-in-off-or-on).
- **To change somebody's email address,** open the person under **People** and choose **Change email address**. Your own is in **Settings > General**. The new one counts as not confirmed, so a code by email does not sign them in until they confirm it. Only a child account can be without one. If your company directory adds people here, change it there too.
- **When an email address is changed,** by anybody, the old address gets a mail about it, if email is set up. Every open invite for that person ends, because it went out for the old address: make them a new one.
- **If you correct an address** and the person already has a passkey, Google or single sign-on that you do not trust, remove that sign-in too. A new address does not end it.
- **Before you make somebody an admin,** check their email address and the passkeys and the Google or single sign-on link they have, with their dates: another admin could have opened their invite or changed the address.
- **Their sign-in token stops** when they become an admin, because the admin who added them has seen it. So do AI apps they connected with it, and notifications on their devices. Passkeys, Google and single sign-on go on. If they have no passkey, no Google account linked and no single sign-on yet, make them a sign-in invite.
- **Their script keys go on** and then count as an admin's. The question before the change names them, and can switch them off first.
- **Not for:** a child account, somebody suspended or removed (the owner can still end a role of somebody suspended), or an account that is older than the owner's.
- **When it ends:** they stay in their lockers with the role they have there. A locker that nobody else runs stays theirs to run, as its owner. Their backup tokens stop, and so do invites they made that nobody used yet. Services they connected go on.
- **Directory groups** never make anybody an admin and never bring an admin into a locker. When it ends, their groups count for them again.

### Auditor and People manager

Two more roles for companies that only the owner gives, in the same place. One person has one role. Nobody has one until the owner gives it. A family does not have them: a role that is left from before does not count there.

- **Auditor:** sees who changed and read what, the people and the settings, and changes none of it. See [What an Auditor sees](#what-an-auditor-sees).
- **People manager:** adds, invites and suspends members, and sees no settings and no logs. See [What a People manager does](#what-a-people-manager-does).
- **Lockers stay as they are.** They keep the lockers they are in, the Company Locker too, with the role they have there. The role itself opens no other locker, and nobody's My Locker.
- **The role counts only** while they are signed in to the dashboard with a passkey or single sign-on. With Google, a code by email, a token, an AI app or a script key they are a member.
- **Protect their Google account.** Somebody signed in with Google can add a passkey, and with that the role counts. So whoever has a role and uses Google needs two-step verification there.
- **A code by email** signs them in only if the owner turned on **Admins too** for [codes by email](signing-in.md#codes-by-email), as for an admin.
- **When you give one,** their sign-in token stops, and so do AI apps connected with it, notifications on their devices, sign-ins with a code by email, and every open invite for them. Passkeys, Google and single sign-on go on. Check their address and how they sign in first, as for an admin. A former admin also loses what goes [when an admin stops being one](#make-somebody-an-admin-or-end-it).
- **In a company where 5 or more people can sign in, [without a license](license.md#without-a-license),** nobody new can get one of these roles. Ending one always works.
- **When it ends,** they are a member. Invites they made that nobody used yet stop.
- **How they sign in** and their email address are only for them and the owner to change, as for an admin. Admins can suspend and remove them.
- **Directory groups** do not bring them into a locker while they have a role. In a locker their group gave them before, they stay.
- **Before you change "Used by" to a family,** end these roles. Brain Locker names who still has one.

### What an Auditor sees

All of it is to look at. Only the owner and admins change it.

- **Activity:** what was changed in people, settings and every shared locker, also those they are not in. Of notes, only those in lockers they are in: that one was moved, and in which locker, or that an insight was confirmed or dismissed, and by whom. Never a title or text. A skill is named only if they are in its locker.
- **Reads and searches:** who, when, in which shared lockers, through what, and how many notes there. Never the search words, and of My Locker only that it was part of it. This is there while the [read and search log](logs.md#log-who-reads-and-searches) is on.
- **Download:** the same as a file, in **Settings > Logs & SIEM > Download**. Each download is in the activity log.
- **People:** name, email address, role, last use and how each person signs in. Not how many notes somebody has in My Locker.
- **Settings:** Logs & SIEM, Security, Sign-in, email and own storage as they are set, never a key. Of legal holds only how many are open. Not who left.
- **You see that they look:** the first time each day that an Auditor opens the logs, the activity log gets one line about it.

Everything else is as for a member: notes, lockers, search and AI apps.

### What a People manager does

On **People**, a person's page shows only what they may do there.

- **Add person:** a new member starts in no shared locker. The owner of a locker or an admin lets them in. An admin sees who added them, also later.
- **Send invite:** by email only, to the address on the account, and only to somebody who never signed in. The link is shown to nobody. All People managers together can send 50 a day; admins are not limited. Email has to be set up in Settings, otherwise an admin sends the invite. The same goes for everybody whose account is older than this role.
- **Suspend and Restore:** ordinary members, also one whom an admin suspended. Suspending ends their sessions, passkeys and invites, so whoever has only a passkey needs a new invite from an admin. [Some things work again after a restore](#when-someone-leaves). Somebody who comes from your directory they can suspend, but only an admin can let them back in: the directory may have switched them off since.
- **Not for:** the owner, an admin, an Auditor, another People manager, a child account, or themselves.
- They never remove anybody, reset a token, change an address or a role, or decide who is in a locker because of this role. They do not see which lockers people are in, or how many notes somebody has.

## Who can add notes

The owner of a locker picks one on its page in **Settings > Lockers**:

- **Everyone:** all people in it.
- **Only contributors:** contributors, approvers and owners. Members only read.
- **Reviewed first:** notes from members and contributors wait until an approver or owner says yes.

## Reviewing notes

Waiting notes are on the **Review** screen. An approver sees the exact text, and the old text too when it is a change. Rejecting needs a reason, which the author sees.

- Until someone says yes, it is not in the shared locker. Of the people there, only those who review it see it.
- Nobody can approve their own note.
- To approve, sign in with a passkey or Google, or with single sign-on when that is set up. AI apps cannot approve anything.
- [Skills](skills.md#who-approves) in a shared locker wait for a second person, whatever the locker says about notes. If you are the only one who can approve in a locker, your own skill counts right away. One that an AI app saved for you waits on **Review** until you approve it. If your Brain Locker has single sign-on, sign in with that for this, as for approving: a passkey is not enough.
- Notes from connected apps, the weekly insights and the nightly digests are not reviewed, because an admin set those up.

## When someone leaves

- **Leaving a locker:** first move or delete your own notes in it. Afterwards they stay there and you cannot reach them.
- **Suspend** stops a person's access at once. An admin or a People manager can restore them. Whoever had only passkeys then needs a new invite from an admin, because those are gone. Somebody who is an admin, an Auditor or a People manager is restored and invited by the owner only. The owner can also end that role while they are suspended. Then they are a suspended member, whom an admin or a People manager can restore. Until then they are out of the lockers a directory group put them in, unless they are an owner there. After it the group brings them back as a plain member.
- **A restore brings back more than notes:** a linked Google account or single sign-on, their sign-in token, their script keys, and AI apps connected with that token, Google or single sign-on work again. Passkeys do not, nor AI apps connected with a passkey or a code. If somebody should stay out for good, remove them: after that nothing from before works.
- **A company mailbox:** suspend or remove the person here before somebody else gets their mailbox or address. Otherwise that person could sign in as them with a [code by email](signing-in.md#codes-by-email).
- **Remove** deletes the notes in their own locker for good, unless you keep them as described below. The notes they shared stay. So do their name and email address, for the activity log, until you erase them.

### Erase a removed person's name

An admin can erase the name and email address of somebody who was removed: on the **People** screen, press **Removed people** under the list, then **Erase**. This cannot be undone. The activity log then says "Removed person" and a number, also for what happened before, and nobody here can see who it was.

**Not possible:**

- for somebody who is only suspended: remove them first
- while their My Locker still waits, as described below: decide about it first
- while a [legal hold](security.md#legal-hold) is on them, or on something they wrote

**What stays here:**

- what they did and when, and their notes in shared lockers, by "Former member"
- names that somebody typed: in a note, a skill, or the name of a locker, a key or a hold

**What stays elsewhere**, and you have to look after yourself:

- your security system, with everything it already got
- emails, notifications and messages in a channel that were sent
- files somebody downloaded
- your backups, encrypted ones too: they stay as they are, with the name in them
- [Cloudflare's history of the database](backup-and-restore.md#go-back-to-an-earlier-moment), for up to 7 or 30 days. If you go back to an earlier moment, the name is there again: erase it once more.

**With [account sync](signing-in.md#account-sync):** remove them in your directory first. Brain Locker does not keep the address, so it cannot know them again: if they are still in the directory, they are added as a new person with an empty My Locker. The activity log says so.

### Keep My Locker of people you remove

In a company, the owner can turn this on in **Settings > Security > When somebody leaves**. It is off at first. Everybody is told on the day it is turned on, and My Locker says so from then on. It counts for people you remove after that.

The My Locker of a removed person then waits on that page. Admins see a name, a day and the number of notes. Before they share it, they also see how many skills and how many notes in the trash it has. They never see a title or a text. Signed in with a passkey, or with single sign-on if that is set up (then a passkey is not enough), an admin can:

- **Share in a new locker:** give it a name and choose who can read it.
- **Put into a locker:** one you run already.
- **Bring back:** the person's account opens again, with their My Locker as it was. They are a plain member, and in no other shared locker than the Company Locker. No earlier sign-in, key or AI app works again, so send them an invite.
- **Delete:** the notes are deleted for good in the coming night.

Before notes are shared, the screen says who will read them. Notes in the trash, earlier versions, skills and notes with a password or key in them are not shared. Nor are notes with a card or ID number, if [the sensitive data check](security.md#sensitive-data-check) is on. You can undo it for 30 days, unless the person was brought back since. After that, or when you press **Make final**, what was not shared is deleted.

Turning the option off, or changing **Used by** to a family, deletes every My Locker that still waits. The screen asks first.
