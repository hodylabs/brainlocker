#!/usr/bin/env node
// Brain Locker git backup. Node 20+, no packages.
// Calls GET /export with an export-only token and writes a readable, restorable copy:
//   export.json                       the full export, the file you restore from
//   teams/<team>/README.md            which team the folder is
//   teams/<team>/<16 hex>.md          one memory per file
//   teams/<team>/skills/<name>/SKILL.md   each published skill, ready for an AI app
// It only writes files. The CI template commits and pushes.
//
// Env: SB_URL, SB_EXPORT_TOKEN, OUT_DIR (default "."), SHRINK_LIMIT_PERCENT (default 20),
//      ALLOW_SHRINK=1 (one run only).
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const FETCH_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 3;
const MARKER = (kind) => `---\nbrainlocker: "${kind}"\n`;
const MEMORY_FILE = /^[0-9a-f]{16}\.md$/;
const SKILL_MARKER = '---\nmetadata:\n  brainlocker: "skill"\n';
const RESERVED_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

const sha = (s) => createHash("sha256").update(s).digest("hex");

// A JSON string is a valid YAML double-quoted scalar. U+2028, U+2029 and U+0085 are line breaks
// to some YAML readers and JSON.stringify leaves them raw, so escape them too.
const q = (v) =>
  JSON.stringify(String(v ?? "")).replace(/[\u2028\u2029\u0085\u007f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/**
 * A folder name for a team ID: the ID itself when it is plainly safe, otherwise a hash of it.
 * Lowercase only, so two IDs that differ by case never share a folder on a case-insensitive disk.
 */
export function teamFolder(id) {
  const s = String(id ?? "");
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s) && !s.startsWith("x-") && !RESERVED_DEVICE.test(s) ? s : `x-${sha(s).slice(0, 16)}`;
}

/** The skill's own name, as AI apps expect, or a hash of it when the name is not one a server of ours gives out. */
function skillFolder(name) {
  const s = String(name ?? "");
  const plain = s.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) && !RESERVED_DEVICE.test(s) && !/^x-[0-9a-f]{16}$/.test(s);
  return plain ? s : `x-${sha(s).slice(0, 16)}`;
}

/** Key order and array order fixed, so the same data always renders the same bytes. */
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  }
  return v;
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const by = (...keys) => (a, b) => {
  for (const k of keys) { const c = cmp(a?.[k] ?? "", b?.[k] ?? ""); if (c) return c; }
  return 0;
};

function normalize(payload) {
  const p = { ...payload };
  p.entries = [...(payload.entries ?? [])].sort(by("created_at", "id"));
  p.edges = [...(payload.edges ?? [])].sort(by("source_id", "target_id", "type", "workspace_id"));
  p.projects = [...(payload.projects ?? [])].sort(by("workspace_id", "id"));
  p.teams = [...(payload.teams ?? [])].sort(by("id"));
  // An export from before skills has none, and stays without the key.
  if (Array.isArray(payload.skills)) p.skills = [...payload.skills].sort(by("workspace_id", "name", "id"));
  return canonical(p);
}

