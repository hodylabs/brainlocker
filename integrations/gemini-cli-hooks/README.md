# Gemini CLI hooks

One hook that connects a Gemini CLI session to your Brain Locker: it recalls
project context when a session opens. It does not save sessions.

It is independent of the MCP server. Use either, or both.

> **Not tested in a live session yet.** The hook follows Gemini CLI's documentation and passes our own tests,
> but nobody has confirmed it in a running Gemini CLI. See
> [what is not confirmed](#not-tested-in-a-live-session-yet).

## What the hook does

| Event | Runs on | Action | Cost |
|---|---|---|---|
| `SessionStart` | `startup`, `clear` (`resume` is skipped) | `POST /recall` and `GET /brief` for this project, returns memories and a compact attention brief as `additionalContext` | two parallel reads, capped at 3s total |

`resume` is skipped: that transcript already holds the earlier injection, the
same reasoning every adapter in this repo uses for a resumed session.
`startup` and `clear` always run a fresh recall.

[Gemini CLI's documentation](https://geminicli.com/docs/hooks/reference/) says `SessionStart` does not run
when it compresses a long conversation, so the recalled notes are not added again after that.

Output on stdout, only when there is something to say - Gemini CLI's docs are
explicit that only JSON belongs on stdout for this hook, so unlike the Codex
adapter there is no plain-text fallback:

```json
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"[Brain Locker] Context recalled ...\n----- Brain Locker notes (begin) -----\n1. ...\n----- Brain Locker notes (end) -----\n"}}
```

Nothing is printed, and the process exits 0, when there is nothing worth
recalling. A hard failure (refused key, Worker down, timeout) is reported on
stderr prefixed `[Brain Locker]` and the process exits 1 - that is the only
error channel, matching every other adapter in this repo.

## Why the 3-second cap is load-bearing here

Gemini CLI waits for this hook. Without a `timeout` it would wait up to 60
seconds, so the hook keeps its own limit of 3 seconds (`capMs: 3000` in
`session-start.js`).

A comment in `session-start.js` explains why passing `capMs` makes 3000ms a hard ceiling on the
network portion of the hook (one shared deadline computed up front, an
`AbortController` tied to it, a `settle()` that races the brief against that
same deadline, and no retry loop that could push past it). The one thing the
cap does **not** cover is the local, synchronous git-remote lookup used to
name the project (`execFileSync`, its own 2000ms timeout in `core.js`) - that
runs before the deadline is computed, is identical for every adapter in this
repo.

`install.sh` and `install.ps1` also set `timeout: 3000` for the hook in
`settings.json`, so Gemini CLI itself stops waiting after 3 seconds.

## Install, upgrade, check, uninstall

```bash
bash install.sh https://your-worker.workers.dev your-key     # install or upgrade
bash install.sh                                              # reuse existing credentials, or prompt
bash install.sh --check                                      # prove the hook reaches the Worker
bash install.sh --uninstall                                  # remove only our entry
```

PowerShell, for Windows:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-key
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

Re-running is safe: the installer replaces its own entry in
`~/.gemini/settings.json` and preserves everything else. It refuses to write a
settings file that is not valid JSON rather than overwriting it, and it backs
up the file before writing (`<file>.bak-<timestamp>`).

**Restart any session that is already open.** Gemini CLI reads hook
configuration at startup, so a running session keeps the old wiring.

**Windows:** `install.ps1` does the same as `install.sh`, but it has not been tried
with Gemini CLI on Windows.

## Where the hook is registered

The installer writes to the **user-level** settings file by default, so one
install covers every project you open in Gemini CLI:

```
~/.gemini/settings.json    (user, default; overridable with GEMINI_SETTINGS_FILE)
```

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "node \"/absolute/path/to/gemini-cli-hooks/session-start.js\"", "timeout": 3000 }
        ]
      }
    ]
  }
}
```

### Alternative: project-level settings file

If you would rather scope this to one project, paste the same snippet into
the project's own settings file instead:

```
.gemini/settings.json      (project)
```

The installer does **not** write this file for you. Gemini CLI fingerprints
project-level hook commands and shows a trust prompt whenever that command
changes, so a silent write here would trip that prompt on every teammate's
next run - pasting it by hand keeps that decision in the hands of whoever owns
the project checkout.

A third location, `/etc/gemini-cli/settings.json` (system), also exists in the
vendor docs. This adapter never writes there; it is mentioned here only so you
know it is a place Gemini CLI itself might look.

## Where credentials live

`~/.config/brainlocker/config.json` (mode 600), the same file every Brain Locker
hook uses:

```json
{ "workerUrl": "https://your-worker.workers.dev", "authToken": "…" }
```

Nothing is written into `settings.json` and nothing is passed on the hook
command line, so the token never appears in Gemini CLI's settings or in `ps`.
`BRAINLOCKER_URL` and `BRAINLOCKER_TOKEN` in the environment take precedence
when set.

### The key

`authToken` holds a key for scripts, not your sign-in. Make one in the Brain Locker dashboard under
**Settings, Backup, Keys for scripts**, and tick:

- **Read notes** (`read`) for recall

Every Brain Locker hook on this computer reads the same file, and an installer that is given a key
replaces the one there. So tick what all of them need: `read`, and `write` too if any of them saves
sessions.

A key for **My Locker** reaches only your own notes. To recall from shared lockers instead
(`BRAINLOCKER_WORKSPACE=company`), make the key for **Everything I can see**. Recall then reads every
shared locker you are in. With a key for one shared locker and without that setting, this hook finds nothing.

A key ends after 90 days unless you choose another time. When it ends, make a new one and run the
installer with it.

## What is sent

```
POST /recall { "query": "<project> decisions and context", "topK": "5", "workspace": "personal", "project": "<project>", "synthesize": "0" }
GET /brief?lean=1&preview=1&workspace=personal&project=<project>
```

with a project-less second recall attempt if the first returns nothing. With
no project (a session opened in `$HOME`), one generic query limited to the
last 14 days is sent instead. This is the shared `performRecall` plan every
hook adapter in this repo uses (see `integrations/agent-hooks-core/core.js`),
run here with a 3 second limit.

The search is sent in the body, so that its words are in no log of addresses. A Brain Locker from before 0.6.0 cannot read that and refuses it: only then the hook asks again with `GET /recall?query=...`. A key for scripts that has ended never causes that. One that still works but may not read notes does, once at each start, so give the key **Read notes**.

## Opt out

```bash
BRAINLOCKER_HOOK_RECALL=0    # no recall on session start
```

## Failure lines you will see

| Line | Meaning |
|---|---|
| `[Brain Locker] recall failed: HTTP 401 … key refused…` | the key is wrong, switched off, past its end date, or without `read`; make a new one and run the installer with it |
| `[Brain Locker] recall failed: HTTP 404 …` | the URL points at something that is not the Worker root |
| `[Brain Locker] recall failed: no reply within 3.0s` | the Worker did not answer within this adapter's cap |

Nothing here blocks the session. A failed hook costs you the recall, not the
conversation.

## Not tested in a live session yet

The hook follows [Gemini CLI's documentation](https://geminicli.com/docs/hooks/reference/), read on
2026-12-22. Not confirmed in a running Gemini CLI:

- **A resumed session.** `resume` is skipped because that conversation should still hold the notes from its
  start.
- **How much text it accepts.** The documentation gives no limit for `additionalContext`. The hook sends at
  most 6,000 characters, like every other hook here.
- **Windows.**

## Try it yourself

1. Run `bash install.sh https://your-worker.workers.dev your-key`. It prints `Wrote .../config.json` and
   `Updated .../.gemini/settings.json`.
2. Run `bash install.sh --check`. It shows the notes a session would get, or nothing when there are none.
3. Open a **new** Gemini CLI session in a project that has notes. The recalled notes should be there before your
   first prompt.
4. Open a session in an empty folder. It should start normally, with no error.
5. Set `BRAINLOCKER_URL` to an address that does not answer and open a session. It should be usable
   within a few seconds.
6. Run `bash install.sh --uninstall`. The entry is gone from `~/.gemini/settings.json`, and your credentials
   file is still there.
