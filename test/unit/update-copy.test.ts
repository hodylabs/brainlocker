import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mergeConfig, parseJsonc } from "../../scripts/update-copy.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const SCRIPT = join(ROOT, "scripts/update-copy.mjs");
const TEMPLATE = readFileSync(join(ROOT, "integrations/easy-update/github.yml"), "utf8");
const dir = mkdtempSync(join(tmpdir(), "update-copy-"));
const ours = join(dir, "ours");

const ENV = {
  PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
} as unknown as NodeJS.ProcessEnv;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
type Files = Record<string, string | null>;
function write(cwd: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) { rmSync(join(cwd, path)); continue; }
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
}
function commit(cwd: string, files: Files) {
  write(cwd, files);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "x");
}
const env = (v: string) => `export const BRAINLOCKER_VERSION = "${v}";\n`;

const CONFIG = `{
	// ours
	"name": "brainlocker",
	"compatibility_date": "2026-06-17",
	"d1_databases": [
		{
			"binding": "DB",
			"database_name": "brainlocker-db"
		}
	],
	"kv_namespaces": [
		{
			"binding": "OAUTH_KV"
		}
	],
	"vars": {
		"GRACE": "300000"
	},
	"triggers": { "crons": ["0 1 * * *"] },
}
`;
const NEW_CONFIG = CONFIG.replace("2026-06-17", "2026-12-01")
  .replace('"GRACE": "300000"', '"GRACE": "600000", "LIMIT": "5"')
  .replace('"triggers"', '"r2_buckets": [{ "binding": "FILES", "bucket_name": "brainlocker-files" }],\n\t"triggers"');

const V1: Files = {
  "src/env.ts": env("0.1.0"), "src/a.ts": "a1\n", "src/old name.ts": "old\n", "src/moved.ts": "same\n", "README.md": "one\n",
  "package.json": '{\n  "name": "brainlocker",\n  "version": "0.1.0"\n}\n',
  "wrangler.jsonc": CONFIG, ".github/workflows/ci.yml": "ci 1\n", "integrations/easy-update/github.yml": TEMPLATE, "scripts/update-button.sh": readFileSync(join(ROOT, "scripts/update-button.sh"), "utf8"),
};
const V2: Files = {
  "src/env.ts": env("0.2.0"), "src/a.ts": "a2\n", "src/old name.ts": null, "src/moved.ts": null, "src/lib/moved.ts": "same\n", "src/new.ts": "new\n",
  "package.json": '{\n  "name": "brainlocker",\n  "version": "0.2.0"\n}\n', ".github/workflows/ci.yml": "ci 2\n",
};

/** What Cloudflare's button made of the original project in 2026: one commit without a parent, no workflows, IDs and the name written into the text. */
const BUTTON: Files = {
  ...Object.fromEntries(Object.entries(V1).filter(([path]) => !path.startsWith(".github/workflows/"))),
  "package.json": V1["package.json"]!.replace("brainlocker", "my-brain"),
  "wrangler.jsonc": CONFIG.replace('"name": "brainlocker"', '"name": "my-brain"')
    .replace('"database_name": "brainlocker-db"', '"database_name": "my-db","database_id": "db-id"')
    .replace('"binding": "OAUTH_KV"', '"binding": "OAUTH_KV","id": "kv-id"'),
};

let n = 0;
/** A copy with the release fetched, as the workflow does it. */
function copy(files: Files = {}, release = "v0.2.0") {
  const cwd = join(dir, `copy-${n++}`);
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", "main");
  commit(cwd, BUTTON);
  write(cwd, files);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--amend", "--allow-empty", "-m", "x");
  git(cwd, "fetch", "-q", "--no-tags", ours, `refs/tags/${release}:refs/brainlocker/release`, "refs/heads/main:refs/brainlocker/main");
  return cwd;
}
function without(path: string) {
  const cwd = copy();
  git(cwd, "rm", "-q", path);
  git(cwd, "commit", "-q", "--amend", "-m", "x");
  return cwd;
}
function update(cwd: string, tag = "v0.2.0") {
  const out = join(cwd, ".git/out");
  writeFileSync(out, "");
  const r = spawnSync(process.execPath, [SCRIPT, tag], { cwd, encoding: "utf8", env: { ...ENV, GITHUB_ENV: out } });
  return { status: r.status, text: r.stdout, result: /^RESULT=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1] };
}
const read = (cwd: string, path: string) => git(cwd, "show", `HEAD:${path}`);
const commits = (cwd: string) => Number(git(cwd, "rev-list", "--count", "HEAD"));

