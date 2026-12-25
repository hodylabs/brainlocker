# Signing in

You sign in with a passkey, with your company account if the owner set up single sign-on, or with your [Google account](#sign-in-with-google) or a [code by email](#codes-by-email) if the owner turned that on. The owner can also let [your company's directory](#account-sync) add people, and limit [the networks](security.md#allowed-networks) people can sign in from.

## Passkeys

A passkey uses your fingerprint, face or screen lock. There is no password to remember or to leak.

- **Add another:** Settings > Sign-in > Your passkeys > Add a passkey. You can have 10. Two, on two devices, is a good number.
- **One address each:** a passkey works only on the address it was made on. After a move to another address, the owner makes a new one there with a setup code, and invites everyone else again.
- **Removing one** signs you out everywhere you used a passkey, and disconnects the AI apps you approved with it.
- **Your last one** stays if it is your only way in: add another passkey, or link Google or single sign-on first. A code by email also counts, if you can use one. An admin can still remove it for you.
- **The owner's last one,** while `AUTH_TOKEN` does not let them in, goes only when Google or single sign-on surely lets them in: sign in once with that, then remove the passkey from there.

## Codes by email

A short code sent to your email address can sign you in, for example on a computer without your passkey. It is off until the owner turns it on in **Settings > Sign-in > Codes by email**. Email has to be set up first, in **Settings > Notifications > Email settings**.

1. Sign in with a passkey, Google or single sign-on, open **Settings > Sign-in > Codes by email** and press **Send me a code**. Type the code there. Now your address is confirmed.
2. From then on, choose **Sign in with a code by email** on the sign-in page, or when you connect an AI app.

- **The code** works once, for 10 minutes, and only in the browser that asked for it. The mail says whether it opens the dashboard or connects an AI app, and it works only for that. The mail has no link to press. Never give the code to anybody: no admin ever asks for it.
- **A passkey is safer.** Whoever can read your mail can use a code. That includes an AI app that you let read your mail.
- **Not for everybody:** never the owner, never a child in a family, and admins, Auditors and People managers only if the owner turns on **Admins too**.
- **Not for everything:** signed in with a code you can work with notes, tasks, projects and skills, choose your own display settings and disconnect your AI apps. You cannot add passkeys, make keys, turn on notifications in a browser, change your name or address, connect services, manage lockers and people, change rules, approve, or delete for good. Those buttons are left out or refused, and a line says why. Use a passkey, Google or single sign-on for them.
- **Only your own things:** an admin or a locker's owner who comes in with a code is an ordinary member until they sign in with more. They cannot change other people's notes or switch off their keys.
- **AI apps:** you can connect one with a code. It keeps working after you sign out, and the activity log has a line about it. The same limits hold for that app: it never deletes for good, and for an admin it changes only their own notes. Apps connected in another way work as before.
- **After a change of your address**, by you, an admin or account sync, the new one has to be confirmed first.
- **No mail?** Look in the spam folder. The page gives the same answer for every address, so it does not say whether yours is known. After 3 codes in an hour, or 6 from several places, no more are sent for that hour, and after 20 none for the rest of a day. Somebody who knows your address could use them up on purpose. A passkey keeps working, so have one.
- **Before you give up a mailbox**, change your address here. Whoever gets that mailbox after you could sign in as you with a code.
- **If email stops working**, no code arrives, and the sign-in page may not say so: it answers before the mail is sent. Sign in another way, or ask an admin for a new invite. The owner sees a note in Settings.

Turning codes off signs out everybody who used one, and stops the AI apps that were approved with one. Those apps work again if codes are turned on again, so disconnect the ones you do not want.

## Inviting someone

An admin adds the person on the **People** screen, opens them there and makes a sign-in invite. They copy the link and send it, or let Brain Locker email it if email is set up. The link works once, for 7 days. Whoever opens it first gets that account, so send it only to that person.

**An accepted invite ends every way in from before:** passkeys, Google and single sign-on links, also with a former provider, with their sessions, AI apps and devices for notifications. **A token the person got earlier stays,** with its AI apps and script keys, and so do codes by email. To end the token too, choose **Reset token** first and make the invite after that, because a reset ends open invites and sign-ins as well. An invite that was not used, or came too late, ends nothing. Somebody who has a way in that works gets no invite: choose **Take the account back and invite again** first.

**You are an admin and have only a token?** You cannot invite yourself. Ask the owner for an invite, also to move to single sign-on. If you already have a passkey or Google, the owner removes that sign-in first. An invite that you made for yourself before an update does not open any more.

## Your email address

Every account has an email address. Whoever adds somebody enters one, and a directory usually sends one. If your account has none, a line at the top asks you for it. You can go on working without it. The People screen shows admins who has none. A [child account](lockers.md#family-controls) may be without one, and the screen says so.

- **An address proves nothing.** It opens no account, and nothing is linked because two addresses are the same. What you typed shows as **Not confirmed** until you typed the code that was sent there, as [codes by email](#codes-by-email) ask for.
- **When a way to sign in is added to your account,** a passkey, Google or single sign-on, a line in the dashboard says so for 7 days. If your address is confirmed and email is set up, you also get a mail about it. It has no link. Was it not you? Remove it, a passkey in **Settings > Sign-in > Your passkeys** and Google on the **People** screen, and tell an admin.

## Turn a way to sign in off or on

The owner can turn each way off, and on again later. Every way has its line in **Settings > Sign-in**, and the switch is on the page behind it: passkeys, Google, single sign-on, [codes by email](#codes-by-email) and [tokens](#signing-in-with-a-token). Google and single sign-on have one once they are set up.

What happens when you turn passkeys, Google or single sign-on off:

- **Nobody can sign in that way,** or connect a new AI app with it. Invites offer only what is on.
- **Whoever signed in that way is signed out,** you too. After you turn it on again they have to sign in once more.
- **Whoever has only that way** cannot get in, and cannot be invited either: an admin first has to choose **Take the account back and invite again** on their page under **People**, which deletes their passkeys and their link. If you only need it off for a while, turn it on again instead: then they get in as before.
- **AI apps that were connected that way** are refused and disconnected the next time they ask for something. They have to be connected again. An app that asked for nothing meanwhile goes on when the way is on again.
- **Nothing is deleted:** the client ID and secret, everybody's passkeys and their links stay.
- **While single sign-on is off,** nobody who signs in with a passkey or Google can approve what waits for a locker. Approving stays with single sign-on as long as it is set up.

Before you turn one off, the page says for how many people it is the only way in. You are not in that number, and tokens do not count as another way.

**Nobody can turn off the last way that is sure to work for the owner.** It counts only if it works on the address you have open. Google or single sign-on counts only if you signed in with it this time, because its secret may have expired. If the page asks for that, sign in once with it, then turn the other one off from there. If you lost it anyway, use [a setup code](#if-you-lost-every-passkey): it turns passkeys on again.

While single sign-on is required, it cannot be turned off. Stop requiring it first, and wait two minutes.

**Admins may change sign-in methods** is a switch for the owner alone, below the list. It is off at first: admins see how each way stands and change none. When it is on, admins who are signed in with a passkey, Google or single sign-on can use the switches too. The keys and secrets, this switch, and whether admins may use codes stay with the owner. So does turning tokens on again after `AUTH_TOKEN` was changed. The sign-in rules, such as **Require single sign-on**, are open to every admin, as before. Only while `AUTH_TOKEN` does not let the owner in, nobody but the owner can require single sign-on, signed in with it: that refuses passkeys, and an admin cannot know whether single sign-on lets the owner in. If it is required already, it stays so.

An admin can turn nothing off that would lock you out. For them only two of your ways in count: `AUTH_TOKEN`, or a passkey you used in the last 30 days at the address they have open. So while tokens are off and you have only Google or single sign-on, they can turn nothing off. If you moved to a new address less than 30 days ago, remove the passkeys of the old one, or leave this switch off until then.

**New keys for your only way in.** If Google or single sign-on is all that lets you in, its page in Settings says so. You can save new values there, but if they are wrong you can only get in again with [a setup code](#if-you-lost-every-passkey). So try signing in in a private window before you close the one you have open.

## If you lost every passkey

**You are not the owner:** ask an admin for a new invite, or the owner if you are an admin yourself. They choose **Take the account back and invite again** on your page under **People**. Your AI apps and script keys then have to be set up again.

**You are the owner:** you need a computer that is signed in to the Cloudflare account Brain Locker runs in. No note is lost.

1. Make a new code that was never used here: `openssl rand -base64 32`
2. Save it in Cloudflare, and paste the code when asked: `npx wrangler secret put SETUP_CODE --name YOUR-WORKER-NAME`. The name is in the Cloudflare dashboard under **Workers & Pages**. If you are asked to create a new Worker, the name is wrong: answer no.
3. Open your address with `/setup` at the end, enter the code and create a passkey. If the code is refused, wait up to two minutes and try the same one again.
4. If the page says passkeys cannot sign in yet, open **Settings > Sign-in** before you sign out and choose **Reset saved keys**. Then enter the values you had saved in Settings again. A connected app may ask you to connect it again: do that on its card, without disconnecting first. What is already synced stays.
5. Add a second passkey.

The code works once. You do not have to delete it, unless the page after creating your passkey asks you to.

The setup page has a box, "Somebody else may have got in: end everything else of mine". Leave it off if you only lost your passkeys. Tick it if another person may have had access: it also ends your other passkeys, sign-ins, connected AI apps, backup tokens and script keys.

Never change or delete the secret `AUTH_TOKEN` to get back in. It can lock you out.

If somebody else may know the value of `AUTH_TOKEN`, deleting the secret in Cloudflare is not enough: while tokens are on, the old value still signs in. Setting a value never used here before ends the old one, and also your passkeys, sign-in link, sessions, script keys and backup tokens.

## Sign in with Google

The owner can let people sign in with a Google account, in the dashboard and when they connect an AI app. It works beside passkeys and beside single sign-on. It is off until the owner sets it up.

You make a client at Google for your own Brain Locker. It takes about five minutes.

1. In Brain Locker, open **Settings > Sign-in > Sign in with Google**. The page shows the address that Google needs: `https://YOUR-ADDRESS/sign-in/google/callback`. Copy it from there.
2. Open [Google's page for clients](https://console.developers.google.com/auth/clients). If Google asks for a project, make a new one.
3. The first time, Google asks you to register the app: a name (people see it when they sign in), an email address for questions, and who may use it. Choose **External**. If your organization has Google Workspace and only its own people should sign in, choose **Internal**.
4. Press **Create client** and choose **Web application**.
5. Under **Authorized redirect URIs**, add the address from step 1, exactly as it is. If the page shows two addresses, or people open Brain Locker at more than one, add each of them. Then press **Create**.
6. Copy the client ID and the client secret into Brain Locker and press **Save**. Google shows the secret only once.
7. Press **Link your Google account** and sign in at Google.

**Everybody else** links their Google account in one of two ways:

- They are signed in already: on the **People** screen they press **Link your Google account**.
- They are new, or have no way in: send them an invite from the **People** screen. The page it opens lets them choose Google. Nobody can invite themselves, so an admin gets theirs from the owner.

Good to know:

- Signing in with Google never makes an account. Somebody without a link or an invite does not get in, even with the same email address as a person here.
- If Google is turned off, or single sign-on is required, the People screen says **not in use** beside a linked Google account.
- One person can link one Google account and one of single sign-on, and use either. Whoever is signed in with one adds the other on the **People** screen, never with a token or a code. If you remove one, the other stays, and only what you opened with the removed one ends: its sessions and AI apps. People remove their own Google in the same place, but not if it is their last way in: make a passkey or link single sign-on first. Their single sign-on is for an admin to remove, and that takes both, and the passkeys. After that they need an invite. The owner can remove either. If the other one is then their last way in, they have to be signed in with that other one.
- Google can say `redirect_uri_mismatch`. Then the address at Google is not the same as the one on the settings page. A change at Google can take from five minutes to a few hours to work.
- Brain Locker asks Google only for the name and the email address. For that, you do not need to list test users at Google.
- Children can use it too, if they have a Google account. In a family, passkeys are often easier for them.

### Only accounts of your organization

In **Settings > Sign-in > Sign in with Google** the owner can enter **Google Workspace domains**, such as `example.com`, and so can admins if the owner lets them [change sign-in methods](#turn-a-way-to-sign-in-off-or-on). The field is there once Google is set up. It does not need single sign-on. Empty means any Google account.

- **For everybody but the owner:** Google then works only for accounts of these organizations, to sign in, to link, to use an invite and to connect an AI app. An invite that was tried with another account can still be used.
- **What counts:** Google says which organization an account belongs to. The text of an address does not count. A private Google account belongs to none, and `team.example.com` is not `example.com`.
- **Before you save,** the page says how many people have an account from elsewhere, and names those who have no other way in. Give them another way first, such as a passkey. When you save, everybody with an account from elsewhere is signed out, and AI apps they connected with it stop working. If you allow their organization later, they sign in again and connect their AI apps again.
- **Google as your single sign-on** is held to these domains too.
- **People who linked Google before an update to 0.6.0** sign in with it once more, because their domain is not known yet. Their AI apps wait until then.
- Take the domains out and any Google account works again. Nobody has to link again.

**Require single sign-on** turns this off, as it does passkeys. If Google should be your single sign-on, enter it there instead: the issuer address is `https://accounts.google.com`, and the address to add at Google is the one on the single sign-on page. Then this button goes away.

**Moving Google from one place to the other needs new links.** A link counts only for the place it was made in, so a private Google account that somebody linked with the button never becomes single sign-on. The old links are kept but do not sign anybody in. An admin removes a person's sign-in on the **People** screen and sends a new invite. The owner removes their own and links again. If you move Google back, the links that are still there work again. The page of a person shows such a link as **Former provider**, and an admin can remove it there. AI apps that were connected before stay connected until the sign-in is removed. While single sign-on is required, only those connected through the provider that is set up now work.

## Single sign-on

The owner can let people sign in with a company account, through any provider that supports OpenID Connect. This is for companies: once 5 or more people can sign in, they need a [license](license.md) to set it up. [A family cannot turn it on](license.md#what-a-family-cannot-turn-on). Once it is set up it goes on working, and new values can always be saved.

1. In your provider, create an app and add this sign-in address: `https://YOUR-ADDRESS/sign-in/callback`
2. In **Settings > Sign-in > Single sign-on**, enter the issuer address, client ID and client secret, and save them together.
3. Press **Test sign-in**, then link your own account and sign in once to be sure.
4. Invite people from the People screen. Signing in never creates an account by itself.

The issuer address has to be exactly what your provider calls itself, with or without a slash at the end, and with the same capitals. Leave it as it is once people are linked. If it is changed by only that much, nobody can sign in, and while single sign-on is required connected AI apps wait. Put the old address back and both work again.

**Require single sign-on**, in **Settings > Sign-in > Sign-in rules**, turns passkeys and [Google](#sign-in-with-google) off for everyone. If your provider is down then, nobody can sign in, and the owner gets in with a new setup code.

### What people with single sign-on may also use

In **Settings > Sign-in > Sign-in rules** the owner decides this, and admins if the owner lets them [change sign-in methods](#turn-a-way-to-sign-in-off-or-on). The rules show once single sign-on is set up. Until you change one, everything is allowed.

Passkeys, Google and codes by email are each yes or no, for people who have single sign-on linked. Off ends their sessions of that way at once, and their AI apps that were connected with it are refused. If you allow it again, they sign in again and connect those AI apps again. Their passkeys and links stay. People without single sign-on keep what they have. Tokens are not in this: they have [a switch of their own](#signing-in-with-a-token).

Which Google accounts are accepted at all is on [the page of Google](#only-accounts-of-your-organization).

None of this applies to the owner, so that a wrong rule cannot shut you out. **Require single sign-on** is stricter: then nobody uses anything else, whatever stands here.

Only a link with the provider that is set up now counts. If you change the provider, or delete it, the rules stop for whoever has only a link with the former one, and they sign in again. AI apps they connected through the former one stay connected until their sign-in is removed, except while single sign-on is required. If you only turn single sign-on off, the rules still hold. The page says so when they could leave somebody without a way in.

## Account sync

If your company keeps its people in a directory such as Microsoft Entra ID or Okta, that directory can add people here and switch them off when they leave. The standard for this is called SCIM. It is off until the owner sets it up. This is for companies: once 5 or more people can sign in, they need a [license](license.md). [A family cannot turn it on](license.md#what-a-family-cannot-turn-on).

1. In **Settings > Sign-in > Account sync (SCIM)**, press **Make token**. Copy the address and the token. The token is shown once.
2. Enter both in your directory: see [Microsoft Entra ID](#microsoft-entra-id), [Okta](#okta) or [Google Workspace](#google-workspace).
3. Send an invite to each new person from the People screen. Account sync makes the account, but not the way to sign in.

What it does:

- **Added in the directory:** the person gets a plain account here. If the directory sends no email address, the dashboard asks the person for one. Somebody who is here already is linked, and not made twice, if their email address here is their user name in the directory (`userName`). If only the email address in the directory is the same, a directory that looks people up by user name gets an error for that person, and nothing changes here. Then change their email address here to that user name, or let the directory send their email address as `userName`, and let it try again. Before a [directory group](#directory-groups) brings such an account into a locker, the owner confirms it.
- **Switched off or deleted there:** they lose access here at once, on every device and in every AI app. Their notes stay until an admin removes the person.
- **Switched on again:** they come back, with a new invite if they used a passkey. Someone an admin suspended by hand stays suspended.
- **Another name there:** changed here too, if account sync made the account or you [confirmed](#confirm-an-account-that-was-here-first) it. You can only confirm people who are in a linked group. Anybody else changes their name themselves in **Settings > General**.
- **Another email address there:** changed here too. If somebody here has that address already, the directory gets an error for that person: ask an admin, who sees on the People screen which account has it. They can change its address with a [script](https://github.com/hodylabs/brainlocker/blob/main/docs/reference.md) (`POST /team/profile`). For the owner, another admin or anybody else with a role, only the owner can. Do that before you remove an account: a removed one keeps its address until an admin [erases it](teams-and-approvals.md#erase-a-removed-persons-name). Open invites for that person end with the old address, and Activity says so. Make a new one. If the directory sends no address, the one here stays.

**Without a license:** after [the 30 days](license.md#without-a-license), account sync goes on. Whoever leaves is still switched off at once, and whoever was in before can come back. New people get an account here that is switched off, and wait. Once a license is entered, an admin presses **Let them in** on the **People** screen.

It never makes an admin, never changes the owner, and never suspends the last admin. **Turn off** ends the sync, and nobody loses access by that.

### Directory groups

A group in your directory can decide who is in a shared locker. For example, everybody in "Marketing" gets the Marketing locker.

1. Make the locker first, if it is not there. You must be in it yourself. Account sync never makes or deletes a locker.
2. Send the group from your directory. By itself it changes nothing here.
3. In **Settings > Sign-in > Directory groups**, choose the locker for that group. The line is there once account sync has a token. You first see by name who comes in, and who has to wait for you. **They will see every note in that locker, old ones too.** Then press **Link**.

From then on:

- Who joins the group comes into the locker, as a member, if account sync made their account. Anybody else [waits for you](#confirm-an-account-that-was-here-first). Who leaves the group goes out. What they wrote there stays.
- Only people whom a group brought in can go out this way. Whoever you added by hand stays.
- Someone in two groups for the same locker goes out only when they are in neither.
- **Admins are not brought in**, because an admin can manage every locker they are in. The page names them, and you add them by hand.
- To take someone out for good, take them out of the group in your directory. If you only do it here, the next change there can bring them back.
- If you end the link, or turn account sync off, everybody stays in the locker. The page says how many, and you take them out by hand.

### Confirm an account that was here first

People choose their own name and email address here. So an account that was here before your directory could carry somebody else's address. A group does not bring it in until you confirm that it belongs to that person.

Whoever waits is listed below the groups, with their address, whether the account was here first, and who set the address last if that is known. A name proves nothing. If somebody set the address themselves and you are not sure, ask that person first, not by a message to that address alone. Then press **Confirm**.

- If the address changes later, or your directory changes the person's user name or ID, the confirmation ends, and it stays ended when the old one is put back. They go out of the lockers the group gave them, and you are asked again.
- Accounts that your directory made with version 0.3.3 or older wait too, because older versions did not note who made them.
- Is it the wrong person? Do not confirm: the account stays out of the lockers. Your directory still takes it for that person, so the right one gets no account. That ends when you remove the wrong account on the People screen.

### Microsoft Entra ID

The steps follow [Microsoft's own page](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/use-scim-to-provision-users-and-groups), read on 2026-12-23.

1. In the Microsoft Entra admin center, open **Entra ID > Enterprise apps > New application > Create your own application**. Choose the option for an app that is not in the gallery.
2. In the app, open **Provisioning > New configuration**. Enter the address as **Tenant URL** and the token as **Secret Token**. Press **Test Connection**, then **Create**.
3. In **Users and groups**, assign the people and groups you want to send. Nobody else is sent. Assigning groups needs Entra ID P1 or P2.
4. In **Attribute mapping**, for people, set `externalId` to `objectId`. An ID that is never given to somebody else keeps an old account from going to a new person.
5. Try one person with **Provision on-demand**, then press **Start provisioning**.

Entra sends changes about every 40 minutes, so someone who leaves can keep access that long. In a hurry, suspend them on the People screen too. [A group inside a group is not sent](https://learn.microsoft.com/en-us/entra/identity/app-provisioning/how-provisioning-works): assign each group itself.

### Okta

The steps follow Okta's own pages on [provisioning](https://help.okta.com/en-us/content/topics/apps/apps_app_integration_wizard_scim.htm) and [Group Push](https://help.okta.com/en-us/content/topics/users-groups-profiles/usgp-enable-group-push.htm), read on 2026-12-23.

1. You need an app integration in Okta that can have SCIM. Okta's page says which kinds can. An OpenID Connect app for single sign-on often cannot, and then you make a second one (SAML or SWA) only for this. In its **General** tab, edit **App Settings**, choose **SCIM** for **Provisioning** and save.
2. In **Provisioning > Integration**, enter the address as **SCIM connector base URL**, and `userName` as the unique identifier. Choose **Push New Users**, **Push Profile Updates** and **Push Groups**.
3. For **Authentication Mode**, choose **HTTP Header** and paste the token.
4. In **Provisioning > [To App](https://developer.okta.com/docs/guides/scim-provisioning-integration-connect/main/#to-app)**, allow creating, updating and deactivating people. Then assign the people.
5. For groups, open **Push Groups** and pick them by name. Okta says not to use one group for both assigning the app and Group Push, so make a separate group for that.

### Google Workspace

Google's sync **sends people, not groups**. You can choose which groups of people are sent, but the group itself does not arrive here. So add people to lockers by hand.

For an app that is not in Google's own list, such as this one, Google calls it a beta, and only some organizations have it. It also needs a SAML app in the Google Admin console, and Brain Locker does not sign people in with SAML, so that app would be there only for the sync. If you have both, follow [Google's own page](https://knowledge.workspace.google.com/admin/users/advanced/automated-user-provisioning-with-custom-scim-profiles) (read on 2026-12-23), with the address as **Endpoint URL** and the token as **Access token**.

**Not tried for real yet:** account sync was built and tested against what Microsoft and Okta describe, but not with a real company directory. Try it with one person and one small group first.

## Signing in with a token

A Brain Locker that was set up with the secret `AUTH_TOKEN` and no setup code also lets people sign in with a token. Once everyone has a passkey, Google or single sign-on, the owner can turn this off in **Settings > Sign-in > Token sign-in**. The page first shows who would be left without a way in.

**Is your `AUTH_TOKEN` short?** You chose it yourself, so somebody could guess it. If it has fewer than 32 characters, that page tells you, and only you. What to do:

- **Best:** add a passkey, then turn token sign-in off.
- **To keep tokens:** set `AUTH_TOKEN` in your Cloudflare account to a new random value of at least 32 characters. That ends your passkeys, sign-in links, sessions, script keys and backup tokens. Sign in with the new value and set them up again.

**"Too many different tokens were tried from your network":** after 10 different short tokens in a minute, more short ones from the same internet address have to wait for up to a minute. You see it if you mistyped yours very often, or if somebody who shares your address is guessing. Passkeys, Google, single sign-on, connected AI apps and longer tokens are never held up, and neither is the owner where they used their token in the last 90 days. If that was through a VPN or from a CI service, everybody behind that address can guess without waiting for those 90 days. This slows a guesser down but does not stop one: they can use many addresses, and Cloudflare runs several copies of your Brain Locker that each count by themselves. A long token, or token sign-in turned off, does.
