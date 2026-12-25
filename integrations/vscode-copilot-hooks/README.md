# VS Code GitHub Copilot hooks (Local harness only)

> **Scope warning.** This adapter targets VS Code's built-in Copilot **Local
> harness** hooks only - the ones that run inside VS Code itself against your
> local workspace. It does **not** target, and has not been tested against,
> **GitHub Copilot CLI**, the **Copilot cloud agent**, or **Agent Host**. Those
> are a separate hooks system with camelCase field names and their own
> reference documentation. Do not point this installer at a CLI or cloud-agent
> config file.

One hook that connects a VS Code Copilot Local harness chat session to your
Brain Locker: it recalls project context when a session opens. There is no
capture (SessionEnd-equivalent) half - see "Why no capture" below.

It is independent of the MCP server. Use either, or both.

> **Not tested in a live session yet, and VS Code is replacing this harness.** Nobody has confirmed this
> hook in a running VS Code. [VS Code's documentation](https://code.visualstudio.com/docs/agent-customization/hooks)
> (read on 2026-12-22) says the Local harness is deprecated and will be removed in February 2027. The Copilot harness
> that replaces it has its own hook format, and we do not know whether this hook works there. For memory you
> can rely on, connect the MCP server.

## What the hook does

| Event | Runs on | Action | Cost |
|---|---|---|---|
| `SessionStart` | every start except `resume` and `fork` (see [what is not confirmed](#not-tested-in-a-live-session-yet)) | `POST /recall` and `GET /brief` for this project, returns memories and a compact attention brief as `additionalContext` | two parallel reads, none on a cached compact-like rerun |

`resume` and `fork` are skipped, matching the Claude Code and Codex adapters
(their transcripts already contain the earlier injection). This is a
best guess, not confirmed VS Code Copilot behaviour.

Output on stdout, only when there is something to say:

```json
{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"[Brain Locker] Context recalled ...\n----- Brain Locker notes (begin) -----\n1. ...\n----- Brain Locker notes (end) -----\n"}}
```

Nothing is printed, and the process exits 0, when there is nothing worth
recalling. A hard failure (refused key, Worker down, timeout) is reported on
stderr prefixed `[Brain Locker]` and the process exits 1 - that is the only
error channel, matching every other adapter in this repo.

## Install, upgrade, check, uninstall

```bash
bash install.sh https://your-worker.workers.dev your-key     # install or upgrade
bash install.sh                                              # reuse existing credentials, or prompt
bash install.sh --check                                      # prove the hook reaches the Worker and is installed
bash install.sh --uninstall                                  # remove only our entry
```

PowerShell, for Windows:

```powershell
.\install.ps1 -WorkerUrl https://your-worker.workers.dev -Token your-key
.\install.ps1            # reuse existing credentials, or prompt
.\install.ps1 -Check
.\install.ps1 -Uninstall
```

Re-running is safe: the installer replaces its own entry in the hooks file and
preserves everything else in it. It refuses to write a hooks file that is not
valid JSON rather than overwriting it, and it backs up the file before writing
(`<file>.bak-<timestamp>`).

**Reload the window after installing.** VS Code reads hook configuration at
startup (or window reload), so a running session keeps the old wiring.

## Where the hook is registered

The installer writes to the **user-level** hooks file by default, so one
install covers every workspace you open in VS Code - the same UX as Claude
Code's `~/.claude/settings.json`:

```
~/.copilot/hooks/brainlocker.json
```

```json
{
  "hooks": {
    "SessionStart": [
      { "type": "command", "command": "node \"/absolute/path/to/vscode-copilot-hooks/session-start.js\"" }
    ]
  }
}
```

### Alternative: workspace-level hooks file

If you would rather scope this to one project, VS Code also reads a
workspace-level file: `.github/hooks/*.json` inside the repository. The
installer does not write this file for you - create it by hand (or copy the
snippet below into a file such as `.github/hooks/brainlocker.json`):

```json
{
  "hooks": {
    "SessionStart": [
      { "type": "command", "command": "node \"/absolute/path/to/vscode-copilot-hooks/session-start.js\"" }
    ]
  }
}
```

Use an absolute path to `session-start.js` either way; VS Code's working
directory when it runs a hook command is not guaranteed to be this checkout.

Custom-agent frontmatter and plugin hook files are two more places VS Code
Copilot can source hooks from. Both exist in the Local harness but are out of
scope for this installer - it only ever touches the one file above.

## Where credentials live

`~/.config/brainlocker/config.json` (mode 600), the same file every Brain Locker
hook uses:

```json
{ "workerUrl": "https://your-worker.workers.dev", "authToken": "…" }
```

Nothing is written into the hooks file and nothing is passed on the hook
command line, so the token never appears there or in `ps`.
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
installer with it. `--check` proves the key is live, not that it can read.

## What is sent

```
POST /recall { "query": "<project> decisions and context", "topK": "5", "workspace": "personal", "project": "<project>", "synthesize": "0" }
GET /brief?lean=1&preview=1&workspace=personal&project=<project>
```

with a project-less second recall attempt if the first returns nothing. With
no project (a session opened outside a recognisable checkout), one generic
query limited to the last 14 days is sent instead. This is exactly the shared
`performRecall` plan every hook adapter in this repo uses - see
`integrations/agent-hooks-core/core.js`.

The search is sent in the body, so that its words are in no log of addresses. A Brain Locker from before 0.6.0 cannot read that and refuses it: only then the hook asks again with `GET /recall?query=...`. A key for scripts that has ended never causes that. One that still works but may not read notes does, once at each start, so give the key **Read notes**.

## Workspace Trust

VS Code shows a Workspace Trust prompt the first time it runs anything in an
untrusted workspace, hooks included. You will see this prompt on first use;
approving it lets the SessionStart hook run in that workspace.

## Opt out

```bash
BRAINLOCKER_HOOK_RECALL=0    # no recall on session start
```

## Why no capture

The Local harness's closest analogue to Claude Code's `SessionEnd` is `Stop`.
Two things make it unsuitable for a capture hook without further design work,
so this hook only recalls: `Stop` means "this agent execution
is about to stop," not necessarily that the whole chat session is ending, and
its `transcript_path` payload is explicitly documented as an unstable shape
that can change without notice.

## Failure lines you will see

| Line | Meaning |
|---|---|
| `[Brain Locker] recall failed: HTTP 401 … key refused…` | the key is wrong, switched off, past its end date, or without `read`; make a new one and run the installer with it |
| `[Brain Locker] recall failed: HTTP 404 …` | the URL points at something that is not the Worker root |
| `[Brain Locker] recall failed: no reply within 15.0s` | the Worker did not answer within the shared recall budget |

Nothing here blocks the chat session. A failed hook costs you the recall, not
the conversation.

## Not tested in a live session yet

The hook file follows VS Code's documentation. Not confirmed in a running VS Code:

- **The input fields.** The hook reads `session_id` or `sessionId`, `cwd`, and `source` or `reason`. The real
  names may differ.
- **Skipping `resume` and `fork`.** VS Code may use other words, and would then recall a second time.
- **The output.** `hookSpecificOutput.additionalContext` is assumed to reach the model.
- **The time limit.** The hook waits up to 15 seconds for recall. VS Code may stop it earlier.

## Try it yourself

1. Run `bash install.sh https://your-worker.workers.dev your-key`, then `bash install.sh --check`. It should
   print `SessionStart hook found`.
2. Quit VS Code and open it again on a git checkout that has notes for its project.
3. Open a new chat session and choose **Local** in the **Session Target** picker: these notes are about that
   one, and new sessions may start with **Copilot**. If VS Code asks whether you trust the workspace, the hook runs only
   after you say yes.
4. Ask something only a recalled note can answer, such as "what did we decide about X?".
5. Run `bash install.sh --uninstall` and open VS Code again. Nothing should be recalled any more.