beforeAll(() => {
  mkdirSync(ours);
  git(ours, "init", "-q", "-b", "main");
  commit(ours, V1);
  commit(ours, { "LATER.md": "later\n" });
  commit(ours, V2);
  git(ours, "tag", "v0.2.0");
  commit(ours, { "src/env.ts": env("0.3.0"), "wrangler.jsonc": NEW_CONFIG });
  git(ours, "tag", "v0.3.0");
  git(ours, "tag", "v0.9.0");
  git(ours, "checkout", "-q", "-b", "elsewhere");
  commit(ours, { "src/env.ts": env("0.4.0") });
  git(ours, "tag", "v0.4.0");
  git(ours, "checkout", "-q", "main");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("update-copy", () => {
  it("brings an untouched copy to the release and keeps its settings byte for byte", () => {
    const cwd = copy();
    expect(update(cwd)).toMatchObject({ status: 0, result: "push" });
    expect(read(cwd, "src/a.ts")).toBe("a2\n");
    expect(read(cwd, "src/new.ts")).toBe("new\n");
    expect(existsSync(join(cwd, "src/old name.ts"))).toBe(false);
    expect([existsSync(join(cwd, "src/moved.ts")), read(cwd, "src/lib/moved.ts")]).toEqual([false, "same\n"]);
    expect(read(cwd, "wrangler.jsonc")).toBe(BUTTON["wrangler.jsonc"]);
    expect(read(cwd, "package.json")).toBe(V2["package.json"]!.replace("brainlocker", "my-brain"));
    expect(git(cwd, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain(".github/workflows");
    expect(git(cwd, "status", "--porcelain")).toBe("");
    // Again: nothing left to do, and no second commit.
    expect(update(cwd)).toMatchObject({ status: 0, result: "none" });
    expect(commits(cwd)).toBe(2);
  });

  it("asks for a look when the person changed a file of ours, and never touches a file of their own", () => {
    const cwd = copy({ "src/a.ts": "mine\n", "src/old name.ts": "mine too\n", "notes/own.md": "own\n" });
    const { result, text } = update(cwd);
    expect(result).toBe("review");
    expect(text).toMatch(/our version in their place[^]*- `src\/a\.ts`\n/);
    expect(text).toMatch(/no longer has them[^]*- `src\/old name\.ts`\n/);
    expect(text).not.toContain("own.md");
    expect(read(cwd, "src/a.ts")).toBe("a2\n");
    expect(read(cwd, "src/old name.ts")).toBe("mine too\n");
    expect(read(cwd, "notes/own.md")).toBe("own\n");
    expect(git(cwd, "show", "HEAD~1:src/a.ts")).toBe("mine\n");
  });

  it("asks for a look when the person deleted a file of ours, and not for one we added after the button was pressed", () => {
    // LATER.md came after this copy was made, still in version 0.1.0; new.ts is new in 0.2.0.
    const cwd = copy({ "README.md": null, "src/moved.ts": null });
    const { result, text } = update(cwd);
    expect(result).toBe("review");
    expect(text).toMatch(/You deleted these files of ours\. This update brings them back:\n\n- `README\.md`\n\n/);
    expect(read(cwd, "README.md")).toBe("one\n");
    expect(read(cwd, "LATER.md")).toBe("later\n");
  });

  it("leaves workflows alone, since GitHub refuses a push that changes one, and says when the button itself is old", () => {
    const path = ".github/workflows/update-brain-locker.yml";
    const workflows = { ".github/workflows/ci.yml": "ci 1\n", [path]: TEMPLATE.trimEnd().replace(/\n/g, "\r\n") };
    const cwd = copy(workflows);
    const first = update(cwd);
    expect(first.result).toBe("push");
    expect(first.text).not.toContain("newer version");
    expect(git(cwd, "diff", "--name-only", "HEAD~1", "HEAD")).not.toContain(".github/workflows");

    const old = copy({ ...workflows, [path]: `${TEMPLATE}# old\n` });
    expect(update(old).text).toContain(`replace the text of \`${path}\``);
    expect(read(old, path)).toBe(`${TEMPLATE}# old\n`);
  });

  it("brings new settings in and keeps names, IDs and own variables", () => {
    const cwd = copy({ "wrangler.jsonc": BUTTON["wrangler.jsonc"]!.replace('"300000"', '"300000", "MINE": "a // b"') }, "v0.3.0");
    const { result, text } = update(cwd, "v0.3.0");
    expect(result).toBe("review");
    expect(text).toContain("`r2_buckets`");
    expect(JSON.parse(read(cwd, "wrangler.jsonc"))).toEqual({
      name: "my-brain",
      compatibility_date: "2026-12-01",
      d1_databases: [{ binding: "DB", database_name: "my-db", database_id: "db-id" }],
      kv_namespaces: [{ binding: "OAUTH_KV", id: "kv-id" }],
      vars: { GRACE: "600000", LIMIT: "5", MINE: "a // b" },
      triggers: { crons: ["0 1 * * *"] },
      r2_buckets: [{ binding: "FILES", bucket_name: "brainlocker-files" }],
    });
  });

  it("changes nothing when something does not add up", () => {
    const cases: [string, RegExp, () => string, string][] = [
      ["tag and version differ", /says it is version 0\.3\.0/, () => copy({}, "v0.9.0"), "v0.9.0"],
      ["not on our main branch", /not part of/, () => copy({}, "v0.4.0"), "v0.4.0"],
      ["no config", /no wrangler\.jsonc/, () => without("wrangler.jsonc"), "v0.2.0"],
      ["broken config", /cannot be read/, () => copy({ "wrangler.jsonc": "{ nope" }), "v0.2.0"],
      ["another project", /does not look like a copy/, () => copy({ "src/env.ts": "hi\n" }), "v0.2.0"],
    ];
    for (const [what, message, make, tag] of cases) {
      const cwd = make();
      const { status, text, result } = update(cwd, tag);
      expect([status, result, commits(cwd), git(cwd, "status", "--porcelain")], what).toEqual([1, undefined, 1, ""]);
      expect(text, what).toMatch(message);
    }
    const newer = copy({ "src/env.ts": env("0.10.0") });
    expect(update(newer)).toMatchObject({ status: 0, result: "none" });
    expect(commits(newer)).toBe(1);
  });
});

describe("before anything of a release runs", () => {
  // The release's own script leaves a mark, so a test can see that it ran.
  const MARK = 'import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.MARK, "ran");\n';
  const steps = [...TEMPLATE.matchAll(/^ {8}run: (?:\|\n((?: {10}.*\n|\n)+)|(.+)\n)/gm)].map((m) => m[1]?.replace(/^ {10}/gm, "") ?? m[2]);
  const commands = /```bash\n(TAG=[^]*?)```/.exec(readFileSync(join(ROOT, "docs/reference.md"), "utf8"))![1];

  beforeAll(() => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), '#!/bin/sh\n[ "$1" = auth ] || printf "%s\\n" "$TAGS"\n', { mode: 0o755 });
    git(ours, "checkout", "-q", "-b", "marked");
    commit(ours, { "scripts/update-copy.mjs": MARK });
    git(ours, "tag", "-a", "v1.0.0", "-m", "on main");
    git(ours, "branch", "-f", "main", "marked");
    commit(ours, { "src/a.ts": "stray\n" });
    git(ours, "tag", "-a", "v1.1.0", "-m", "not on main");
  });

  /** Runs shell text with our repository and the person's copy standing in for GitHub. */
  function shell(text: string, cwd: string, person: string, extra: Record<string, string>) {
    const urls = { [`url.${ours}.insteadOf`]: "https://github.com/hodylabs/brainlocker.git", [`url.${person}.insteadOf`]: "https://github.com/me/copy.git" };
    const config = Object.entries(urls).flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]]);
    return spawnSync("bash", ["-c", text], {
      cwd, encoding: "utf8",
      env: { ...ENV, PATH: `${join(dir, "bin")}:${process.env.PATH}`, GIT_CONFIG_COUNT: "2", ...Object.fromEntries(config), ...extra },
    });
  }

  function workflow(tags: string) {
    const person = copy();
    const cwd = mkdtempSync(join(dir, "run-"));
    const out = join(cwd, "env");
    writeFileSync(out, "");
    const vars = { TAGS: tags, BRANCH: "main", GITHUB_REPOSITORY: "me/copy", GITHUB_ENV: out, MARK: join(cwd, "mark"), GITHUB_EVENT_NAME: "workflow_dispatch" };
    const first = shell(steps[2], cwd, person, vars);
    const tag = /^TAG=(.*)$/m.exec(readFileSync(out, "utf8"))?.[1];
    // As GitHub does it: the next step runs only when this one went well.
    if (first.status === 0) shell(steps[3], join(cwd, "copy"), person, { ...vars, TAG: tag! });
    return { status: first.status, text: first.stdout, tag, extracted: existsSync(join(cwd, "update-copy.mjs")), ran: existsSync(join(cwd, "mark")) };
  }

  it("the workflow refuses a release that is not on main, and never runs its script", () => {
    expect(workflow("v1.0.0")).toMatchObject({ status: 0, tag: "v1.0.0", ran: true });
    const stray = workflow("v1.0.0\nv1.1.0");
    expect(stray).toMatchObject({ status: 1, tag: undefined, extracted: false, ran: false });
    expect(stray.text).toContain("not part of Brain Locker's main branch");
  });

  it("the workflow only takes a tag that looks like a version", () => {
    expect(workflow("v9.0.0$(touch pwned)\nv9.0.0-beta\n--upload-pack=x\ninstaller-v9.0.0")).toMatchObject({ status: 1, extracted: false, ran: false });
  });

  it("the commands in the docs refuse it too", () => {
    for (const [tag, ran] of [["v1.0.0", true], ["v1.1.0", false]] as const) {
      const person = copy();
      const mark = join(person, ".git/mark");
      rmSync(join(dir, "update-copy.mjs"), { force: true });
      shell(commands.replace(/^TAG=.*/, `TAG=${tag}`), person, person, { MARK: mark });
      expect([existsSync(join(dir, "update-copy.mjs")), existsSync(mark)], tag).toEqual([ran, ran]);
    }
  });
});

