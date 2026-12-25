# Skills

A skill is a page of steps for one job, such as answering a repair request or writing a proposal. You write it once, or let an AI app write it for you, and your AI apps can read it when that job comes up.

A note says what you know. A skill says how you want something done. Skills have their own **Skills** page and do not turn up when you search your notes.

## Write a skill

1. Open **Skills** and press **New skill**.
2. Fill in **Name**. Under it you see the name AI apps use: small letters with hyphens, such as `answer-a-repair-request`. That name cannot be changed later. To use another one, [copy the skill](#copy-a-skill).
3. Fill in **Use this when**, for example "A customer writes that a toy is broken". An AI app reads this line first, to see if the skill fits.
4. Write **The steps**, in plain text.
5. Choose a locker under **Save to**. The line next to it says what happens next.
6. Press **Publish** or **Send for approval**, whichever is there. **Save as draft** keeps it for later: no AI app sees a draft. To see it again, sign in with a passkey, Google or single sign-on, not with a token.

Whoever can add a note to a locker can also write a skill for it. An AI app can do it for you too: see [Let your AI app save a skill](#let-your-ai-app-save-a-skill).

Do not put passwords or keys in a skill. Text that looks like one is refused, but this knows common formats only.

## Let your AI app save a skill

First [connect the app](connect-ai-apps.md). Then ask for it in the chat:

- "Save the way we just did this as a skill."
- "Make a skill of this for the Sales locker, and show me the text first."
- "Change our proposal skill: the price goes on page one."

What happens next depends on the locker:

- **My Locker:** it is saved and in use at once. This is also where it goes if you name no locker.
- **A shared locker, the Family Locker or the Company Locker:** it waits on **Review** until somebody who can approve there says yes. Until then no AI app gets it.
- **A shared locker where only you can approve:** it waits for you. Sign in, open **Review**, read it, and press **Approve** or **Discard draft**.

If you change a skill, the old version is kept under **Earlier versions**. A draft of yours, or a version of yours that waits, is never overwritten: the app is told to leave it alone. The skill says which app wrote it, by the name the app gave itself.

**In My Locker nobody takes a second look.** The app is told to save a skill only when you ask, and to show you the text first, but an AI can be misled, for example by a web page it just read. So read what it wants to save. If you find a skill you did not ask for, [archive it](#archive-a-skill).

If your app says it cannot save skills, or cannot find one, it may not know the new tools yet.

- **ChatGPT:** open [chatgpt.com](https://chatgpt.com) in a browser, go to Brain Locker in your apps in **Settings**, and press **Refresh**. The phone app does not have this button. Then start a new chat, on the phone too.
- **Other apps:** disconnect Brain Locker in the app and connect it again.

## Share a skill

The [locker](lockers.md) decides who has the skill:

- **My Locker:** your own AI apps. Nobody has to approve it.
- **A Team Locker or the Company Locker** (in a family, a Shared Locker or the Family Locker): everybody in that locker, once it is approved.

A published skill is on for everybody in its locker. If a locker is closed, its skills are hidden until it opens again. If someone leaves a locker, their AI apps can no longer read its skills there. If a locker is deleted, its skills are deleted too.

## Who approves

In a shared locker, a second person has to approve every new skill and every change, even if notes there need no approval. A skill steers the AI apps of everybody in the locker, so two people look at it.

- Skills that wait are counted in the number on **Review**, together with waiting notes. There is no email or push message.
- An approver or owner opens **Review**, reads the exact text and presses **Approve** or **Reject**. Rejecting needs a reason, which the author sees.
- For a change, the old and the new lines are shown together.
- Lines that deserve a closer look are marked. The mark is only a hint: a line without one can be wrong too.
- An approval counts for that exact text. If the text changes, it has to be approved again.
- If you are the only one who can approve in a locker, your own skill counts right away. One that an AI app saved for you waits for your **Approve** on **Review**. If your Brain Locker has single sign-on, sign in with that for this, as for approving: a passkey is not enough.
- If the author is suspended or no longer in the locker, their skill cannot be approved. Reject it. To keep the text, open the skill after that and press **Change** or **Use again** to send it in your own name.

No AI app can approve a skill, its own included.

To take back a skill of your own that waits, open it and press **Withdraw**. A version that is in use stays in use.

## Change a skill

Open it and press **Change**. The version in use stays in use until the new one is published.

If somebody else's version was published after you started, Brain Locker says so above your text. Nothing you typed is lost. **Compare** shows what your text would change. Saving again goes on from the newer version.

**Earlier versions** are at the bottom of the skill. **Compare** shows what changed since then. **Use again** makes a new version with the old text, and in a shared locker that one needs approval too.

## Copy a skill

Open it and press **Copy**. Choose the locker, and another name if you like. In the same locker, the copy needs another name.

The copy is a new skill. In a shared locker it waits for approval like any other. Later changes to one do not reach the other.

## Archive a skill

Open it, press **Archive** and confirm. No AI app can use it any more, for everybody in its locker. All its versions are kept, and its name stays taken.

In My Locker, you do this yourself. In a shared locker, those who can approve there can do it, and so can the author if their own skills count there right away. The same people can restore it.

To bring it back, open **Archived skills** at the bottom of the **Skills** page, choose the skill and press **Restore**.

## Switch a skill off for yourself

Turn off **Use it in my AI apps** on the skill, or its switch in the list. Your own AI apps no longer get it. Everybody else keeps their own choice.

## Use a skill in an AI app

First [connect the app](connect-ai-apps.md). Then ask in your own words:

- "Use our proposal skill for this customer."
- "Which skills do we have?"

An app may also look for a skill by itself. Apps differ in this, so name the skill if yours does not. If two lockers have a skill with the same name, say which locker you mean.

The app gets the steps together with a notice: which locker the skill is from, who wrote and approved it, and that it must ask you before it sends data, deletes, pays or changes access.

## Bring in a SKILL.md file

Many AI tools keep a skill in a file called `SKILL.md`.

1. Open **Skills** and press **Import**.
2. Press **Choose a file**. Nothing is saved yet: you see what would be saved, and what is **Left out**.
3. Read all of it, above all when the file is from someone else. Characters you cannot see are taken out, and the page says how many there were.
4. Choose a locker and publish it, or press **Change it first**.

Only the name, the description and the text come along. **Scripts and other files do not.** If a step needs one, change that step or take it out.

## Take a skill out

Open the skill and press **Export**. You get the published version as a `SKILL.md` file. It is a copy: later changes in Brain Locker do not reach it.

## What a skill can never do

- **It cannot get into a shared locker unseen.** An AI app can send one in, but a person who is signed in to Brain Locker approves it. No AI app can approve, archive or delete a skill, switch one on or off, or read a text that is not approved yet.
- **It cannot run a program.** A skill is only text.
- **It gives no new rights.** An AI app with a skill can do no more in Brain Locker than without it.
- **It cannot say yes for you.** The notice tells the AI app that a skill gives no permission to send, delete or pay.

The notice helps, but it cannot guarantee that an AI is never misled. Read a skill before you publish or approve it, or let an AI app save it, and check what your AI app does with it.

## Limits

- The steps can be up to 32 KB of text, and a file you import up to 64 KB. Above 500 lines you get a warning, because shorter skills are easier to follow.
- **Use this when** can be up to 1,024 characters.
- A locker holds at most 100 published skills.
- You can have 20 drafts in each locker. When you restore a backup, drafts that do not fit are left out, and the page says how many. Publish or discard some, then restore the same file again. If you changed the skill in the meantime, its old draft stays out.
- A draft keeps its name, so a name can be taken by a draft you cannot see. The name is free for others once the author has left the locker. The draft is then deleted when somebody uses the name.
