# Claude Code hooks

Two hooks that connect a Claude Code session to your Brain Locker: one recalls
project context when a session opens, one saves the conversation when it closes.

They are independent of the MCP server. Use either, or both.

## What the hooks do

| Event | Runs on | Action | Cost |
|---|---|---|---|
| `SessionStart` | `startup`, `clear`, `compact` | `POST /recall` and `GET /brief` for this project, prints memories and a compact attention brief | two parallel reads, none on cached compaction |
| `SessionEnd` | every reason (`clear`, `resume`, `logout`, `prompt_input_exit`, `other`) | `POST /capture` with the tail of the conversation | one capture (embedding + often a model call), 30 s hook timeout |

`resume` and `fork` are skipped on start: those transcripts already contain the
earlier injection. `compact` is not skipped — compaction discards it.

On `startup` and `clear` the block that was printed is cached under
`$XDG_CACHE_HOME/brainlocker/session-<session_id>.txt` (`~/.cache/…` by
default). Compaction re-prints that file verbatim and makes no request at all:
the session id survives compaction and rotates on `/clear`, so a cached block is
always the current session's context. With no cache, or one older than 24 h,
compaction falls back to live recall and brief requests. Both appear inside one
6,000-character data frame. The brief is the lean one (due and open commitments
only), retried without the project when it is not registered. It gets at most 3 s
after recall answers, and a failed or slow brief does not discard recall.

## Install, upgrade, check, uninstall

```bash
bash install.sh https://your-worker.workers.dev your-key     # install or upgrade
bash install.sh                                             # reuse existing credentials, or prompt
bash install.sh --check                                     # prove the hooks reach the Worker
bash install.sh --uninstall                                 # remove only our entries
```

PowerShell, for Windows without Git Bash — same behaviour, same guarantees:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-key
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

Re-running is safe: the installer replaces its own entries in
`~/.claude/settings.json` and preserves everything else. It refuses to write a
settings file that is not valid JSON rather than overwriting it.

**Restart any session that is already open.** Claude Code snapshots the hook
config at startup, so a running session keeps the old wiring.

## Where credentials live

`~/.config/brainlocker/config.json` (mode 600), the same file every Brain Locker
hook uses:

```json
{ "workerUrl": "https://your-worker.workers.dev", "authToken": "…" }
```

Nothing is written into `settings.json` and nothing is passed on the hook
command line, so the token never appears in Claude Code's settings or in `ps`.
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

## What is sent

Recall:

```
POST /recall { "query": "<project> decisions and context", "topK": "5", "workspace": "personal", "project": "<project>", "synthesize": "0" }
GET /brief?lean=1&preview=1&workspace=personal&project=<project>
```

with a project-less second recall attempt if the first returns nothing. With no
project (a session opened in `$HOME`), one generic query limited to the last 14
days is sent instead.

The search is sent in the body, so that its words are in no log of addresses. A Brain Locker from before 0.6.0 cannot read that and refuses it: only then the hook asks again with `GET /recall?query=...`. A key for scripts that has ended never causes that. One that still works but may not read notes does, once at each start, so give the key **Read notes**.

Capture:

```json
{
  "content": "Claude Code session <id> — <project>@<branch> — <date> (<reason>)\n\nUser: …\n\nAssistant: …",
  "source": "claude-code",
  "tags": ["<project>"],
  "workspace": "personal"
}
```

Before it is sent, the formatted body — header included — is scanned for
credentials, and each one is replaced with `[redacted]`: your own configured
token wherever it appears, `Bearer <token>` values, provider key shapes (`sk-`,
`ghp_`/`gho_`, `github_pat_`, `xoxb-`/`xoxp-`, AWS `AKIA…`, Google `AIza…`,
Stripe, npm), JWTs, whole PEM private-key blocks, the password in
`scheme://user:password@host`, any other 32+ character token mixing digits
with upper and lower case, and `TOKEN=`/`SECRET=`/`PASSWORD=`/`API_KEY=`/
`*_KEY=`/`CREDENTIALS=` style assignments, including quoted values with
spaces (`DB_PASSWORD="correct horse battery staple"`). Only those shapes: a UUID, a commit
SHA, a file path and ordinary prose are left exactly as they were, because a
memory redacted into uselessness is worse than no memory. Tool output (where
secrets usually live) never reaches the body in the first place.