describe("mergeConfig", () => {
  it("keeps what the person chose, drops only an old default of ours", () => {
    const past = [{ a: 1, gone: true, own: 1, list: ["x"] }, { a: 2 }];
    const { config, notes } = mergeConfig({ a: 1, gone: true, own: 5, list: ["x", "y"], routes: ["z"], account_id: "acc" }, { a: 3, own: 2, list: ["w"] }, past);
    expect(config).toEqual({ a: 3, own: 5, list: ["x", "y"], routes: ["z"], account_id: "acc" });
    expect(notes).toHaveLength(2);
  });

  it("keeps the resource a binding names, and says so when the release names another", () => {
    const old = { vectorize: [{ binding: "V", index_name: "old" }] };
    const release = { vectorize: [{ binding: "V", index_name: "new" }] };
    expect(mergeConfig(old, release, [old, release])).toMatchObject({ changed: false, notes: [expect.stringContaining('"new"')] });
    const own = { vectorize: [{ binding: "V", index_name: "own" }] };
    expect(mergeConfig(own, release, [old, release])).toMatchObject({ config: own, notes: [] });
  });

  it("keeps searches out of the logs of every copy, and leaves whether there are logs to the person", () => {
    const release = { observability: { enabled: false, redact_query_string: true } };
    const after = (theirs: object) => mergeConfig(theirs, release, [release]);
    // No notes: a note would hold an automatic update back until somebody looks.
    expect(after({})).toMatchObject({ config: release, notes: [] });
    expect(after({ observability: { enabled: true, head_sampling_rate: 0.5 } })).toMatchObject({ config: { observability: { enabled: true, head_sampling_rate: 0.5, redact_query_string: true } }, notes: [] });
    const own = { observability: { enabled: true, redact_query_string: false } };
    expect(after(own)).toMatchObject({ config: own, changed: false, notes: [] });
  });

  it("our own config keeps searches out of Cloudflare's logs, in a form wrangler takes", () => {
    // wrangler refuses redact_query_string without an "enabled" beside it.
    expect(parseJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8")).observability).toEqual({ enabled: false, redact_query_string: true });
  });

  it("merging our own config with itself changes nothing", () => {
    const real = parseJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"));
    expect(real.main).toBe("src/index.ts");
    expect(mergeConfig({ ...real, name: "x" }, real, [real])).toMatchObject({ changed: false, notes: [] });
  });

  it("a database kept in the EU as the help says: wrangler reads it without a word, and an update keeps it", async () => {
    const snippet = /```jsonc\n([^]*?)```/.exec(readFileSync(join(ROOT, "docs/help/getting-started.md"), "utf8"))![1];
    const real = parseJsonc(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8"));
    const theirs = { ...real, ...parseJsonc(`{${snippet}}`) };
    expect(theirs.d1_databases).toEqual([{ ...real.d1_databases[0], jurisdiction: "eu" }]);
    const said = vi.spyOn(console, "warn");
    const { unstable_readConfig } = await import("wrangler");
    const dir = mkdtempSync(join(tmpdir(), "bl-region-"));
    try {
      writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify(theirs));
      const read = unstable_readConfig({ config: join(dir, "wrangler.jsonc") });
      expect([read.d1_databases[0], read.kv_namespaces[0]]).toMatchObject([{ jurisdiction: "eu" }, { binding: "OAUTH_KV", id: "THE-ID-FROM-STEP-1" }]);
      expect(said).not.toHaveBeenCalled();
    } finally { rmSync(dir, { recursive: true }); }
    expect(mergeConfig(theirs, real, [real]).config).toMatchObject({ d1_databases: theirs.d1_databases, kv_namespaces: theirs.kv_namespaces });
  });

  it("our own config names no region, or every install that is there could not deploy", () => {
    expect(readFileSync(join(ROOT, "wrangler.jsonc"), "utf8")).not.toContain("jurisdiction");
  });

  it("reads comments and trailing commas, and leaves strings alone", () => {
    expect(parseJsonc('{ /* c */ "a": "x // \\" /* y */ ,}", // "b": 1\n "c": [1, 2, ], }')).toEqual({ a: 'x // " /* y */ ,}', c: [1, 2] });
  });
});

it("the plain workflow only runs by hand, with one permission, no secrets and nobody else's actions", () => {
  expect(TEMPLATE).toContain("\non:\n  workflow_dispatch:\n    inputs:");
  expect(TEMPLATE).toMatch(/\npermissions:\n  contents: write\n(?=\S)/);
  expect(TEMPLATE).toContain("if: github.repository != 'hodylabs/brainlocker'");
  // Its schedule is a comment. Only the file from Settings has one (test/unit/automatic-updates-workflow.test.ts).
  expect(TEMPLATE).not.toMatch(/\buses:|secrets\.|^ *schedule:|pull_request|\bpush:/m);
  // Values reach the shell as variables, never as text put into a script.
  for (const line of TEMPLATE.split("\n").filter((l) => l.includes("${{"))) expect(line).toMatch(/^\s+(if|[A-Z_]+): \$\{\{ [^}]+ \}\}$/);
});
