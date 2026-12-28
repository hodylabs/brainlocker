# Connected apps

Brain Locker can keep copies of what is in Notion, Macro, a calendar or a mailbox, so you find it next to your own notes.

An admin connects them in **Settings > Integrations**. Each app can be connected once for the whole Brain Locker. Choose where its notes go before the first sync: a shared locker shows them to everyone who can open it. While that locker is off, the app pauses.

## Notion

1. Create an internal connection at [app.notion.com/developers/connections](https://app.notion.com/developers/connections).
2. In Notion, share the pages you want with that connection. Nothing else is read.
3. Paste its secret in Brain Locker.

## Macro

1. In [Macro](https://macro.com), open **Settings > API Keys** and make a key.
2. Paste it in Brain Locker.

Every document you own is copied. Tasks, email, chat and documents that others shared with you are not. Macro cannot limit this to some documents, so think twice before you choose a shared locker.

The key can do everything you can do in Macro. Brain Locker only reads with it and keeps it encrypted, but after **Disconnect** also delete the key in Macro.

With more than 2,000 documents and tasks together, the newest are copied, and a document you delete in Macro stays here.

## Calendars

Paste the private link of the calendar. Anyone with that link can read the calendar, so treat it like a password.

- **Google:** calendar settings, **Integrate calendar**, "Secret address in iCal format".
- **Outlook.com:** Settings, Calendar, **Shared calendars**, publish it, and copy the ICS link. A work or school account may not allow this.
- **iCloud:** share the calendar, turn on **Public Calendar**, and copy the link.

## Gmail and iCloud Mail

Use an app password, not your normal one. You make it in your Google or Apple account, and for Gmail you need 2-Step Verification first. Enter it with your email address.

## What happens then

- Brain Locker looks for changes by itself, taking turns between the connected apps, about once an hour. **Sync now** does it at once.
- What you delete at the source is removed here too. Nothing is ever written back to the app.
- An item with a password or key in it is left out, and the card says how many. Such an email is not looked at again.
- **Disconnect** stops the sync. You choose whether the copies go to the trash or stay.
