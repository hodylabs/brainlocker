# Changelog

What is new in Brain Locker, newest first. A version number has two parts: ours, then the Second Brain release it is built on, as in `0.2.0.4.2.4`. To install a new version, see [Updating](docs/help/updating.md).

## 0.9.0

- **Connect [termynl](https://termynl.com)**, in the cloud or the one you host yourself. Press **Connect**, sign in there and allow reading. Brain Locker keeps copies of every doc and project you can read in termynl, also those of other people, and looks for changes about once an hour. What you archive or delete there goes here too. Nothing is ever written back. **Disconnect** also ends the access at termynl. See [Connected apps](docs/help/connected-apps.md#termynl).
- **Every app you can connect shows its own logo**, and its name leads to the app.
- **The two buttons of a note on Home** no longer lie on top of each other on a wide screen.
- **The first sync of a connected app goes on until it is done.** It stopped after 200 notes, and you had to press **Sync now** again.
- **A few notes that cannot be read no longer hold up the rest** of a connected app.

## 0.8.5

**What you remove stays removed**

- **A summary no longer repeats a note you deleted or marked Wrong.** Automatic digests and waiting insights made from such a note are hidden from your AI apps and your searches right away. At night the digest goes to the trash, its other notes are free again, and a new digest can be made without the wrong one. One that you edited or marked as canonical stays, with a warning. This also cleans up digests from before the update.
- **A note from Notion or your calendar that you delete stays deleted.** It used to come back when the page or event changed. Restore it from the trash and it syncs again.
- **Disconnecting an app with its notes also removes a note that you had restored from the trash.**
- **A note marked Wrong goes into no new digest.**

**Dates**

- A date that does not exist, such as February 30, is now also refused for "true from" and "true until" and when you ask about the past, with a time zone too. It moved to the next day without a word. For reminders this was fixed in 0.8.1.

**Codex**

- The installer of the Codex hooks follows `CODEX_HOME`.

These repairs come from Second Brain 4.2.8, in our own form.

## 0.8.4

**A new look**

- **The app now looks like [brainlocker.dev](https://brainlocker.dev).** The page you are on is solid orange in the menu, lists run from side to side with a line between two rows, and places with nothing in them are dotted. Home shows bigger numbers, and projects are cells beside each other.
- The page where you approve an AI app, the setup page and the help pages match.
- Light mode is still there, with warmer colors. Choose it in **Settings > General > Appearance**.
- The chart on Home uses the whole width when nothing waits for a decision.
- The labels in the graph can be read in dark mode again.

Nothing about your notes, your settings or the AI apps you connected changes.

## 0.8.3

**Licenses for companies**

- **A Business license can be bought online**, at [buy.brainlocker.dev](https://buy.brainlocker.dev). The button **Buy a license** in **Settings > General > License** fills in your deployment ID. The license text is shown right after you pay.
- **Renew by itself** is a new switch on the same page, for a yearly license. It is off until the owner or an admin turns it on. Then Brain Locker fetches the next license at night, around the renewal, and enters it. For that it sends us the license text you have, and nothing else about you or your notes. With the switch off it sends us nothing, as before. See [Renew by itself](docs/help/license.md#renew-by-itself).
- Personal and family use stays free and needs no license. The same goes for a company with fewer than 5 people.

**Error reports**

- If you connected Sentry, an error that quoted an ID with `4006` or `3036` in it was taken for a used-up AI allowance, and was not reported. Now it is.

## 0.8.2

- **Signing in with a passkey opens Brain Locker again.** Since 0.6.0 the page could say "That did not work. Try again." although the sign-in had worked, and you had to reload it.
- **Signing out clears the page again.** Your session did end, but the page was not loaded anew, so text from before could stay in it, out of sight, until it was closed or reloaded.
- **Back to home** on the Home screen no longer removes the line about the license.

## 0.8.1

- **A disconnected app stays disconnected.** The secret of an app you connected long ago could stay saved when the hourly run encrypted it at the very moment you disconnected the app, or after a disconnect that was cut off. Now the disconnect always wins. After one that was cut off, the app asks you to connect again.
- **A reminder with a date that does not exist is refused.** February 29 in a year without one, month 13 or 25:00 moved to another day without a word. Now whoever wrote it is told, and nothing is saved with the wrong date.
- A digest reads only the notes it was made from when it marks them, instead of the whole locker for each. That saves reads on Cloudflare's free plan.
- A rebuild of search that ran twice at once could forget to delete old text, and so could the clean-up for an imported note whose ID holds a line break.

The refused dates and the cheaper digest come from Second Brain 4.2.7.

## 0.8.0

**Signing in**

- **Guessing a short `AUTH_TOKEN` is slower.** After 10 different short tokens in a minute from one internet address, more of them wait for up to a minute, in the dashboard, for scripts and for AI apps. Passkeys, Google, single sign-on, connected apps and longer tokens are never held up, and the owner is not where they signed in with their token before. It slows a guesser down and does not stop one. See [Failed sign-ins](docs/reference.md#failed-sign-ins).
- If your `AUTH_TOKEN` is short enough to be guessed, **Settings > Sign-in > Token sign-in** now tells you, with what to do. Only the owner sees it.
- **The example value `your_memorable_token_here` no longer works as `AUTH_TOKEN`.** Second Brain's setup form could fill it in, so a Brain Locker that began as a Second Brain may still have it, and everybody can read it on GitHub. If that is yours, set a random value of your own in Cloudflare: it also ends what was made with the example. If token sign-in is off, a new value ends nothing: use a `SETUP_CODE` and tick "end everything else of mine". Your notes are kept. The idea comes from Second Brain 4.2.6.

**People**

- **Change email address** is now a button on a person's page. The question before it says what goes on and what stops, and offers a new sign-in link if they need one. An admin's address is only for the owner and that admin to change, as before.

**Privacy**

- Text of a note could stay in the search index after the note was changed or deleted: when that happened within a minute or two of saving it, when Cloudflare refused the delete, or when a rebuild of search was cut off halfway. The delete is now kept and tried again at night.
- Older versions may have left such text behind, and Cloudflare gives Brain Locker no way to list it. The sure way to get rid of it is a new search index: see [Privacy](docs/help/privacy.md#delete-for-good). Nothing you have to do.
- Optional: did you use **Start over** or a rebuild of search in an older version, and do you want to be certain? Then [rebuild search into a new index](docs/help/updating.md#rebuild-the-search-index) once. It uses AI units for every note.
- The secret of an app you connected long ago is now encrypted also when a disconnect of it stopped halfway. All others already were.

**Access log**

- Every list that shows text of shared notes now names those notes, as search does: patterns, notes that may be out of date, open loops, what is due, decisions, most recalled notes, digests, the short brief an AI app gets, the titles in Activity, requests to approve, and the two previews for admins. Until now the log had only their number. A list of requests in which a note of the approver's own My Locker is linked still names none.

## 0.7.0

Built on Second Brain 4.2.5. From that release come the clickable links and the idea of not paying for repeated failed sign-ins, both in our own form. The other parts were already here.

**Search**

- Search finds more of what you mean. It now looks for the meaning of your whole question, not of its three rarest words, and meaning counts for more beside exact words. In our test with 128 made-up questions kept aside for the end, the right note came first for 78 instead of 46, and was among the first five for 106 instead of 79.
- Notes that match equally well no longer change places when you search again.
- How often a word is in lockers you cannot see no longer plays a part in the order of your notes.
- An old note that answers your question now comes before a new one that only shares a word with it. Asking for "latest", "status" or "now" still makes newer notes count for more.
- The same question asked in other words, or by another AI app, finds the same first note more often: 38% of the time instead of 15%.
- Nothing to set up, and the search index stays as it is. How often the ranking model is asked depends on your questions: in our tests from a tenth less to about half more of the daily AI allowance for each search.

**Access log**

- A line about Home names the shared notes that were on it, as search and lists do. Until now it had only their number.

**Notes that may disagree**

- A check that finds two notes that say different things, such as an old and a new Wi-Fi name. It is off until an admin turns it on in **Settings > Data and retention > AI use**. It never changes a note by itself.
- When an AI app saves a note that is very close to an older one in the same locker, the answer names the older one, so the app can ask you.
- At night, AI looks at up to 20 such pairs. The ones that seem to disagree are on Home under "Needs a decision", with three answers: the new one is right, the old one is right, both are fine. Each can be undone. If a note changed after you opened Home, nothing is done and you are asked again with the new text.
- It uses about 250 AI units a night, and stops at a tenth of the daily limit.
- It can be wrong. The settings page says how often it was in our test. See [Saving and finding](docs/help/saving-and-finding.md#save).

**Backup**

- The files of a backup to your own storage can be encrypted before they leave, with a key that you keep. Whoever controls the Cloudflare account could still get at it. It is off until the owner turns it on. **Restore from backup** asks for the key and opens the file in your browser, and a small script opens it without Brain Locker. See [Encrypt the files](docs/help/backup-and-restore.md#encrypt-the-files).

**Security**

- The dashboard runs scripts only from its own files, cannot be shown inside another page, and talks only to its own address and to GitHub for the version check. The browser enforces this.
- The dashboard no longer connects to a Brain Locker at another address. If you had one saved, the sign-in page gives you a link to open it there.

**People**

- An admin can erase the name and email address of a removed person. The activity log then says "Removed person" and a number. Not while a legal hold covers them or their My Locker waits. See [Erase a removed person's name](docs/help/teams-and-approvals.md#erase-a-removed-persons-name).

**For companies**

- While a company waits for a license, the buttons that would be refused are off, on the pages of features for companies too, and the page says why. Changing, repairing and turning off what is on works as before. When you choose a role, Auditor and People manager say that they wait.
- Somebody from your directory who waited for a license now has **Let in** in their line under **People** once there is one, and the line says that an admin can let them in.

**Signing in**

- **Changed:** nobody can remove their own last passkey if it is their last way in. An admin can still do it for them.
- While the settings of single sign-on are incomplete for a moment, an app that somebody connected another way waits and is no longer disconnected.
- When two People managers invite the same person at the same moment, the later link works.
- While sign-in with a token is off and only Google is linked, the owner's own page under **People** shows "Remove Google" and no longer "Remove sign-in" as well. Both did the same.

**Help**

- [Privacy](docs/help/privacy.md) now says that the search index holds the full text of notes, and what the third store at Cloudflare holds. [Logs](docs/help/logs.md#download-the-activity-log) says that every admin can export what they see of the activity log.

**Privacy**

- The key that signs notifications is now encrypted like the other saved keys. It moves the next time a notification is sent, and your devices stay subscribed.
- The help says how to keep the database of a new install in the EU or the US, and what stays outside. See [Getting started](docs/help/getting-started.md#keep-the-database-in-the-eu-or-the-us).

**Everything else**

- **Clickable links:** a new switch in **Settings > General** makes web addresses in notes open in a new tab. It is off, and counts for one browser. A link always shows the address it really opens. The idea and the first version are by [@robertovg](https://github.com/robertovg) in Second Brain. See [Links in notes](docs/help/saving-and-finding.md#links-in-notes).
- **An old key that keeps trying** no longer costs database reads each time: after 50 refusals in a minute the same answer comes from memory. Nobody is refused because of their internet address. See [Failed sign-ins](docs/reference.md#failed-sign-ins).
- Cards of very long notes with many brackets or blank lines appear faster.
- The optional limit on new AI apps per address (`REGISTER_LIMIT`) now counts an IPv6 home or company as one.
- People no longer says "Never used" about somebody who signs in with a passkey, Google, single sign-on or an AI app. When only their first sign-in is known, it says nothing.
- An admin's Settings no longer ask for what only the owner gets, such as automatic updates.
- A page in Settings with something left to do now says "To do". "Set up" there means that it is done.
- A fact that became true today can also end today.
- A long download of the activity log on the free plan goes on by itself until it is complete. If it cannot, the page and the last line of the file say so. Scripts: see `after` in the [reference](docs/reference.md).
- After going back to an older version, a kind of notification that version does not know no longer holds up the others. This counts from this version on.
- Account sync no longer changes the name of an account that was here first until the owner confirms it. Accounts linked with 0.3.3 or older go on as they were.
- When account sync is refused because an address is taken, the answer says who can help.

## 0.6.0

Built on Second Brain 4.2.4.

**License**

- **Brain Locker stays free for you and your family,** and for companies where fewer than 5 people can sign in to Brain Locker. From 5 people on, a company needs a Business license: see [License for companies](docs/help/license.md).
- The code is now under the [Brain Locker License](LICENSE) and no longer under the GNU AGPL. You can still read it and change it for your own use. Copies of 0.2.0 to 0.5.1 stay under the AGPL.
- Our code on GitHub starts anew with this version, so the update from an older one asks you to look once. See [From 0.5.1 or older to 0.6.0](docs/help/updating.md#from-051-or-older-to-060).

**Signing in**

- The owner can turn passkeys, Google and single sign-on off and on again, each on its page in **Settings > Sign-in**, as codes by email and tokens could be already. Nothing changes until you use a switch, and nothing you set up is deleted, nor anybody's passkeys and links. See [Turn a way to sign in off or on](docs/help/signing-in.md#turn-a-way-to-sign-in-off-or-on).
- Turning one off signs out whoever used it and stops the AI apps connected with it. The page first says for how many people it is the only way in.
- Nobody can turn off the last way in that works for the owner. Google and single sign-on count only when the owner is signed in with it, because its secret may have expired.
- An AI app that a sign-in rule refused stays disconnected, also when the rule is lifted later. Connect it again to use it.
- A sign-in that ended while something was being saved, such as a new passkey, no longer lets that change through.
- "Admins may change sign-in methods" is a new switch, off until the owner turns it on. Admins can then use the switches, never the keys and secrets. They can turn nothing off unless `AUTH_TOKEN` still lets the owner in, or a passkey the owner used at that address in the last 30 days.
- While `AUTH_TOKEN` does not sign the owner in, only the owner can require single sign-on, and only signed in with it. Where it is required already, nothing changes.
- Every other change that could lock the owner out now asks the same: turning tokens off, removing a passkey, ending their own sign-in, and deleting or changing the settings of Google or single sign-on. Until now a link was enough for some of them, even one that no longer worked. A passkey does not count while the key for saved settings is lost, because it cannot sign in then.
- When Google or single sign-on is the owner's only way in, its page says so before new values are saved.
- A setup code now also works when single sign-on is required and the activity log cannot be written.
- Turning codes by email off now asks first. Turning tokens or codes off also works when the activity log cannot be written, and says so.
- The email with a sign-in invite no longer says that an admin sent it.
- When somebody's email address is changed, by an admin, themselves or account sync, their open invites end and they need a new one.

**Google and single sign-on on one account**

- One person can link Google and single sign-on, one of each, and use either. Removing one leaves the other, and ends only the sessions and AI apps that came through it. When an admin removes somebody's sign-in, both go. Nobody can remove their Google if it is their last way in. See [Sign in with Google](docs/help/signing-in.md#sign-in-with-google).
- New sign-in rules once single sign-on is set up: whether people who have it may also use passkeys, Google and codes by email. Everything stays allowed until the owner changes it. See [What people with single sign-on may also use](docs/help/signing-in.md#what-people-with-single-sign-on-may-also-use).
- **Google Workspace domains,** on the page of Google and without single sign-on too: Google is accepted only for accounts of the organizations you enter. Before you save, the page says whom that shuts out. Empty at first, so any Google account works. See [Only accounts of your organization](docs/help/signing-in.md#only-accounts-of-your-organization).
- When a passkey, Google or single sign-on is added to your account, the dashboard says so, and a mail goes to your address if it is confirmed and email is set up.
- Before you go back to 0.5.1 or older: whoever has both signs in there with single sign-on, and these rules do not count there. See [Before you go back](docs/help/updating.md#before-you-go-back-to-an-older-version).
- **Changed:** an accepted invite ends every passkey and link the account had before, also links with a former provider. A token and codes by email stay, and the invite says so about the token. The page of a person now shows such a link, and an admin can remove it.
- **Changed:** a passkey, Google or single sign-on is added only if the activity log can be written. A setup code still works without it.

**An email address for every account**

- **Changed:** adding somebody needs an email address, on the People screen and with `POST /team/members`. An address can be changed but no longer emptied. A directory may still add somebody without one. A child account may be without one.
- Whoever has none is asked for it in the dashboard and works as before. Admins see who has none, and which addresses are not confirmed. Account sync that sends no address no longer empties the one here. See [Your email address](docs/help/signing-in.md#your-email-address).

**People**

- The owner can give somebody one of two new roles, on their page under **People**, where the line **Role** replaces the button "Make admin". It counts only when they are signed in with a passkey or single sign-on. See [Auditor and People manager](docs/help/teams-and-approvals.md#auditor-and-people-manager).
- An Auditor looks and changes nothing: the activity of all shared lockers (of notes only in lockers they are in), who read and searched, the people, the settings, and the log as a download. They see no note, title or search word there. The activity log says when an Auditor opened the logs. See [What an Auditor sees](docs/help/teams-and-approvals.md#what-an-auditor-sees).
- A People manager adds members, invites them by email, and suspends or restores them. They see no invite link or token, and reach ordinary members only. All of them together can send 50 invites a day. Who they add starts in no shared locker. See [What a People manager does](docs/help/teams-and-approvals.md#what-a-people-manager-does).
- The warning about a new admin also comes when somebody is given one of these roles.
- Only the owner can restore a suspended admin, Auditor or People manager. Until now, an admin could restore another admin. The owner can also end the role while the person is suspended.

**Dashboard**

- What you search for in the dashboard is no longer in the web address, where Cloudflare's own logs could keep it. Our hooks for coding tools do the same after you install them again. With an older Brain Locker they still work, and then the words are in the address as before. A key that has ended never causes that.

**For companies**

- A company where 5 or more people can sign in needs a license from this version on. Families, single people and companies below that need none. An owner or admin enters it in the app, which checks it by itself and asks nobody.
- **Used by** in **Settings > Lockers** says "Not said yet" until the owner chooses. With five people, Home asks once whether a family or a company uses this. Turning on something for companies also says that a company does. While something for companies is on, "Family or friends" cannot be chosen, and the message names what to turn off first.
- **Changed for families:** where "Family or friends" is chosen, these can no longer be turned on: single sign-on, account sync, sending logs to a security system, allowed networks, rules for AI apps, and a set time for notes. What is on already stays on, and can be changed and turned off. See [What a family cannot turn on](docs/help/license.md#what-a-family-cannot-turn-on).
- **Settings > General > License** shows the owner and admins of a company the license and the deployment ID it is made for. In a family nothing about a license is shown anywhere.
- Without one, everything works for 30 days. After that, new people have to wait, and so does turning on something for companies. Signing in, notes, AI apps, export, backup, updates and everything you have set up go on working.
- New people from your directory come in switched off meanwhile. Once there is a license, **Let them in** on the People screen lets them all in.

**Everything else**

- `POST /recall` is new for scripts: the same search, with everything in the body. `GET /recall` keeps working. See [Search](docs/help/script-keys.md#search).
- Cloudflare is now asked to leave out of its logs everything after the `?` of an address. An update does not turn logs on or off. A new Brain Locker made with the deploy button or the command line starts with them off.
- Two messages for those logs no longer hold the name of a tag.
- **If your logs were on**, older searches can still be in them. They go by themselves within seven days of the update. See [Cloudflare's own logs](docs/help/logs.md#cloudflares-own-logs) for how to look and what else to check.
- For companies: a release now comes with the code as an archive and a list of every part it runs (SBOM), and both are signed. One command shows that a file was made by our public workflow from our code. See [Check that a release is really ours](docs/help/updating.md#check-that-a-release-is-really-ours).

**If you go back to 0.5.1 or older**, end the new roles first. Passkeys, Google and single sign-on that you turned off work again there. See [Before you go back](docs/help/updating.md#before-you-go-back-to-an-older-version).

## 0.5.1

Built on Second Brain 4.2.4.

- **A security fix for the dashboard. Please install it soon, above all if you share a locker with other people.** Text that somebody else wrote is now treated as plain text in every button.

There is nothing to set up, and nothing in the database changes.

## 0.5.0

Built on Second Brain 4.2.4.

**Signing in**

- Sign in with Google, in the dashboard and when you connect an AI app, beside passkeys and single sign-on. It is off until the owner enters their own Google client in Settings. See [Sign in with Google](docs/help/signing-in.md#sign-in-with-google).
- The sign-in screen lists the ways in one order: passkey, single sign-on, Google, code by email. The passkey now comes before single sign-on.
- If the issuer address of single sign-on is changed only by a slash at the end or by capitals, connected AI apps keep their connection and wait until it is put back.
- The button for single sign-on on the sign-in screen now says so, because there can be others beside it.
- Single sign-on through Google also works when Google names itself without `https://`.
- A sign-in through single sign-on now counts only for the provider that is set up at that moment. After a change of provider, sessions from the old one stop. While single sign-on is required, AI apps connected through the old provider have to connect again, and with no provider set up they wait until it is back.
- Sign in with a code sent by email, also when connecting an AI app. Off until the owner turns it on. Each person first confirms their address. Never for the owner, and for admins only with a second switch. The mail says whether the code opens the dashboard or connects an AI app. See [Codes by email](docs/help/signing-in.md#codes-by-email).
- Requiring single sign-on, asking AI apps to sign in again after some days, and letting tokens approve now need somebody signed in to the dashboard, or the owner with `AUTH_TOKEN`. An admin's own token cannot change them any more.
- An admin can no longer invite themselves, or remove their own sign-in with only a token. Until now an admin's token could get a lasting sign-in that way when single sign-on was set up. An admin who has only a token asks the owner for an invite, and an open invite that somebody made for themselves stops working.
- A token no longer changes how its own person signs in. Resetting your own token, or changing your own email address, now needs you signed in to the dashboard if you have a passkey, Google, single sign-on, a confirmed address or an open invite. Until now somebody with an admin's token could lock that admin out and stay. With only a token, you can still renew it.
- If you go back to an older version, a sign-in with Google or an emailed code opens nothing there, and neither does an AI app connected that way. Have a passkey first. See [Before you go back](docs/help/updating.md#before-you-go-back-to-an-older-version).
- The pages behind an invite link are in Italian too, up to the button that links the sign-in.
- The sign-in screens have less empty space, the one of the dashboard scrolls on a short phone, and links and fields are bigger there. Settings shows Save for single sign-on and Google only while there is something to fill in.

**People**

- When an account's email address is changed, the old address gets a mail about it, if email is set up. That also goes for changes by account sync. One account causes at most five such mails an hour.
- Two accounts can no longer have the same address in different upper and lower case.

**Dashboard**

- When Cloudflare ends a request, the dashboard says so, with a button to try again for a search or a list. A save is never sent twice by itself, and what you typed or picked stays. See [Cloudflare ended a request](docs/help/troubleshooting.md#cloudflare-ended-a-request).
- In Italian, the reasons for a refusal are in Italian too, and so are "Owner" and "Former member".
- A message no longer covers a question on a phone, and a second warning waits until the first was read.
- Fewer screens mix "memory" and "note" for the same thing. Italian says "app di IA" and "single sign-on" everywhere.
- A new log stream starts with an empty form.
- A member's Home no longer asks for things only an admin may see.
- A form or question that loads slowly no longer opens over a newer one, and a waiting message does not show after a sign-out.
- The window of the desktop app now opens anew after a sign-out and for another person, so nothing of the last one can still appear. Opened again later, it signs in with its own token as before.
- An error whose text never arrives no longer keeps a screen waiting: after three seconds it goes on without it.
- With a passkey where approvals need single sign-on, Moves and the page for a leaver say so before you start.

**Everything else**

- Connecting an integration and changing the locker it saves to now happen only together with their line in the activity log. Disconnecting every AI app has a line now, too, and a second one if some could not be disconnected.
- Taking access away no longer depends on the activity log: disconnecting an integration or every AI app goes ahead when the log cannot be written, for example because the free daily limit is used up, and says so.
- If the database cannot be prepared after an update, Brain Locker says that it is not ready yet, and does nothing until it is.
- A very long name no longer makes the subject of a mail too long.
- AI apps are now told what linking two notes as "supersedes" does: it records the link and nothing else. To retire the older note, the app gives it an end date, or marks it as wrong. Until now the text said that the link did it.
- A search inside a large tag or project no longer ranks a note higher for text of it that is far from the question.
- Merging a locker no longer puts the other locker in the scheduled backup if nobody chose it. The merged one then leaves the backup, or stops it if it was the only one. The preview says which, and the activity log keeps it for the owner. Look at your picked lockers if you merged one with 0.4.0. See [How it runs](docs/help/backup-and-restore.md#how-it-runs).
- Some pairs of shared lockers can only be merged by an admin. The screen says so before anything happens.
- With the sensitive data check on, changing a note no longer asks about a card or ID number that the note already has.
- When a step of undoing a merge fails, the number of notes still to go is right.
- The script that restores a git backup says how many links were not added. Copy it again from [Restore into lockers](docs/help/git-backup.md#restore-into-lockers).
- Account sync refuses a group whose members are sent as `null`, and changes nobody. Until now a full update ignored it. An empty list still empties the group.
- For scripts: nearly every refusal now has a `code`. An invite for somebody who can sign in already is refused with `has_sign_in` and no longer `already_linked`. When the Team Lockers are off, it is `lockers_off` and no longer `locker_closed`. `GET /moves` and `GET /leavers` say with `may_change` whether you are signed in the way a change needs.

## 0.4.0

Built on Second Brain 4.2.4.

For companies and other groups that need to know who did what, and to set some rules. What watches, sends, blocks or deletes something is off until the owner turns it on.

**Logs**

- Send the activity log to your own security system: Splunk, Microsoft Sentinel, Elastic, or any system that takes a signed webhook. See [Send logs to a SIEM](docs/help/logs.md#send-logs-to-a-siem).
- Download the activity log as a spreadsheet or as JSON Lines, up to 31 days at a time.
- Log who reads and searches, and see it in Activity. A line at My Locker says so to everyone. For My Locker the log says only that something was read and how much, never what. See [Log who reads and searches](docs/help/logs.md#log-who-reads-and-searches).
- Send error reports to your own [Sentry](docs/help/logs.md#error-reports) project. They never hold a note, a search or a name.
- Warn the owner about odd activity: far more reading than usual, many deleted notes, an export of shared lockers, a new AI app or key, many failed sign-ins, or a new admin. Nobody is blocked. See [Odd activity warnings](docs/help/logs.md#odd-activity-warnings).

**Security**

- A check for card numbers, bank account numbers, US Social Security numbers and Italian tax codes on their way to a shared locker. It asks first, or refuses. See [Sensitive data check](docs/help/security.md#sensitive-data-check).
- Let an AI app only read, or block it, for everybody. See [AI app rules](docs/help/security.md#ai-app-rules).
- Let the dashboard and script keys work only from networks you list. See [Allowed networks](docs/help/security.md#allowed-networks).
- Put a legal hold on a shared locker, on all of them, or on what one person wrote there. Until you end it, nothing under it can be deleted for good. See [Legal hold](docs/help/security.md#legal-hold).
- Let a shared locker move notes to the trash that nobody changed for a number of days you choose. Before you save, you see how many would go. See [Keep notes for a set time](docs/help/security.md#keep-notes-for-a-set-time).

**People**

- Only the owner can add a new person as an admin. Other admins add members.
- Only the owner can reset or remove another admin's sign-in, change their email address, or invite them again. Other admins still do it for members.
- When somebody becomes an admin, their sign-in token stops, and AI apps connected with it. The owner sees their script keys before that, and can switch them off.
- The owner can make somebody an admin later, or end it. See [Roles](docs/help/teams-and-approvals.md#make-somebody-an-admin-or-end-it).
- The owner has a list of all shared lockers, and can join one they are not in. Everybody in that locker is told who joined and when, and its page keeps a line about it. The same goes for a merge, or a deletion, that brings its notes to the owner. Before, the owner could add themselves with only an ordinary line in the log. See [All shared lockers](docs/help/lockers.md#all-shared-lockers).
- Groups in your company's directory can give people their shared lockers, and take them out again. An account that was here before the directory comes in only after the owner confirms whose it is. See [Directory groups](docs/help/signing-in.md#directory-groups).
- Merge a shared locker into another. You see who will read what before you do it, and can undo it for 30 days. See [Merge two lockers](docs/help/lockers.md#merge-two-lockers).
- When a company removes somebody, their My Locker can wait for an admin to share or delete it, instead of being deleted at once. Everybody is told when the owner turns this on. See [Keep My Locker of people you remove](docs/help/teams-and-approvals.md#keep-my-locker-of-people-you-remove).
- In a family, parents can look after a child's notes, AI apps and activity, and get alerts. See [Family Controls](docs/help/lockers.md#family-controls).

**Backup**

- A backup to your own storage once a day or once a week: Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, or your own server that speaks S3. See [A scheduled backup](docs/help/backup-and-restore.md#a-scheduled-backup-to-your-own-storage).
- The script that restores the copy in git into another Brain Locker now lists the notes that were left out, because they hold a card number, an ID number or a password, or are in the trash there, and then ends with an error. If you saved the script before, copy it again from [Restore into lockers](docs/help/git-backup.md#restore-into-lockers).

**Settings**

- The sections are in four groups: You, Sharing, Notes and Oversight. On a phone you see the list first, and the phone's back button goes back one page at a time.
- **People** is a short list with a page for each person. What belongs to a locker is on that locker's page in **Settings > Lockers**: its people, who can add notes, notices, merging and deleting. Both lists have a search when they are long.
- The activity log is in **Settings > Activity** itself, no longer on the People screen.
- **Home** shows how many skills you can use, next to your memories.
- Most sections are now a short list that shows the state of each line, with a page for each line. When an update is ready, **General** says so in its first line.
- Only the owner can now change **Used by**, a family or a company. Before, every admin could.
- Download and restore are in **Backup** only. The trash is in **Data and retention > History and trash**, and also below your memories.

**Fixed**

- Every change of a setting that counts for everybody is now in the activity log, with who, which setting, and what it was and is where that is no address, key or text. Before, changes such as **Require SSO**, the sign-in age and the search settings left no line. If the line cannot be written, the setting is not changed.
- Disconnecting the AI apps connected with a token goes ahead when the activity log cannot be written, for example because the free daily limit is used up, and says so.
- Disconnecting one AI app works then, too. Brain Locker tells you when the app could come back, so that you can look again.
- An admin whose role ended, or who was suspended, a moment ago can no longer reset, suspend, remove or change somebody with a request that was already on its way.
- The chart on Home counts in whole memories, also when there are few.
- Days in the activity logs, and when an integration last synced, are written as everywhere else in the app.
- The question before you delete a locker is readable again: each choice has its note below it, and you see what happens to the notes before you confirm.
- A search as of a past day no longer ranks a note by an edit made after that day. It goes by the last edit up to that day.
- A search word with full-width or other wide letters and a "%" in it finds its notes again.
- An automatic digest is never merged into the digest of another topic. Before, that could happen when automatic rewriting was on, and the digest could not be found under its own topic.
- A table from **Export CSV** in Activity keeps every value as plain text, in a spreadsheet of any language.
- Names of people and lockers are saved on one line and without a web address, and mail and push messages do not turn them into links.
- What happened to a note while it was private stays private after you share it, its time included.
- Sharing a note, asking to share it and bringing it back from the trash act on the note as it was checked. If it changes or moves at that moment, it is checked again or you are asked to try again.
- Notices get a turn every hour, also while a connected app has a lot to sync.
- If the removal of one person gets stuck at night, the deletion of a locker no longer waits for it. The removal does not wait for other nightly work that fails either.
- When a connected app gets another locker during a sync, notes the old locker blocked are tried again in the new one.
- The number of synced notes with sensitive data is also right when a sync could not finish.
- The daily copy in git also stops when many skills are missing at once, as it did for notes. If you use it, replace `backup.mjs` in your repository: see [A daily copy in git](docs/help/git-backup.md).
- The Skills page works in Safari before 16.4.
- When you sign out while something is still being saved or loaded, the next person on that device sees nothing of it, and nothing more is sent in their name. Moving or undoing many notes stops there, and so does a restore.
- A merge you made final and a backup you turned off no longer come back on the screen when an older answer arrives late.
- After a reload, a merge and the sharing of a My Locker that were both under way both go on.
- When Cloudflare ends the nightly work early, as it can on the free plan, what was done is kept, and the rest goes on in the next hours. Before, the same work could start again every night.
- The nightly cleanup comes first every night, and a part that was too much for one run is tried again in smaller steps.
- When more than 100 pieces go from the search index at once, they are really deleted there. Before, Cloudflare refused such a call, so they stayed in the index and waited every night. What is still waiting goes with the next nights. Search never showed them.

**Good to know**

- A legal hold and the set time never touch My Locker.
- The sensitive data check is a safety net. [It misses things](docs/help/security.md#what-it-misses).
- Google Workspace sends people, but not groups.
- If you go back to 0.3.3, blocked apps, allowed networks, legal holds and Family Controls stop working there. Read [Before you go back to an older version](docs/help/updating.md#before-you-go-back-to-an-older-version) first.
- A page of 0.3.3 or older that is still open during the update cannot approve, refuse or publish a skill draft. It says so: reload it.
- Account sync and its groups follow what Microsoft and Okta describe, but were not tried with a real company directory yet.
- Sending logs follows what Splunk, Microsoft and Elastic describe, but was not tried with a real account yet. Error reports were tried with a real Sentry project.
- The scheduled backup follows what the storage providers describe, but was not tried with a real bucket yet. Press **Test**, and try a restore once.
- On Cloudflare's free plan the automatic digests may not get done. We tried its 10 ms limit on a paid account with 5,000 notes, not on a free account. Under heavy use Cloudflare can end a search or a save there: try again a little later. See [The work at night](docs/help/ai-limit-and-costs.md#the-work-at-night).
- Brain Locker does not encrypt the files of the scheduled backup. Whoever can read your storage can read them.

## 0.3.3

Built on Second Brain 4.2.4.

**Search finds the newest note**

- Ask "what is the latest on X", "status of X" or "which version of X is live", and the newest note about X comes first. Before, an older note or one about something else could win, and the answer changed with the wording. It works in English and Italian.
- Editing a note makes it new again for search. Adding a tag, confirming that it is still true, or moving it does not.
- A long note with dated paragraphs shows its newest one that fits the question.
- AI apps see when a note was last edited, beside the day it was made.
- An export keeps the day each text was last edited, and an import brings it back.
- A lasting fact, such as a shoe size, is less often pushed down by a new note that only mentions the same words. "What is the latest shoe size on record" can still show the newer note first.

**AI apps**

- Adding to a note and linking notes are now marked as actions that delete nothing. Apps that ask before every risky step may ask less often.

The first start after the update adds one column to the database. Your notes are not rewritten.

## 0.3.2

Built on Second Brain 4.2.4.

Nothing you had saved was lost. These notes were stored all along, and you can find them again.

- A long tag (more than 46 letters) works again when you filter your notes or search by it. Before, the page or the AI app got an error.
- The same for a project with a long name: the list, search, the brief and the graph failed for a project whose short name has more than 38 letters.
- A search for a very long word, such as a web address, no longer fails.
- The nightly summary skipped every long tag and every project with a long name. It takes them again from the next night on.
- The Skills page works when more than 100 people have written or approved skills, and a script can ask for 100 waiting insights at once.
- A person in very many lockers gets an answer again when they search in a project with very many names, or open its graph.

## 0.3.1

Built on Second Brain 4.2.4.

- Saving a new skill as a draft works again. In 0.3.0 it failed with an error, in the dashboard, and when an AI app saved a new skill to a shared locker where only you can approve. Nothing you had saved was lost.

## 0.3.0

Built on Second Brain 4.2.4.

**Skills**

- A skill is a page of steps for one job. You write it once on the new **Skills** page, or let an AI app save it, and the AI apps you connected can read it. See [Skills](docs/help/skills.md).
- It lives in a locker, like a memory: yours, a team's, or everybody's.
- In a shared locker, a second person approves every new skill and every change. The version in use stays in use until then. If you are the only one who can approve there, it counts right away.
- The reviewer sees exactly what changed, with a mark at lines that deserve a closer look.
- A published skill is on for everybody in its locker. You can switch it off for yourself.
- Skills that wait are counted in the number on **Review**, and an author can take back a skill that waits.
- Earlier versions are kept. You can compare them and use one again.
- Up to 20 drafts per person in each locker.
- Copy a skill to another locker, or archive it and restore it later.
- Import and export a skill as a `SKILL.md` file. Before you save, you see what is left out.
- Your AI app can save a skill too, when you ask for it. In My Locker it is in use at once. In a shared locker it waits until somebody who can approve there says yes. If only you can, you approve it yourself, signed in. See [Let your AI app save a skill](docs/help/skills.md#let-your-ai-app-save-a-skill).
- Each version says which AI app wrote it.
- Three new tools for AI apps: `list_skills`, `get_skill` and `save_skill`. If an app does not see them, disconnect Brain Locker in the app and connect it again. In ChatGPT, press Refresh for Brain Locker in Settings instead, in a browser.

**AI apps look here first**

- Every connected AI app is now told to look in Brain Locker before it answers anything about you, to trust the newer dated note, and to correct a note you say is out of date. No app can be forced to do it.
- A short text to paste into Claude and ChatGPT, and another for Gemini, make it more likely. See [Tell the app when to use it](docs/help/connect-ai-apps.md#tell-the-app-when-to-use-it).

**Search**

- A question about how things stand now, such as "what is the state of X right now", puts the current note first. It could end up last after you had added short updates to it.
- "Today" in such a question no longer hides everything that was not saved today.
- A note that begins with "as of" and a date counts as no newer than that date.

**Setting up**

- You no longer have to delete the setup code in Cloudflare after using it. A used code opens nothing. Only before you [take the database back to an earlier moment](docs/help/backup-and-restore.md#go-back-to-an-earlier-moment), or go back to an older version, delete it if it is still there.
- After you create the first passkey, one clear button opens Brain Locker.
- The guide for the Deploy to Cloudflare button says what to do when Cloudflare shows "Select a repository", or an error about 50 tokens.

**Updating**

- **Settings > General > Updates** shows your version, whether a newer one is out, and what is new in it.
- Add an update button to your copy on GitHub from Settings, then press **Update now** for each new version. Brain Locker gets no key for GitHub.
- The line about a new version on Home now leads the owner to that button.
- The update file for GitHub is much shorter. A button you added before keeps working.

**Daily copy in git**

- The copy holds published skills too. Texts that nobody approved are not in it.
- If you already have the daily copy, download [backup.mjs](integrations/git-backup/backup.mjs) again and replace the file in your repository. The older one does not notice when the server stops reporting skills.

**Encryption**

- Brain Locker now insists on https by itself: a page opened over plain http moves to https, and anything else sent over http is refused.
- Browsers are told to use only https for your Brain Locker's address. Other addresses on your domain are not affected.
- The hooks and their install scripts no longer send a key to a plain http address, except on your own computer.
- `npm run dev` stays on localhost when a custom domain is set in `wrangler.jsonc`.

**Also new**

- **Settings > General > About > Licenses** lists every package that is part of Brain Locker, with its license.
- Imported mail no longer guesses an address when the sender line is unclear.

**Good to know**

- A skill that an AI app saves in My Locker works without a second look. Read what the app wants to save.
- AI apps cannot approve, archive or delete skills, switch them on or off, or read a text that is not approved yet. Script keys cannot write skills.
- Scripts and other files that belong to a skill do not come along. A skill is only text.
- Each skill comes with a notice that tells the AI app to ask you before it sends data, deletes, pays or changes access. That helps, but it cannot guarantee that an AI is never misled.

## 0.2.1

**Update soon if you connected Gmail or iCloud Mail.** A message written for that purpose could stop your mail sync, again and again. It could not read or change your notes.

- Reading mail is now quick, whatever a message contains.
- Codes such as `&amp;lt;` in a mail are read once, so the text of the note is right.
- Scripts and styles in a mail never end up in the note.
- The setup steps for the Deploy to Cloudflare button name the three fields to fill in.

## 0.2.0

The first public release. Built on Second Brain 4.2.4.

**Lockers**

- Every memory lives in one locker, and the locker decides who can see it: My Locker for your own notes, Team Lockers for a team (Shared Lockers in a family), and the Company or Family Locker for everybody.
- "Save to" shows who will see a memory before you save it. "Move to" puts it in another locker.
- Team and Company Lockers are off until you need them. Closing one hides what is in it and refuses new memories. Opening it brings everything back.
- Only the owner can change the owner's account.

**Signing in**

- Sign in with a passkey. You no longer need to paste a token. A new install starts with a setup code that works once.
- Invite people with a link, copied or sent by email. Each person makes their own passkey or uses single sign-on.
- The owner can switch token sign-in off. If every passkey is lost, a new setup code lets the owner back in.
- When an AI app asks to connect, the page says which app it is and where it leads, before you agree.
- That page has a Refuse button too. **Settings > Sign-in** lists the AI apps you connected and can disconnect each one.
- Account sync (SCIM): your identity provider can add people and switch them off.

**Search**

- New search and ranking models.
- Notes you ask for in other words than you saved them are found more often: the fifth result is kept for the note closest in meaning.
- The note about a thing now comes before the notes that only mention it.
- In the dashboard, the notes appear as soon as they are found, and the written answer follows.
- The owner can rebuild the search index with a button.
- When the search index is full, notes are still saved and changed. They wait to be indexed, and **Settings > Upkeep** says how many.

**Saving**

- Saving a note never changes another note by itself. Similar notes are both kept, and the new one is marked. A note is refused as a duplicate only when its text is the same.
- A colour such as `#fd8d27` stays in the text and does not become a tag.

**AI use**

- A daily limit on AI use, on by default. When it is reached, saving goes on, and search finds notes by their words until the next day.

**Backup and scripts**

- A backup goes back into the lockers it came from. You see where everything goes before it starts.
- Script keys: named keys for your own scripts, each with its own rights, locker and end date.
- The passwords and keys of connected services are encrypted in the database.
- A copy made with the Deploy to Cloudflare button can update itself on GitHub when you press a button there.
- That copy can also update itself once a day, if the owner turns on **Settings > General > Automatic updates**. It is off by default. See [Updating](docs/help/updating.md#automatic-updates).
- Strangers can register at most 200 AI apps a day, and an app nobody approves is forgotten after a week.

**Look and help**

- A new name, logo and colours, and our own help pages, which also open without a connection.
- One tap installs Brain Locker on a phone where the browser allows it.
- Settings has more room and says "Sign out" where it said "Disconnect".
- **Settings > General** shows the version, the source code and the licenses.

**Good to know**

- The license is now the GNU AGPL, version 3, with a paid one for whoever needs other terms. This was so up to 0.5.1.
- There is no upgrade from an installed Second Brain. Set Brain Locker up as a new install.
- The desktop app is not released yet.

## Before Brain Locker

Brain Locker was developed from Second Brain by Rahil Pirani. For everything before this, see [his changelog](https://github.com/rahilp/second-brain-cloudflare/blob/main/CHANGELOG.md).
