# Git backup

This is the technical page. The steps in plain words are in
[A daily copy in git](../../docs/help/git-backup.md), which the app also shows.

A private git repository keeps a daily, readable copy of the memories in your shared
lockers. In the files and the API a shared locker is called a team. You can read it
in any editor, see what changed and when with `git log`, and restore from it.

How it works: your git host runs one small script on a schedule. The script asks Brain Locker for
`GET /export` with a token that can do nothing else, writes files, and the job commits them. Brain
Locker never holds any git credentials.

What you get in the repository:

| Path | What it is |
|---|---|
| `export.json` | The full export. This is the file you restore from. |
| `teams/<team>/README.md` | Which team the folder is. |
| `teams/<team>/<16 characters>.md` | One memory. The real memory ID is in the file's header. |
| `teams/<team>/skills/<name>/SKILL.md` | One shared skill: the published text. Earlier versions, and who wrote and approved them, are only in `export.json`. Drafts, and texts that wait or were refused, are not in the backup. |

Only the folders the script owns (`teams/` and `export.json`) are ever touched. Your own files,
`.github`, `.gitlab-ci.yml`, `.git` and everything else stay as they are.

## Who can read the repository

Everyone who can read the repository can read every memory in it, in plain text. Make it
**private**, and limit it to the people who may already read those lockers. A token
covers only the lockers you name, and never anyone's My Locker, but the repository itself is
only as private as its access list. Remember that forks, clones and mirrors carry the same text.

## Deleted memories stay in git history

When someone forgets a memory, the next backup removes its file, but earlier commits still hold
it. That is what makes the history useful, and it is also why a deletion in Brain Locker is not a
deletion in the repository.

The text lives in two places in every commit: the memory's own file under `teams/`, and
`export.json`, which holds every memory. Purge both, or it is still there.

1. **Delete the memory in Brain Locker first.** Otherwise the next backup puts it straight back.
2. Find its file with `git log --all -- teams/<team>/<file>.md`.
3. Rewrite history with [git filter-repo](https://github.com/newren/git-filter-repo), removing the
   memory's file and `export.json` from every commit:
   `git filter-repo --path teams/<team>/<file>.md --path export.json --invert-paths`.
   (To purge a whole team, use its folder instead of the one file. If you want to keep the history
   of `export.json`, use `--replace-text` with a file that lists the exact passages instead.)
4. Force-push every branch and tag. Ask your host to run garbage collection (GitHub Support for
   cached views, `git gc` on a self-hosted server).
5. Ask everyone with a clone, fork or mirror to delete and re-clone it.
6. **Run the backup again.** It writes a fresh `export.json` and the remaining memories. The first
   run after a purge must use `ALLOW_SHRINK=1`, because `export.json` is missing.

Plan for this before the first backup if you hold anything that must be erasable on request.

## Set it up

You need to be an admin, and in the lockers you want backed up.

1. **Make the export token** in **Settings > Backup > A daily copy in git**, and pick the lockers. It is shown once and
   cannot be looked up again. Put it straight into the host's secret store (step 3), and do not paste it into
   chat or a file. A token can name at most 40 lockers.

2. **Create a private repository** for the backup and copy `backup.mjs` from this folder into
   its root.

3. **Store the two settings** and add the template for your host (all three are in `templates/`):

   | Host | Template | Secret | Plain setting |
   |---|---|---|---|
   | GitHub | `github.yml` as `.github/workflows/brainlocker-backup.yml` | Actions secret `SB_EXPORT_TOKEN` | Actions variable `SB_URL` |
   | GitLab | `gitlab.yml` into `.gitlab-ci.yml` | CI/CD variable `SB_EXPORT_TOKEN`, masked and protected | CI/CD variable `SB_URL` |
   | Forgejo or Gitea | `forgejo.yml` as `.forgejo/workflows/brainlocker-backup.yml`, on Gitea `.gitea/workflows/brainlocker-backup.yml` | Actions secret `SB_EXPORT_TOKEN` | Actions variable `SB_URL` |

   GitLab also needs two settings in the UI, described at the top of `gitlab.yml`: turn on
   "Allow Git push requests to the repository" under Job token permissions, and add a daily
   pipeline schedule. The person who owns the schedule must be allowed to push to the default
   branch (protected branch rules apply to them). Forgejo and Gitea need a recent runner that has Node 24 or newer (the checkout step asks for it) and git; change
   `runs-on` to a label your runner has.

   On GitLab, running a pipeline by hand with `ALLOW_SHRINK` needs the Developer role or higher and
   the project setting "Minimum role to use pipeline variables" to allow it (Maintainer by default
   on self-managed GitLab, "no one" on new GitLab.com projects). If you already have a
   `.gitlab-ci.yml`, merge the `variables:` block into your existing one instead of adding a second.
   Never save `ALLOW_SHRINK` on the schedule or as a project variable; set it only in the manual run
   form, or the safety stop is off for every run.

4. **Run it once by hand** (GitHub and Forgejo: "Run workflow"; GitLab: "Run pipeline"). Check that
   `export.json` and a `teams/` folder appear. After that it runs daily.

`SB_URL` is the address of your Brain Locker and must be `https`. The script refuses plain `http` (except
for `localhost`, for testing) and refuses to follow a redirect to a different host, so the token
is never sent anywhere else.

The templates give the job only what it needs: write access to this one repository through the
host's own job token, and no third-party actions (only the host's own checkout).

