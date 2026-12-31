# Codex CLI hooks

Two hooks that connect a Codex CLI session to your Brain Locker: one recalls
project context when a session opens, one saves the tail of the conversation
when it closes.

They are independent of the MCP server. Use either, or both.

It saves the last few turns of each session to your Brain Locker. You can forget any saved session, and
turn saving off at any time.

> **Not tested in a live session yet.** The hooks follow Codex's documentation and pass our own tests, but
> nobody has confirmed them in a running Codex CLI. See [what is not confirmed](#not-tested-in-a-live-session-yet).

## What the hooks do

| Event | Action | Cost |
|---|---|---|
| `SessionStart` | `POST /recall` and `GET /brief` for this project, prints memories and a compact attention brief | two parallel reads |
| `SessionEnd` | dispatches a detached worker that reads the transcript and, if there is enough conversation, calls `POST /capture` with the last few user turns | one capture (embedding + often a model call), off the hook's own clock |

`resume` and `fork` are skipped on start: those transcripts already contain the
earlier injection. `compact` is not skipped, since compaction discards it. On
`startup` and `clear` the printed block is cached under
`$XDG_CACHE_HOME/brainlocker/session-codex-<session_id>.txt`
(`~/.cache/…` by default) so a rerun after compaction re-emits it instead of
paying for another recall.

A session is captured **at most once, ever**. [Codex's documentation](https://learn.chatgpt.com/docs/hooks)
says `SessionEnd` runs when an open conversation is archived or deleted, when it is closed normally, or
after 30 minutes idle, and that its `reason` is always `other` for now. The first capture that succeeds
sets a marker, and every later one does nothing.

## The 1-3s SessionEnd problem

Codex's `SessionEnd` hook is documented with a 1s default timeout and a 3s
max - nowhere near enough to read a transcript, embed it and wait on a model
call. So `session-end.js` does almost nothing: it reads stdin, checks that a
transcript path exists and that capture is not disabled, then spawns
`capture-worker.js` as a **detached, unref'd** child process and exits. The
worker is not on that clock; it gets a 20s budget of its own to do the actual
work.

The worker reads the transcript only when its real path (after resolving `..`
and every symlink) is inside `$CODEX_HOME/sessions/` (default
`~/.codex/sessions/`), where Codex writes its rollout files. A path anywhere
else, or a symlink pointing out of that directory, is refused and nothing is
sent.

Whether Codex lets that detached process finish after the hook itself has
exited is not confirmed. If it does not, nothing is saved.

## Install, upgrade, check, uninstall

```bash
bash install.sh https://your-worker.workers.dev your-key     # install or upgrade
bash install.sh                                              # reuse existing credentials, or prompt
bash install.sh --check                                      # prove the hooks reach the Worker
bash install.sh --uninstall                                  # remove only our entries
```

PowerShell, for Windows without Git Bash - same behaviour, same guarantees:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-key
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

Re-running is safe: the installer replaces its own entries in
`~/.codex/hooks.json` and preserves everything else. It refuses to write a
hooks file that is not valid JSON rather than overwriting it.

When `CODEX_HOME` is set, the file is `$CODEX_HOME/hooks.json`. Set `CODEX_HOOKS_FILE` for any other path.

**Then trust the hooks, and restart any session that is already open.** Codex skips new and changed hooks
until you have reviewed them: run `/hooks` in Codex and trust both. It reads its hook config at startup, so
a running session keeps the old wiring.

On Windows, `BRAINLOCKER_NODE` is registered without quotes when it is a plain
absolute path with no spaces, because a quoted program path at the start
of a command is a syntax error in PowerShell and a bare one runs the same in Git
Bash, `cmd` and PowerShell. Any other path stays quoted. See
[`claude-code-hooks`](../claude-code-hooks/README.md#brainlocker_node-on-windows)
for the reasoning.

### What gets written to `~/.codex/hooks.json`

```json
{
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "node \"/path/to/codex-cli-hooks/session-start.js\"" }] }
    ],
    "SessionEnd": [
      { "hooks": [{ "type": "command", "command": "node \"/path/to/codex-cli-hooks/session-end.js\"", "timeout": 3 }] }
    ]
  }
}
```

### Project-level install (not written by install.sh)

Codex CLI also reads a project-level `.codex/hooks.json` (same shape as
above, scoped to one checkout). `install.sh`/`install.ps1` only ever write the
user-level file; to install at the project level instead, copy the relevant
block above into `.codex/hooks.json` at your repo root, with paths pointed at
this checkout of `codex-cli-hooks/`.

### `config.toml` inline alternative

Codex CLI also reads hooks from `~/.codex/config.toml` (or a project's `.codex/config.toml`). The
installer does not write TOML. By hand, the same two hooks are:

```toml
[[hooks.SessionStart]]
[[hooks.SessionStart.hooks]]
type = "command"
command = 'node "/path/to/codex-cli-hooks/session-start.js"'

[[hooks.SessionEnd]]
[[hooks.SessionEnd.hooks]]
type = "command"
command = 'node "/path/to/codex-cli-hooks/session-end.js"'
timeout = 3
```

`timeout` is in seconds. Use either `hooks.json` or `config.toml`, not both.

## Where credentials live

`~/.config/brainlocker/config.json` (mode 600), the same file every Brain Locker
hook uses:

```json
{ "workerUrl": "https://your-worker.workers.dev", "authToken": "…" }
```

Nothing is written into `hooks.json` and nothing is passed on the hook command
line, so the token never appears in Codex CLI's config or in `ps`.
`BRAINLOCKER_URL` and `BRAINLOCKER_TOKEN` in the environment take precedence
when set.

### The key

`authToken` holds a key for scripts, not your sign-in. Make one in the Brain Locker dashboard under
**Settings, Backup, Keys for scripts**, and tick:

- **Read notes** (`read`) for recall
- **Add and change notes** (`write`) for saving sessions; leave it out if you turn capture off

Every Brain Locker hook on this computer reads the same file, and an installer that is given a key
replaces the one there. So tick what all of them need: `read`, and `write` too if any of them saves
sessions.

A key for **My Locker** reaches only your own notes. To use shared lockers
(`BRAINLOCKER_WORKSPACE=company`), make the key for **Everything I can see**. Recall then reads every
shared locker you are in, and a session is saved to your usual shared locker, or to the only one you are in.
If you are in several and none of them is your usual one, choose it first in **Settings, Lockers, New memories
go to**: until then the save is refused and nothing is kept. The same happens with a key for My Locker.

With a key for one shared locker, hooks left on personal find nothing and cannot save.

A key ends after 90 days unless you choose another time. When it ends, make a new one and run the
installer with it. `--check` does not test saving (it only sends captures that are still waiting), so a key without `write` may show
up at the first save.

## Privacy: what is sent

Recall:

```
POST /recall { "query": "<project> decisions and context", "topK": "5", "workspace": "personal", "project": "<project>", "synthesize": "0" }
GET /brief?lean=1&preview=1&workspace=personal&project=<project>
```

with a project-less second recall attempt if the first returns nothing. With
no project (a session opened in `$HOME`), one generic query limited to the
last 14 days is sent instead.

The search is sent in the body, so that its words are in no log of addresses. A Brain Locker from before 0.6.0 cannot read that and refuses it: only then the hook asks again with `GET /recall?query=...`. A key for scripts that has ended never causes that. One that still works but may not read notes does, once at each start, so give the key **Read notes**.

Capture saves **the last three user turns of the session only, redacted, and
capped at 2000 characters** - this is not a transcript dump:

```json
{
  "content": "Codex session in <project>, <date>\n\nUser: …\n\nUser: …\n\nUser: …",
  "source": "codex-session",
  "tags": ["<project>"],
  "workspace": "personal"
}
```

Codex writes injected context into `role: user` records, one content block
each: your AGENTS.md files (`# AGENTS.md instructions for …` with an
`<INSTRUCTIONS>` body), `<environment_context>` (working directory, shell,
timezone), `<recommended_plugins>`, `<turn_aborted>` and wrappers from tools
that drive Codex. None of it is captured. Record type and role come first:
`developer` and `system` records, tool output, non-text blocks and user
events Codex marks as injected are never read. Then each remaining user block
is judged on its own, and a block holding any tag-like markup (`<name>`) or an
instruction-file header anywhere is dropped whole, because injected context
can follow typed text in the same block. A prompt Codex logs twice counts once.

The cost of that safe side: a typed message that contains markup, say
"`<button>` needs an accessible name", is not captured.

Before it is sent, the content is scanned for credentials and each one is
replaced with `[redacted]`: your own configured token wherever it appears,
`Bearer <token>` values, provider key shapes (`sk-`, `ghp_`/`gho_`,
`github_pat_`, `xoxb-`/`xoxp-`, AWS `AKIA…`, Google `AIza…`, Stripe, npm),
JWTs, whole PEM private-key blocks, the password in
`scheme://user:password@host`, any other 32+ character token mixing digits
with upper and lower case, and `TOKEN=`/`SECRET=`/`PASSWORD=`/`API_KEY=`/
`*_KEY=`/`CREDENTIALS=` style assignments, including quoted values with
spaces (`DB_PASSWORD="correct horse battery staple"`). A UUID, a commit SHA, a file path
and ordinary prose are left exactly as they were.

A session is captured only when at least one of your messages is 40+ characters and
your messages total 200+ characters - a two-word prompt is not a session
worth keeping.

You can forget any captured session (`forget` in the MCP tools, or the
dashboard) the same as any other memory. Turn capture off any time:

```bash
BRAINLOCKER_HOOK_RECALL=0           # no recall on session start
BRAINLOCKER_HOOK_CAPTURE=0          # no capture on session end, any client
BRAINLOCKER_HOOK_CAPTURE_CODEX=0    # no capture on session end, Codex only
BRAINLOCKER_WORKSPACE=company       # write to a shared locker instead of personal
BRAINLOCKER_DRY_RUN=1               # print the capture body instead of sending it
```

## A failed capture is kept, not lost

When Brain Locker reaches the free plan's daily database limit, the Worker
answers `POST /capture` with `HTTP 429` and `error: "daily_limit"`. Any capture
that fails to upload (network error, 5xx, or 429) is kept as one file in `~/.cache/brainlocker/capture-spool/codex/`: a 0700
directory the hook creates and checks is yours and not a symlink, each file
0600, written to a temporary name and renamed into place. The "kept" line
prints only after that file exists; if it cannot be written safely you see
`Brain Locker: could not save this session, and could not keep it on this
computer to retry. This capture is lost.` instead. At most 20 files or 5 MB
are kept, oldest dropped first.

The next session start retries them only after recall has been printed: at
most 2, inside what is left of a 3 second window from when the hook started,
stopping at the first failure. Each file is deleted only after its own upload
succeeds, so an interrupted retry never loses or duplicates one. A 400/413/422
drops that file, since it would be refused the same way again. A save refused
for its key (401/403) is not kept at all: that needs a working key, not a
retry.
A save refused because a locker limits who can add to it is not kept, and one
that was already waiting is dropped. A drop happens at session start, after
recall is printed, and its message goes to stderr with exit 0, so you may not
see it: a non-zero exit there could cost you the recalled context.

`install.sh --check` reports how many captures are currently waiting to
retry.

## Failure lines you will see

`session-start.js` reports failures on stderr and exits non-zero, same
convention as every other adapter in this repo:

| Line | Meaning |
|---|---|
| `[Brain Locker] recall failed: HTTP 401 … key refused…` | the key is wrong, switched off, past its end date, or without `read`; make a new one and run the installer with it |
| `[Brain Locker] recall failed: HTTP 404 - is BRAINLOCKER_URL / workerUrl the Worker origin?` | the URL points at something that is not the Worker root |
| `[Brain Locker] recall failed: no reply within 15s` | the Worker did not answer in time |
| `Brain Locker: daily database limit reached (resets 00:00 UTC). Capture kept on this computer to retry.` | the free plan's daily D1 cap is spent; the capture is spooled, not lost |
| `Brain Locker: could not save this session right now. Capture kept on this computer to retry.` | a network error or a 5xx; also spooled |

These last two are not the `[Brain Locker] session capture failed: …` line
below, and do not set a non-zero exit code: a spooled capture is a handled,
recoverable condition, not a hard failure. A 401/403 still uses the old line
and exit code, since retrying it would not help.

`session-end.js` itself almost never fails visibly - it does too little to
fail. A failed capture is reported by `capture-worker.js`, in its own detached
process, so its stderr line has nowhere obvious to land in a real Codex CLI
run; `install.sh --check` is the reliable way to see it.

## Not tested in a live session yet

The hook file, the event names and the input fields (`session_id`, `transcript_path`, `source`) follow
[Codex's documentation](https://learn.chatgpt.com/docs/hooks), read on 2026-12-22. Not confirmed in a running
Codex CLI:

- **Whether the detached process that saves the session survives** after the hook has exited. If Codex
  ends the whole process group, the session is not saved and you see no message.
- **The transcript format.** Codex says it is not a stable interface and may change. The parser in
  `capture-worker.js` tries a `response_item` record with `payload.type: 'message'`, an
  `event_msg`/`user_message` record and a flat `{role, content}` record, and skips anything else.

## Try it yourself

1. Run `bash install.sh https://your-worker.workers.dev your-key` and check that `~/.codex/hooks.json` has
   the `SessionStart` and `SessionEnd` entries.
2. Start Codex in a git checkout, run `/hooks`, and trust both hooks. Start a new session. The
   recalled notes should be there before your first prompt.
3. Have a real conversation and close it. Your own messages must be at least 200 characters together, and one
   of them at least 40: what Codex says does not count.
4. Wait 20 seconds and run `bash install.sh --check`. "Last successful capture" should show the time, not
   "never".
5. Find the saved note in Brain Locker: the last few things you typed, no secrets, short.
