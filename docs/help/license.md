# License for companies

Brain Locker is free for you, your family and your friends, for private use, however many you are. You need no license, and nothing on this page is for you. A company needs one when 5 or more people can sign in.

## Who needs one

- **You alone, a family or friends, for private use:** no license. It is free.
- **A company with fewer than 5 people in Brain Locker:** no license. It is free too.
- **A company with 5 or more people in Brain Locker:** a Business license. It covers the whole app, with every feature and unlimited users.

"Company" means every kind of organization, also a club, a school, a charity, or somebody who works for themselves.

**Who counts:** everybody who can sign in, whatever their role, and everybody who is invited. Suspended and removed people do not count, and neither do AI apps and script keys. If your company has several Brain Lockers, or belongs to the same group as another company, all the people in them count together. Your Brain Locker cannot see the others, so please count them yourself.

**One license is for one Brain Locker**, the one with its own database. A second one that stays needs its own license. A copy only for testing, or for trying a backup, needs none for up to 30 days.

The full text is in the files `LICENSE` and `COMMERCIAL-LICENSE.md` that come with the code.

## Say who uses it

A Brain Locker with 5 people can be a family or a company, and it does not guess. While nobody has said it, the owner sees a question at the top of Home from the fifth person on: **Who uses this Brain Locker?** Answer **Family or friends** or **A company**.

- **Family or friends:** that is all. Nothing about a license is shown.
- **A company:** the page **Settings > General > License** appears.
- **No answer for 30 days:** nobody new can be added, and nothing for companies can be turned on, until the owner answers. That is all it takes: a family needs no license and pays nothing. Everything else works.

You can change the answer later in **Settings > Lockers > Used by**. While nobody has said it, turning on a feature for companies, such as single sign-on or account sync, sets it to a company.

### What a family cannot turn on

These features are for companies: single sign-on, account sync, sending logs to a security system, allowed networks, rules for AI apps, a set time for notes, keeping the My Locker of people you remove, and the roles Auditor and People manager. Until 0.5.1 a family could turn on the first six. **What is on already stays on,** and you can change it and turn it off. Only these count as something new, and a family cannot do them: a set time for one more locker or a shorter one, another system to send logs to or one you had paused, linking a directory group to a locker, and confirming an account that was here first.

Everything else is for a family too, also the log of who reads and searches, warnings about odd activity, the check for card and ID numbers, legal holds, and signing in with Google.

## Get a license

1. As the owner or an admin, open **Settings > General > License**. The page is there when **Used by** says a company.
2. Press **Copy** beside **Deployment ID**. It starts with `D-`. It is a random number for this Brain Locker, and says nothing about you or your notes.
3. Write to `licensing@brainlocker.dev` with the name of your company and the deployment ID.
4. We send you a payment link, and then the license. It is a long text that starts with `BL1`.

A **yearly** license is for one year. A **lifetime** license has no end date and covers all later versions.

## Enter it

1. Open **Settings > General > License** and paste the whole text into **License text**.
2. Press **Check**. You see for which company it is, which kind it is and when it ends. Nothing is changed yet.
3. Press **Use this license**. It counts at once, and the activity log has a line about it.

Did your directory send new people while the license was missing? They are switched off until an admin opens **People** and presses **Let them in**, or **Let in** beside one of them, or until your directory switches them on again.

When you renew a yearly license, enter the new text in the same way.

If it is refused, the old one stays as it was:

- **A part is missing:** copy the whole text, from `BL1` to its end.
- **It is for another deployment:** compare the deployment ID in the message with yours.
- **It is for a newer version:** [update](updating.md) first, then enter it again.
- **It ended:** enter the newest one you got. The last day of a license counts to its end, in UTC.

## Without a license

When a company comes to 5 people, or its license ends, nothing stops that day. For 30 days everything works, and the owner and admins see on Home how many days are left. After that, two things wait until a license is entered:

- **Adding new people.** Whoever was in before can always be let back in. Account sync goes on, but new people from your directory come in switched off.
- **Turning on or extending features for companies:** single sign-on, account sync, sending logs to a security system, allowed networks, rules for AI apps, a set time for notes, keeping the My Locker of people who leave, and the roles Auditor and People manager.

**Nobody is locked out, and nothing is deleted.** Signing in, reading, writing, searching, AI apps, download, backup, updates and legal holds go on working. What is on stays on, and you can change it, repair it or turn it off. Only these count as something new even then, and wait:

- **Logs:** adding another system to send them to, or turning one on again that you paused. A new key for one that gets them already does not wait: add it again at the same address with the new key, and it takes the place of the old one.
- **Directory groups:** linking a group to a locker, and confirming an account that was here first.
- **A set time for notes:** for one more locker, or a shorter time.
- **Auditor and People manager:** giving one of these roles to somebody.

That the app goes on working does not replace the license: a company where 5 or more people can sign in still needs one.

While that is so, the buttons for these are off, and the page says why. Whatever changes, repairs or turns off stays on.

The 30 days come once for each Brain Locker. They do not start again when people leave and others come. After the end of a license you get 30 days more. With fewer than 5 people again, nothing waits any more.

## If you set up Brain Locker anew

The same database keeps its deployment ID: after an update, with a new address, or when you go back to an earlier moment. A new database gets a new one, and your license does not fit there. Write to `licensing@brainlocker.dev` with the old and the new ID. You get a new license with the same end date, at no charge.

## What we learn about you

Nothing from the app. Brain Locker checks the license by itself and never asks us, or anybody else, about it. We do not see how many people you are, when you use it or what you save. We know only what you give us when you buy.