## What the job does and does not do

- It fetches and renders everything first, and only then writes. A failed run (wrong token,
  server error, a reply that is not an export) exits with an error and leaves the last backup
  exactly as it was. The job shows red.
- If the last export had skills or projects and the server does not report them at all, as an older version
  does, it stops. A `backup.mjs` you downloaded before Brain Locker 0.3.0 does not notice this: replace it with
  the one from this folder.
- If the export is much smaller than the last one (more than 20 percent fewer memories), it
  stops instead of committing what would look like mass deletion. If the drop is real, for example
  you narrowed the token to fewer teams, run it once with `ALLOW_SHRINK=1` (the templates offer it
  as an option when you start a run by hand), or change the limit with `SHRINK_LIMIT_PERCENT`.
  The same stop applies when a whole team has disappeared from the export, when one team lost
  more than the limit (losing one or two memories never counts), when the same happens to skills, when links, projects
  or skills fall to zero and the last export had more than two of them,
  and when `export.json` is missing or damaged while `teams/` still holds backup files. That also
  covers a very first run that was cut off after some memory files were written but before
  `export.json`: run it once with `ALLOW_SHRINK=1`. Moving many memories from one team to another
  counts as a loss for the team they left, so it can stop the backup the same way; run once with
  `ALLOW_SHRINK=1` after a big move.
- A change in how often memories were recalled, in the export time, or in the number of skill versions left out, is not a change: no new
  commit. A new, edited or removed memory is.
- If a run is cut off half way, the next one repairs the files. It compares every file with what
  it should be, not just the summary.
- Manual runs and the schedule both work on the default branch.
- If someone else pushed in the meantime, the job rebases onto their work and pushes again. It
  never force-pushes.

Settings the script reads: `SB_URL`, `SB_EXPORT_TOKEN`, `OUT_DIR` (default the current folder),
`SHRINK_LIMIT_PERCENT` (default 20), `ALLOW_SHRINK=1` (one run only).

## Seeing and ending tokens

**Settings > Backup > A daily copy in git** lists the tokens and can revoke them. The same through the API:

- **List:** `GET /export-tokens`. An admin sees tokens whose teams they are all on, plus their own.
  It never shows the token value.
- **Revoke:** `POST /export-tokens/revoke` with `{"id": "<token id>"}`. The deployment owner can
  revoke any token. Anything an admin cannot see answers "not found".
- **Make a new one before the old one ends** if you are rotating: update the secret, run the job
  once, then revoke the old token.

A token also stops by itself, and the job fails visibly with a 401, when:

- it is revoked,
- the admin who made it is suspended, removed or no longer an admin,
- that admin leaves any one of its teams (the whole token stops, not just that team),
- another admin resets that admin's sign-in. That revokes all of their export tokens and keys for scripts at
  the same time, so a stolen sign-in cannot leave a working backup token behind.

In each case, make a new token and update the job's secret.

Two things to know:

- A suspended admin's token stops while they are suspended, and **works again when they are
  restored**. Revoke it if it should stay dead.
- While token sign-in is on, changing the `AUTH_TOKEN` secret to a new value also stops the export tokens and keys for
  scripts of the owner it belonged to. While token sign-in is off, changing it stops nothing: revoke the token
  or key itself.

## Restore

