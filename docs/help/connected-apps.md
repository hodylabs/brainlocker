# Connected apps

Brain Locker can keep copies of what is in Notion, a calendar or a mailbox, so you find it next to your own notes.

An admin connects them in **Settings > Integrations**. Each app can be connected once for the whole Brain Locker. Choose where its notes go before the first sync: a shared locker shows them to everyone who can open it. While that locker is off, the app pauses.

## Notion

1. Create an internal connection at [app.notion.com/developers/connections](https://app.notion.com/developers/connections).
2. In Notion, share the pages you want with that connection. Nothing else is read.
3. Paste its secret in Brain Locker.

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
- What you delete here stays deleted, also when it changes at the source. Restore it from the trash and it syncs again.
- An item with a password or key in it is left out, and the card says how many. Such an email is not looked at again.
- **Disconnect** stops the sync. You choose whether the copies go to the trash or stay.
