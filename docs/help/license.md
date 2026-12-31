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
3. Press **Buy a license** beside it, or open [buy.brainlocker.dev](https://buy.brainlocker.dev). Enter the name of your company and the deployment ID. The button fills in the ID.
4. Pay there. It is $299 a year, and tax is added. The sale goes through Link, a service of Stripe.
5. Your license is shown right after you pay. It is a long text that starts with `BL1`. **Bookmark that page:** it always shows your newest license, and we do not email it.

A **yearly** license is for one year, and renews every year until you cancel. A **lifetime** license has no end date and covers all later versions. Lifetime licenses are not sold online. For a question, write to `licensing@brainlocker.dev`.

## Enter it

1. Open **Settings > General > License** and paste the whole text into **License text**.
2. Press **Check**. You see for which company it is, which kind it is and when it ends. Nothing is changed yet.
3. Press **Use this license**. It counts at once, and the activity log has a line about it.

Did your directory send new people while the license was missing? They are switched off until an admin opens **People** and presses **Let them in**, or **Let in** beside one of them, or until your directory switches them on again.

When a yearly license renews, there is a new text on the page you bookmarked. Enter it in the same way, or let Brain Locker do it.

If it is refused, the old one stays as it was:

- **A part is missing:** copy the whole text, from `BL1` to its end.
- **It is for another deployment:** compare the deployment ID in the message with yours.
- **It is for a newer version:** [update](updating.md) first, then enter it again.
- **It ended:** enter the newest one you got. The last day of a license counts to its end, in UTC.

## Renew by itself

With a yearly license there is a switch **Renew by itself** in **Settings > General > License**. It is off until the owner or an admin turns it on. The activity log has a line about each change. Only if that line cannot be written, turning it off works without one.

While it is on, Brain Locker asks us for the next license at night, once a night, from 14 days before the license ends until 30 days after. A yearly license runs 14 days longer than the year you paid for, so that is when it renews. Once it has the new one, it stops asking until the next year. At other times it asks nothing.

- **What is sent:** the license text you have now, to `buy.brainlocker.dev`. It holds the name of your company, the deployment ID and the dates. Cloudflare adds the name of your domain, as it does whenever a Brain Locker asks another server for something. We do not keep any of it.
- **What comes back** is checked like a text you paste. It counts only if we signed it, it is for this deployment, and it ends later than the one you have. Otherwise nothing changes.
- **What you see:** the page says when it last asked and how that went, and the activity log has a line when a new license was entered.

If it did not work, it asks again the next night. You can always paste the text yourself.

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

Nothing from the app, unless you turn on [Renew by itself](#renew-by-itself). Brain Locker checks the license by itself, and asks nobody about it. With that switch on, it sends us the license text you have, around the renewal and at no other time. We never see how many people you are or what you save. Apart from that, we know only what you give us when you buy.