You restore from `export.json`. You do not need the Markdown files for this, they are for reading.

1. Pick the Brain Locker to restore into. It can be a new, empty one. Sign in as someone who is in the
   lockers you are restoring into, because memories can only go into lockers that person is in.
   Create the lockers first if they do not exist, in the dashboard.
2. Work out which old team goes to which new team. Team IDs are different in a new Brain Locker. The
   old IDs and names are in the `teams` list in `export.json`. Build a map such as
   `{"<old team id>": "<new team id>"}`. Rows of a team that is not mapped, or that you are not on,
   go to My Locker instead, and the answer counts them in `redirected_to_personal`.
   A locker that is off, or that you may not add to, stops the restore: map it to `"personal"`, or
   turn it on first.
3. Send the file in pages. This script does it for you (Node 20 or newer):

   ```js
   import { readFileSync } from "node:fs";
   const file = JSON.parse(readFileSync("export.json", "utf8"));
   file.team_map = { /* "old ID": "new ID" */ };
   let q = "limit=200&offset=0&edge_offset=0&project_offset=0";
   const missing = [];
   let links = 0;
   for (;;) {
     const r = await fetch(`${process.env.SB_URL}/import?restore_teams=1&${q}`, {
       method: "POST",
       headers: { Authorization: `Bearer ${process.env.SB_TOKEN}`, "Content-Type": "application/json" },
       body: JSON.stringify(file),
     });
     const s = await r.json();
     if (!r.ok) throw new Error(JSON.stringify(s));
     console.log(s.imported, "imported,", s.skipped, "skipped,", s.failed + s.edges_failed + s.projects_failed, "failed,", s.redirected_to_personal, "to My Locker");
     links += s.edges_skipped;
     missing.push(...s.results.filter((x) => x.status === "failed" || ["sensitive", "credential", "in_trash"].includes(x.reason)));
     if (s.remaining_entries + s.remaining_edges + s.remaining_projects === 0) break;
     q = `limit=200&offset=${s.next_offset}&edge_offset=${s.next_edge_offset}&project_offset=${s.next_project_offset}`;
   }
   if (links) console.log(`${links} links not added: they are there already, or they do not fit there: the two notes are not in one locker, or not of the kind that link needs.`);
   if (missing.length) {
     console.error(`NOT RESTORED: ${missing.length}`);
     for (const x of missing) {
       const what = x.source_id ? `link ${x.source_id} to ${x.target_id}` : x.project_id !== undefined ? `project ${x.project_id || "(its ID is not shown)"}` : `note ${x.id || "(its ID is not shown)"}`;
       console.error(`- ${what}: ${x.reason}`);
     }
     process.exitCode = 1;
   }
   ```

   `SB_TOKEN` here is a key for scripts with "Add and change notes" for everything you can see
   (**Settings > Backup > Keys for scripts**). An export token cannot import, and a key cannot add to a locker in approval mode: map that one to `"personal"`. Memories that were marked
   "standing" (always-on context) come back as ordinary memories; the standing marker is dropped on
   restore, so mark them again. The import skips
   memories that already exist, so it is safe to run again. The person importing becomes the author
   of the restored memories. Memories are searchable after the background indexing has
   caught up (`POST /vectorize-pending` speeds that up).
   What was not restored is listed at the end, and the script then exits with code 1: what failed, what the
   checks of the new Brain Locker leave out (`sensitive` is a card or ID number, `credential` a password or key),
   and what is in the trash there (`in_trash`). Bring that back from the trash, which the script never does.
   Correct the rest in `export.json` and run the script again.
   Links that were not added (`edges_skipped`) are only counted, in a line of their own, and do not change the exit code. On a first run
   they are links between notes that did not end up in one locker, or, in a shared locker, links such as `follows` or `decided`
   with a note that is not of the kind they need; on another run the links that are there already count too.
   Anything above zero in `redirected_to_personal` needs a look too: a redirected memory landed in My Locker because its team was not mapped or
   you are not on it. Run the script again after fixing the map; memories already restored are skipped.
   This script does not bring skills back. For those, sign in to
   the dashboard and restore the same `export.json` in **Settings > Backup > Bring memories back**: what is already there is skipped.
   In a new Brain Locker the skills of a shared locker come back in My Locker as drafts. Publish each one there, then copy it to its locker.
4. Check the counts against the `entries` list in `export.json`, and open a few memories.
