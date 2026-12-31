# Saving and finding

Save things in your own words, and ask for them in your own words.

## Save

- **Here:** type on the **Home** screen and save.
- **In an AI app:** say "remember that ...". The app saves it for you.
- **From elsewhere:** see [Connected apps](connected-apps.md) and [Script keys](script-keys.md).

A note goes to the locker you pick, or to your usual one: see [Lockers](lockers.md). One idea a note works best, because search finds whole notes. Saving never changes another note. The same text saved again in the same locker is normally kept only once. A very similar note is saved too, and marked as a possible duplicate.

**Passwords and keys are refused.** If a text holds something that looks like a password or key, nothing is saved and the message says what was found. The check knows common formats only, so do not count on it to catch everything.

### Notes that may disagree

This check is off until an admin turns it on in **Settings > Data and retention > AI use**. Then:

- When your AI app saves a note that is very close to an older one, it is told, so it can ask you which one is right.
- At night, AI reads up to 20 such pairs. The ones that seem to disagree wait on **Home** under **Needs a decision**, both notes side by side.
- You pick one: the new one is right, the old one is right, or both are fine. The note that is not right stays as history, and you can undo it. After "both are fine" you are not asked again. If a note changed after you opened Home, nothing is done: you see the new text and are asked again.

It can be wrong, so read both notes first. No note changes until you answer. In our test with 1,423 made-up everyday notes it listed 2 pairs, and neither really disagreed. Of 30 pairs written to disagree, it found 23. It takes about 250 AI units a night, more with long notes. It stops at a tenth of [the daily limit](ai-limit-and-costs.md#the-daily-limit), so with the usual 8,000 it is never more than 1,200. With a much higher limit, or none, it can be up to 6,400. These numbers are for the usual AI model. In a shared locker, you see a pair only if you may change both notes.

## Find

Ask a question or type a few words. Search looks at meaning and at exact words, so "when does the lease end" can find "the flat is ours until June". A brand new note may first be found by its words only.

An old note that answers comes before a new one that only shares a word. To see how things stand today, say so: ask for the "latest", the "status" or "right now", and newer notes count for more. Of two that fit equally well, the newer one comes first. An older note that fits much better can still be above it.

If search says it matched words only, the AI part was not available for a moment. Your notes are still there.

## Links in notes

In the dashboard a web address in a note is plain text. To open it with a click, turn on **Settings > General > Clickable links**. It counts for this browser only. An address of more than 2,000 characters stays text.

- The link always shows the address it really opens, whatever name the note gives it. An address with letters that only look like normal ones starts with `xn--`. Read it before you click: in a shared locker somebody else may have written the note.
- Cards list the first three addresses of a note. The open note shows all of them.
- Only addresses that start with `http://` or `https://` become links. One with a user name in it, like `https://name@example.com`, stays text.

## Projects and tags

A **project** groups the notes of one piece of work. A **tag** is a loose label. You can write tags in the text, like `#garden`.

## Tasks and dates

When a note holds a promise or a date, it can show up under **Open loops** or **Due**. To be reminded on a device, turn on notifications there in **Settings > Notifications**.

## Standing instructions

Ask your AI app to "always remind me of this when the topic comes up" and the note becomes a standing instruction. It is shown to your AI apps when a question closely matches it. In a shared locker it reaches everyone's AI apps, so be careful with those.

## Change, undo and delete

- Each note keeps its earlier versions: open the note to see them and to undo.
- A deleted note waits in the **trash** for 14 days, unless an admin chose another number. Find the trash in **Settings > Data and retention > History and trash**.
- After that it is gone for good, except in backups you made and, for a few more days, in [Cloudflare's own history](backup-and-restore.md#go-back-to-an-earlier-moment).
- When you delete a note or mark it **Wrong**, the automatic summaries and waiting insights made from it are hidden from your AI apps and your searches. At night such a summary goes to the trash, and a new one can be made without that note. One that you changed yourself or marked as canonical stays, with a warning.
