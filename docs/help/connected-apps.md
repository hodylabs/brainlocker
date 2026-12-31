# Connected apps

Brain Locker can keep copies of what is in Notion, termynl, a calendar or a mailbox, so you find it next to your own notes.

An admin connects them in **Settings > Integrations**. Each app can be connected once for the whole Brain Locker. Choose where its notes go before the first sync: a shared locker shows them to everyone who can open it. While that locker is off, the app pauses.

## Notion

1. Create an internal connection at [app.notion.com/developers/connections](https://app.notion.com/developers/connections).
2. In Notion, share the pages you want with that connection. Nothing else is read.
3. Paste its secret in Brain Locker.

## termynl

1. Choose **termynl Cloud**, or **Self-hosted** and enter the address you open it at, such as `termynl.example.com`. That one needs https and has to be reachable from the internet.
2. Press **Connect**. Brain Locker sends you there.
3. Sign in there and allow reading. You come back by yourself, and the first sync starts. There is no key to copy.

Every doc and project you can read in termynl is copied, also those of other people. From then on the locker you choose decides who can read the copies, not termynl. Tasks, issues, sheets and whiteboards are not copied, and only the first 8,000 characters or so of a long doc are.

Archive or delete something in termynl, or lose access to it, and its copy here goes to the trash too. The same when termynl's projects are turned off: their copies go to the trash, and come back as new ones when projects are on again. With more than 10,000 docs and projects, the first 10,000 are copied, and a copy whose original is gone may stay.

Brain Locker can only read, never change anything there. The access lasts up to a year and ends sooner after 30 days without a sync. Then the card says so: press **Connect** again, and what is synced stays. **Disconnect** also ends the access at termynl. If termynl cannot be reached then, remove Brain Locker in termynl under connected apps.

Connect in a browser that is open at the address of your Brain Locker.

## Calendars

Paste the private link of the calendar. Anyone with that link can read the calendar, so treat it like a password.

- **Google:** calendar settings, **Integrate calendar**, "Secret address in iCal format".
- **Outlook.com:** Settings, Calendar, **Shared calendars**, publish it, and copy the ICS link. A work or school account may not allow this.
- **iCloud:** share the calendar, turn on **Public Calendar**, and copy the link.

## Gmail and iCloud Mail

Use an app password, not your normal one. You make it in your Google or Apple account, and for Gmail you need 2-Step Verification first. Enter it with your email address.

## What happens then

- Brain Locker looks for changes by itself, taking turns between the connected apps, about once an hour. **Sync now** does it at once.
- The first time can take a while. Leave the page open until the button says how many are synced. When you close it, the rest follows, a few each time.
- What you delete at the source is removed here too. Nothing is ever written back to the app.
- What you delete here stays deleted, also when it changes at the source. Restore it from the trash and it syncs again.
- An item with a password or key in it is left out, and the card says how many. Such an email is not looked at again.
- **Disconnect** stops the sync. You choose whether the copies go to the trash or stay.
