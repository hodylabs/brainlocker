# A daily copy in git

This is an optional extra. A git repository is a folder on a site like GitHub that remembers every earlier version of its files. Once set up, that site fetches your shared notes every day and keeps them there, outside Cloudflare.

- You need to be an admin, and to have a free account at GitHub (or GitLab, Forgejo or Gitea).
- It copies **shared lockers only**, the ones you pick. My Locker is never in it: [download that yourself](backup-and-restore.md#download-everything-now).
- Whoever can open the repository can read every note in it, also notes deleted later. Keep it **private**.

## Set it up on GitHub

1. In Brain Locker, open **Settings > Backup > A daily copy in git**, press **Make a backup token**, and pick the lockers you want. Keep that page open: the token is shown once. It can read those notes and do nothing else.
2. On GitHub, create a new repository. Choose **Private**, and tick the box that adds a README file.
3. Download [backup.mjs](../../integrations/git-backup/backup.mjs). In the repository, press **Add file**, then **Upload files**, choose it, and press **Commit changes**.
4. Download [github.yml](../../integrations/git-backup/templates/github.yml) and open it in a text editor. In the repository, press **Add file**, then **Create new file**. As the name, type `.github/workflows/brainlocker-backup.yml`, paste the text, and press **Commit changes**.
5. In the repository, open **Settings > Secrets and variables > Actions**. On the **Secrets** tab, add `SB_EXPORT_TOKEN` with the token. On the **Variables** tab, add `SB_URL` with the address of your Brain Locker, starting with `https://`.
6. Open the **Actions** tab, choose **Brain Locker backup**, and press **Run workflow**.

After a minute you should see a file `export.json` and a folder `teams`. Published [skills](skills.md) are there too, each as a `SKILL.md` file in the folder of its locker. Drafts, and skills that wait or were refused, are not. From then on it runs every day by itself. GitHub shows a red cross when a run failed.

**Set up before version 0.4.0?** Download [backup.mjs](../../integrations/git-backup/backup.mjs) again and replace the file in your repository. The older one does not stop when many skills are missing at once. One from before 0.3.0 makes no `SKILL.md` files either.

## Another site

Use `backup.mjs` and the same two values, with the file for your site. Each file starts with its own steps.

- **GitLab:** [gitlab.yml](../../integrations/git-backup/templates/gitlab.yml), saved as `.gitlab-ci.yml`
- **Forgejo or Gitea:** [forgejo.yml](../../integrations/git-backup/templates/forgejo.yml), saved as `.forgejo/workflows/brainlocker-backup.yml`, or on Gitea as `.gitea/workflows/brainlocker-backup.yml`

## When it stops

- **It says the export is much smaller.** It stops when more than 20 in 100 notes are gone, in case something went wrong. If you removed them on purpose, or moved many notes, press **Run workflow** again with "Accept a much smaller export" set to yes.
- **It says 401.** The token no longer works. That happens when it was revoked, or when the admin who made it left one of its lockers, was suspended, or is no longer an admin. Make a new token and replace the secret.
- **It says 409.** One of its lockers is off. It goes on when the locker is on again. To copy the others meanwhile, make a new token without that one.
- **It says the server does not report skills or projects.** Your Brain Locker probably went back to an older version. Update it, and the next run goes on. The copy you have keeps them until then.

A failed run changes nothing: the last good copy stays.

## Restore into lockers

In the same Brain Locker, the **Restore from backup** button puts notes back in the lockers they came from: see [Bring notes back from a file](backup-and-restore.md#bring-notes-back-from-a-file). To put them in the lockers of another Brain Locker, run this on a computer with Node.js 20 or newer. Those lockers must be on, and you must be allowed to add to them.

1. Make a [script key](script-keys.md) with **Add and change notes**, for everything you can see. A key cannot add to a locker where new notes wait for approval, even if you can: send those to `"personal"` in step 3.
2. Save the text below as `restore.mjs`, next to your `export.json`.
3. The lockers in another Brain Locker have other IDs. In these files a shared locker is called a team. Fill in `team_map`, from old to new. The old ones are in the `teams` list in `export.json`.
4. Run `SB_URL=https://YOUR-ADDRESS SB_TOKEN=YOUR-KEY node restore.mjs`

```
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

A note goes to My Locker instead when its locker is not known, or you are not in it. Correct the map before you run it: a note that is already back is skipped the next time.

**If something is left out**, the script lists it at the end and stops with an error. The rest did come back. The word at the end of each line says why:

- `sensitive`: it looks like it holds a card or ID number, and the other Brain Locker [blocks those in shared lockers](security.md#sensitive-data-check).
- `credential`: it looks like it holds a password or key.
- `in_trash`: it is in the trash of the other Brain Locker. Bring it back from the trash there. The script never does that.

Any other word means that it could not be saved. For anything but `in_trash`, correct the note in `export.json` and run the script again. A `sensitive` one can also go to `"personal"`, where that check does not look.

**Links that were not added** are only counted, in a line of their own, and do not make the script stop with an error. The first time you run it, they are links between notes that did not end up in one locker, for example because one of the two was left out or went to My Locker. In a shared locker, a link such as `follows` or `decided` is also left out if one of its notes is not of the kind it needs. When you run it again, the links that are there already count too.

**This script does not bring [skills](skills.md) back.** For those, sign in and use **Restore from backup** with the same `export.json`: notes that are already back are skipped. In another Brain Locker, the skills of a shared locker come back in My Locker as drafts. Publish each one there, then copy it to its locker.

## Remove a note from the copies too

Deleting a note removes it from the next copy, but the earlier copies still hold it. To erase it there as well:

1. Delete the note in Brain Locker first, or the next run brings it back.
2. The simplest way: delete the whole repository and set up a new one.
3. To keep the rest of the history, use [git filter-repo](https://github.com/newren/git-filter-repo) to remove both the note's own file under `teams` and `export.json`, and push the result with force. Then run the backup once with "Accept a much smaller export" set to yes.
4. Ask everyone who has a copy of the repository to delete it.