Context Claude Code injects into user messages never reaches the body either:
`<system-reminder>` blocks (which carry your CLAUDE.md files), slash-command,
local-command, bash and IDE wrappers, and meta records are dropped. Meta,
sidechain, compact-summary and transcript-only records are skipped by their
flags; then each user text block is judged on its own, and a block holding
any tag-like markup (`<name>`) or an instruction-file header anywhere is
dropped whole. The cost of that safe side: a typed message that contains
markup, say "`<button>` needs an accessible name", is not captured.

The transcript is read backwards from the end until three human turns are in
hand (1 MB ceiling), and only human-readable turns survive: `tool_use`,
`tool_result` and `thinking` blocks, sidechain (subagent) lines, `isMeta` lines,
compaction summaries and harness noise such as `<system-reminder>` or
`<command-name>` are all dropped. The body is capped at 2000 characters, newest
turns first.

Set `BRAINLOCKER_WORKSPACE=company` to write to a shared locker instead.
Set `BRAINLOCKER_DRY_RUN=1` to print the capture body instead of sending it.

## What is worth keeping

A session is captured only when it contains at least one human turn of 40+
characters and 200+ characters of conversation (the header does not count) — a
two-word prompt and a wall of tool output is not a session worth keeping.

Opt out of either half:

```bash
BRAINLOCKER_HOOK_RECALL=0    # no recall on session start
BRAINLOCKER_HOOK_CAPTURE=0   # no capture on session end
```

## Overlap with the MCP instructions

`AI_Instructions/CLAUDE_INSTRUCTIONS.md` already tells the model to call `recall`
at the start of every conversation. If you use those instructions with the MCP
server, the SessionStart hook is a second, unprompted recall on the same topic.
It is still useful — it runs before the first token and cannot be skipped — but
if you would rather have only one, set `BRAINLOCKER_HOOK_RECALL=0` and leave the
MCP rule in place.

The SessionEnd capture has no MCP equivalent and does not overlap with anything.

## Failure lines you will see

Hooks report failures on stderr and exit non-zero; Claude Code hides stderr from
a hook that exits 0, which is why nothing is silent any more.

| Line | Meaning |
|---|---|
| `[Brain Locker] recall failed: HTTP 401 … key refused…` | the key is wrong, switched off, past its end date, or without `read`; make a new one and run the installer with it |
| `[Brain Locker] recall failed: HTTP 404 — is BRAINLOCKER_URL / workerUrl the Worker origin?` | the URL points at something that is not the Worker root |
| `[Brain Locker] recall failed: no reply within 15s` | the Worker did not answer in time |
| `[Brain Locker] session capture failed: …` | same causes, on the capture call |
| `SessionEnd hook [<cmd>] failed: …` | Claude Code's own wrapper around the line above |

Nothing here blocks the session. A failed hook costs you the recall or the
capture, not the conversation.

## Windows

The hooks run under Git Bash if it is installed; without it Claude Code falls
back to PowerShell, where `install.sh` will not run. Use `install.ps1` there —
it writes the same credentials file and the same `settings.json` entries, and
Node does the JSON editing in both installers so the two cannot drift. The hook
scripts themselves are plain Node and work either way once they are in
`settings.json`.

### `BRAINLOCKER_NODE` on Windows

`BRAINLOCKER_NODE=<path to node>` (for a computer where `node` is not on PATH) makes the installer run, and register, that node
instead of `node` from PATH. Claude Code runs a hook in Git Bash when it is
installed and in PowerShell when not, and other hosts use `cmd`, so the
registered command has to parse in all of them. A path in quotes at the start of
a command (`"C:/Program Files/node.exe" "..."`) is a syntax error in PowerShell,
which reads a leading string as an expression; a path with no quotes is not, and
runs the same in Git Bash, `cmd`, Windows PowerShell 5.1 and PowerShell 7. A
quoted argument *after* the first word is fine everywhere, so the hook script's
own path may contain spaces.

So on Windows the installer writes a plain absolute `BRAINLOCKER_NODE` bare
(forward slashes, letters, digits and `_ . - ~` only), and quotes any other path
as it always did:

```
C:/Tools/node/node.exe "C:/Users/jo/brainlocker/integrations/claude-code-hooks/session-start.js"
```

With your own `node` on PATH the entry stays `node "..."`. If your host runs hooks in
PowerShell, point `BRAINLOCKER_NODE` at a node.exe whose path has no spaces.

Re-running the installer replaces its own entries, whatever form they have.

The credentials file is written with mode 600, which NTFS ignores; on Windows it
is protected by the permissions of your user profile directory like any other
file under `%USERPROFILE%`.