const escapeInline = (s) => String(s ?? "").replace(/\s+/g, " ").replace(/[\\`*_{}\[\]<>()#+!|~&-]/g, "\\$&");

function memoryMarkdown(e, teamName) {
  const lines = [
    "---",
    'brainlocker: "memory"',
    `id: ${q(e.id)}`,
    `team_id: ${q(e.workspace_id)}`,
    `team: ${q(teamName)}`,
  ];
  for (const k of ["created_at", "updated_at"]) {
    if (Number.isFinite(e[k])) lines.push(`${k}: ${e[k]}`);
  }
  if (Number.isFinite(e.created_at) && !Number.isNaN(new Date(e.created_at).getTime())) {
    lines.push(`created: ${q(new Date(e.created_at).toISOString())}`);
  }
  lines.push(`source: ${q(e.source)}`);
  lines.push(`tags: [${(Array.isArray(e.tags) ? e.tags : []).map(q).join(", ")}]`);
  for (const k of ["valid_from", "valid_until"]) {
    if (Number.isFinite(e[k])) lines.push(`${k}: ${e[k]}`);
  }
  lines.push("---", "");
  const body = String(e.content ?? "");
  return lines.join("\n") + body + (body.endsWith("\n") ? "" : "\n");
}

/** Like quoted() in src/skills/skill-md.ts: what does not show is written as an escape, so the file shows it. */
const qSkill = (v) =>
  JSON.stringify(String(v ?? "")).replace(/[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/gu, (c) => {
    const hex = c.codePointAt(0).toString(16);
    return c.length > 1 ? `\\U${hex.padStart(8, "0")}` : `\\u${hex.padStart(4, "0")}`;
  });

/**
 * The version in use, as toSkillMd in src/skills/skill-md.ts writes it, with our marker in the header. This file is copied
 * into other repositories on its own, so it cannot import that one: test/unit/git-backup.test.ts holds the two together.
 */
const skillMarkdown = (skill, v) =>
  `${SKILL_MARKER}name: ${qSkill(skill.name)}\ndescription: ${qSkill(v.description)}\n---\n\n${String(v.text ?? "")}\n`;

/** payload -> Map of relative path (posix) to file content, sorted by path. */
export function renderBackup(payload) {
  const p = normalize(payload);
  const names = new Map(p.teams.map((t) => [t.id, t.name]));
  const out = new Map();
  out.set("export.json", JSON.stringify(p, null, 2) + "\n");
  const teamIds = new Set([...names.keys(), ...p.entries.map((e) => e.workspace_id ?? ""), ...(p.skills ?? []).map((s) => s.workspace_id ?? "")]);
  for (const id of teamIds) {
    const name = names.get(id) ?? "";
    out.set(
      `teams/${teamFolder(id)}/README.md`,
      `${MARKER("team")}team_id: ${q(id)}\nname: ${q(name)}\n---\n\n# ${escapeInline(name) || "Team"}\n\n` +
        `Memories of this team, one file each. The file name is a hash; the real memory ID is in the file's header.\n`,
    );
  }
  for (const e of p.entries) {
    const id = e.workspace_id ?? "";
    out.set(`teams/${teamFolder(id)}/${sha(String(e.id)).slice(0, 16)}.md`, memoryMarkdown(e, names.get(id) ?? ""));
  }
  for (const s of p.skills ?? []) {
    const current = s.archived_at ? undefined : s.versions.find((v) => v?.state === "published");
    if (current) out.set(`teams/${teamFolder(s.workspace_id ?? "")}/skills/${skillFolder(s.name)}/SKILL.md`, skillMarkdown(s, current));
  }
  return new Map([...out].sort((a, b) => cmp(a[0], b[0])));
}

/** Ignores what changes without the memories changing: the export time and recall counts. */
export function hasMeaningfulChange(before, after) {
  if (!before) return true;
  const strip = (p) => {
    const { exported_at, skill_versions_left_out, ...rest } = p ?? {};
    return JSON.stringify(normalize({ ...rest, entries: (rest.entries ?? []).map(({ recall_count, ...e }) => e) }));
  };
  return strip(before) !== strip(after);
}

/** A drop of this many memories or skills or fewer is never an alarm, so one deletion in a tiny team passes. */
const SMALL_DROP = 2;

export function shrinkError(before, after, limitPercent, what = "memories") {
  if (!(before > 0) || after >= before || before - after <= SMALL_DROP) return null;
  const drop = ((before - after) / before) * 100;
  if (drop <= limitPercent) return null;
  return `The export shrank from ${before} to ${after} ${what} (${Math.round(drop)}% fewer, limit ${limitPercent}%). ` +
    "The backup was left untouched. If this is expected, run once with ALLOW_SHRINK=1.";
}

class Fail extends Error {}

function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Fail("SB_URL is not a valid URL"); }
  if (u.username || u.password) throw new Fail("SB_URL must not contain a username or password");
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) {
    throw new Fail("SB_URL must be https (http is allowed only for localhost)");
  }
  return u;
}

async function fetchExport(base, token, fetchImpl) {
  let url = new URL(base);
  url.pathname = url.pathname.replace(/\/+$/, "") + "/export";
  url.search = "";
  url.hash = "";
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      // Never print e.message: it can echo the request headers or the URL.
      throw new Fail(`Could not fetch the export: ${e?.name === "TimeoutError" ? "timed out" : e?.cause?.code ?? e?.code ?? "network error"}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      const next = loc ? new URL(loc, url) : null;
      // The token only ever goes to the origin it was configured for.
      if (!next || next.origin !== url.origin) throw new Fail("The server redirected to another host. Refusing to send the token there.");
      url = next;
      continue;
    }
    if (!res.ok) {
      throw new Fail(`The export failed with HTTP ${res.status}` + (res.status === 401 ? " (token revoked, expired, or its creator no longer qualifies)" : ""));
    }
    let data;
    try { data = await res.json(); } catch { throw new Fail("The export was not valid JSON"); }
    return data;
  }
  throw new Fail("Too many redirects");
}

function validate(data) {
  const ok = data && typeof data === "object" && Array.isArray(data.entries) && Array.isArray(data.edges) && Array.isArray(data.teams) &&
    data.entries.every((e) => e && typeof e === "object" && typeof e.id === "string" && typeof e.content === "string") &&
    (data.skills === undefined || (Array.isArray(data.skills) && data.skills.every((s) => s && typeof s === "object" && typeof s.name === "string" && Array.isArray(s.versions))));
  if (!ok) throw new Fail("The export does not look like a Brain Locker export");
}

async function readIfFile(path) {
  try {
    const st = await lstat(path);
    return st.isFile() ? await readFile(path, "utf8") : null;
  } catch { return null; }
}

/** A target that exists must be a regular file: never write through a symlink or into a folder. */
async function assertWritable(path) {
  let st;
  try { st = await lstat(path); } catch { return; }
  if (!st.isFile()) throw new Fail(`${path} exists and is not a regular file; refusing to write it`);
}

async function realDir(path, create) {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Fail(`${path} is not a plain folder; refusing to write through it`);
  } catch (e) {
    if (e instanceof Fail) throw e;
    if (!create) return false;
    await mkdir(path);
  }
  return true;
}

async function write(outDir, rendered) {
  const teamsDir = join(outDir, "teams");
  await mkdir(outDir, { recursive: true });
  await realDir(teamsDir, true);
  const keep = new Set(rendered.keys());
  // Memory and README files first, export.json last: a crash leaves export.json behind the
  // folders, and the next run compares every file with the disk, so it repairs the rest.
  const dirs = new Set([...keep].filter((k) => k !== "export.json").map((k) => k.split("/")[1]));
  for (const d of dirs) await realDir(join(teamsDir, d), true);
  for (const k of keep) {
    const [, team, skills, name, file] = k.split("/");
    if (!file) continue;
    await realDir(join(teamsDir, team, skills), true);
    await realDir(join(teamsDir, team, skills, name), true);
  }
  for (const [path, content] of rendered) {
    if (path === "export.json") continue;
    const full = join(outDir, ...path.split("/"));
    await assertWritable(full);
    if ((await readIfFile(full)) !== content) await writeFile(full, content);
  }
  // Remove only files this script wrote: our name pattern AND our marker, one level under teams/.
  for (const d of await readdir(teamsDir)) {
    const dir = join(teamsDir, d);
    let st;
    try { st = await lstat(dir); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    for (const f of await readdir(dir)) {
      if (!(MEMORY_FILE.test(f) || f === "README.md") || keep.has(`teams/${d}/${f}`)) continue;
      const full = join(dir, f);
      const body = await readIfFile(full);
      if (body && (body.startsWith(MARKER("memory")) || body.startsWith(MARKER("team")))) await unlink(full);
    }
    for (const { path, dir: skillDir } of await ownedSkills(dir)) {
      if (keep.has(`teams/${d}/skills/${path}`)) continue;
      await unlink(join(skillDir, "SKILL.md"));
      await rmdir(skillDir).catch(() => {}); // stays when somebody put more files in it
    }
    await rmdir(join(dir, "skills")).catch(() => {});
    await rmdir(dir).catch(() => {}); // only succeeds when empty
  }
  return { exportPath: join(outDir, "export.json"), exportJson: rendered.get("export.json") };
}

/** The SKILL.md files this script wrote in one team's folder: our marker, in plain folders only. */
async function ownedSkills(teamDir) {
  const root = join(teamDir, "skills");
  const plain = async (path) => { try { const st = await lstat(path); return st.isDirectory(); } catch { return false; } };
  const found = [];
  if (!(await plain(root))) return found;
  for (const name of await readdir(root)) {
    const dir = join(root, name);
    if ((await plain(dir)) && (await readIfFile(join(dir, "SKILL.md")))?.startsWith(SKILL_MARKER)) found.push({ path: `${name}/SKILL.md`, dir });
  }
  return found;
}

/** Temporary file in the same folder, then rename: export.json is never half written. */
async function writeExport(path, content) {
  await assertWritable(path);
  const tmp = `${path}.tmp-${process.pid}`;
  // "wx" fails if the name exists, even as a symlink, so nothing is followed. An existing file
  // is not ours to delete.
  await writeFile(tmp, content, { flag: "wx" });
  try {
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

async function hasOwnedFiles(outDir) {
  const teamsDir = join(outDir, "teams");
  let dirs;
  try { dirs = await readdir(teamsDir); } catch { return false; }
  for (const d of dirs) {
    let files;
    try { files = await readdir(join(teamsDir, d)); } catch { continue; }
    for (const f of files) {
      if (!(MEMORY_FILE.test(f) || f === "README.md")) continue;
      const body = await readIfFile(join(teamsDir, d, f));
      if (body && (body.startsWith(MARKER("memory")) || body.startsWith(MARKER("team")))) return true;
    }
    if ((await ownedSkills(join(teamsDir, d))).length) return true;
  }
  return false;
}

/** The last export.json: { previous } when usable, { previous: null } when there is none; fails when it cannot be trusted. */
async function readPrevious(outDir, allowShrink) {
  const path = join(outDir, "export.json");
  let st = null;
  try { st = await lstat(path); } catch { /* none */ }
  if (st && !st.isFile()) throw new Fail("export.json exists and is not a regular file; refusing to continue");
  const unsafe = (what) => new Fail(`export.json is ${what}, so the shrink guard cannot work. Restore it from git, or run once with ALLOW_SHRINK=1.`);
  if (!st) {
    if (!allowShrink && (await hasOwnedFiles(outDir))) throw unsafe("missing while teams/ holds backup files");
    return null;
  }
  try {
    const p = JSON.parse(await readFile(path, "utf8"));
    if (!Array.isArray(p?.entries)) throw new Error("shape");
    return p;
  } catch {
    if (!allowShrink) throw unsafe("damaged");
    return null;
  }
}

const countBy = (rows, key) => {
  const m = new Map();
  for (const r of rows ?? []) m.set(r?.[key] ?? "", (m.get(r?.[key] ?? "") ?? 0) + 1);
  return m;
};

/** The same for each team by itself: a loss in a small one does not show in the total. */
function teamShrinkError(before, after, limit, what) {
  const now = countBy(after, "workspace_id");
  for (const [team, n] of countBy(before, "workspace_id")) {
    const err = shrinkError(n, now.get(team) ?? 0, limit, what);
    if (err) return `Team ${JSON.stringify(team)}: ${err}`;
  }
  return null;
}

/** Why this export looks like a loss against the last one, or null. */
function lossError(previous, data, limit) {
  // Kinds that came after the first version, so a server put back to an older one leaves the key out. That says nothing
  // about how many there are, and the backup may be the only place left that has them.
  for (const k of ["projects", "skills"]) {
    if (previous[k]?.length && !Array.isArray(data[k])) {
      return `The server does not report ${k}, and the last export had ${previous[k].length}. It probably runs an older version of Brain Locker. The backup was left untouched. Update Brain Locker, or run once with ALLOW_SHRINK=1 to go on without them.`;
    }
  }
  const total = shrinkError(previous.entries.length, data.entries.length, limit);
  if (total) return total;
  const nowTeams = new Set((data.teams ?? []).map((t) => t.id));
  for (const t of previous.teams ?? []) {
    if (!nowTeams.has(t.id)) return `Team ${JSON.stringify(t.id)} was in the last export and is gone. The backup was left untouched. If this is expected, run once with ALLOW_SHRINK=1.`;
  }
  const inTeams = teamShrinkError(previous.entries, data.entries, limit);
  if (inTeams) return inTeams;
  for (const k of ["edges", "projects", "skills"]) {
    if ((previous[k]?.length ?? 0) > SMALL_DROP && (data[k]?.length ?? 0) === 0) {
      return `The export has no ${k} now and the last one had ${previous[k].length}. The backup was left untouched. If this is expected, run once with ALLOW_SHRINK=1.`;
    }
  }
  return shrinkError(previous.skills?.length ?? 0, data.skills?.length ?? 0, limit, "skills") ?? teamShrinkError(previous.skills, data.skills, limit, "skills");
}

/**
 * Returns { code, message }. Writes nothing unless the whole export fetched, validated and rendered.
 * @param {Record<string, string | undefined>} env
 * @param {(url: URL, init: any) => Promise<Response>} [fetchImpl]
 */
export async function run(env, fetchImpl = /** @type {any} */ (fetch)) {
  try {
    const base = checkUrl(env.SB_URL ?? "");
    const token = env.SB_EXPORT_TOKEN ?? "";
    if (!token) throw new Fail("SB_EXPORT_TOKEN is not set");
    // Printable ASCII only: a line break in a header value makes fetch print the value in its error.
    if (!/^[\x21-\x7e]+$/.test(token)) throw new Fail("SB_EXPORT_TOKEN has a space, line break or other character a token never contains. Check the secret.");
    const limit = env.SHRINK_LIMIT_PERCENT === undefined || env.SHRINK_LIMIT_PERCENT === "" ? 20 : Number(env.SHRINK_LIMIT_PERCENT);
    if (!(limit >= 0 && limit <= 100)) throw new Fail("SHRINK_LIMIT_PERCENT must be a number from 0 to 100");
    const outDir = resolve(env.OUT_DIR || ".");

    const data = await fetchExport(base, token, fetchImpl);
    validate(data);
    const rendered = renderBackup(data);

    const allowShrink = env.ALLOW_SHRINK === "1";
    const previous = await readPrevious(outDir, allowShrink);
    if (previous && !allowShrink) {
      const err = lossError(previous, data, limit);
      if (err) throw new Fail(err);
    }

    const { exportPath, exportJson } = await write(outDir, rendered);
    if (hasMeaningfulChange(previous, data)) await writeExport(exportPath, exportJson);
    return { code: 0, message: `Backed up ${data.entries.length} memories from ${data.teams.length} team(s) to ${outDir}` };
  } catch (e) {
    return { code: e instanceof Fail ? 1 : 2, message: e instanceof Fail ? e.message : `Unexpected error (${e?.code ?? e?.name ?? "unknown"})` };
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { code, message } = await run(process.env);
  (code ? console.error : console.log)(message);
  process.exit(code);
}
