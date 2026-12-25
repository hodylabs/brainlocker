#!/usr/bin/env node
/**
 * Opens an encrypted backup without Brain Locker: one file, or the whole folder of a backup, which it also checks against its
 * list. Needs Node and nothing else, so this one file is enough. The format: docs/reference.md, "An encrypted backup file".
 *
 *   node open-backup.mjs <file or folder> <new folder for the opened files>
 *
 * It asks for the key, or takes it from the variable BACKUP_KEY. Never as an argument: other programs can see those.
 */
import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const TAG_BYTES = 16;
const NAME = /^(part-\d{4,}|manifest)\.json\.enc$/;

/** 64 hex digits or base64 (also the URL kind), as { id, aes }. */
export function readKey(typed) {
  const text = typed.replace(/\s/g, "");
  const raw = /^[0-9a-f]{64}$/i.test(text) ? Buffer.from(text, "hex") : /^[A-Za-z0-9+/_-]{43}=?$/.test(text) ? Buffer.from(text, "base64") : null;
  if (raw?.length !== 32) throw new Error("A key is 64 hex digits, or 43 or 44 characters of base64");
  const from = (info, bytes) => Buffer.from(hkdfSync("sha256", raw, "", info, bytes));
  return { id: from("brainlocker backup v1 key id", 8).toString("hex"), aes: from("brainlocker backup v1 files", 32) };
}

/** { file, backup, text } of an encrypted file. Throws, with the reason, unless it is exactly as it was written. */
export function openFile(bytes, key) {
  const end = bytes.subarray(0, 1000).indexOf(10) + 1;
  let head = null;
  try { head = JSON.parse(bytes.subarray(0, end).toString()); } catch { /* said below */ }
  if (!head?.brainlocker_encrypted_backup) throw new Error("this is not an encrypted backup file");
  if (head.brainlocker_encrypted_backup !== 1) throw new Error("a newer version of Brain Locker wrote this: use its open-backup.mjs");
  if (head.key !== key.id) throw new Error(`this needs the key ${head.key}, and yours is ${key.id}`);
  try {
    const cipher = createDecipheriv("aes-256-gcm", key.aes, Buffer.from(head.iv, "hex"), { authTagLength: TAG_BYTES });
    cipher.setAAD(bytes.subarray(0, end));
    cipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    return { file: head.file, backup: head.backup, text: Buffer.concat([cipher.update(bytes.subarray(end, -TAG_BYTES)), cipher.final()]) };
  } catch {
    throw new Error("the key is right, but the file was cut off or changed");
  }
}

/** Opens what is there, all the same, and gives back what is wrong: a damaged part must not cost the others. */
export function openBackup(from, to, key) {
  const folder = statSync(from).isDirectory();
  const paths = folder ? readdirSync(from).filter((name) => name.endsWith(".enc")).sort().map((name) => join(from, name)) : [from];
  const problems = [];
  const opened = new Map();
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const path of paths) {
    try {
      const bytes = readFileSync(path);
      const { file, backup, text } = openFile(bytes, key);
      // The name comes from the file, so it must not lead anywhere else.
      if (!NAME.test(file)) throw new Error("it has a name that no backup gives");
      if (folder && file !== basename(path)) throw new Error(`this is really ${file} of the backup ${backup}`);
      writeFileSync(join(to, file.slice(0, -".enc".length)), text, { flag: "wx", mode: 0o600 });
      opened.set(file, { backup, text, sha256: createHash("sha256").update(bytes).digest("hex") });
    } catch (e) {
      problems.push(`${basename(path)}: ${e.message}`);
    }
  }
  if (!folder) return { opened: [...opened.keys()], problems, backup: [...opened.values()][0]?.backup };
  const manifest = opened.get("manifest.json.enc");
  if (!manifest) problems.push("manifest.json.enc is missing or did not open, so nobody can say whether this is the whole backup");
  else {
    const parts = new Map(JSON.parse(manifest.text).parts.map((part) => [part.name, part.sha256]));
    for (const name of parts.keys()) if (!paths.some((path) => basename(path) === name)) problems.push(`${name}: it is missing`);
    for (const [name, { backup, sha256 }] of opened) {
      if (name === "manifest.json.enc") continue;
      if (backup !== manifest.backup) problems.push(`${name}: it is from another backup, ${backup}`);
      else if (parts.get(name) !== sha256) problems.push(`${name}: it is not the one in the list of this backup`);
    }
  }
  return { opened: [...opened.keys()], problems, backup: manifest?.backup };
}

/** Readline shows what is typed at a terminal by writing it out again, so here it writes to nowhere. Ctrl+C and Ctrl+D close it, and closing gives the terminal back as it was. */
export async function askKey(input = process.stdin, output = process.stderr) {
  const ask = createInterface({ input, output: new Writable({ write: (_text, _encoding, done) => done() }), terminal: input.isTTY === true });
  output.write(input.isTTY ? "Key (it is not shown): " : "Key: ");
  try {
    return await new Promise((resolve, reject) => {
      ask.once("line", resolve);
      ask.once("close", () => reject(new Error("No key was given")));
    });
  } finally {
    ask.close();
    output.write("\n");
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) {
    console.error("Usage: node open-backup.mjs <file or folder> <new folder for the opened files>");
    process.exit(2);
  }
  try {
    const typed = process.env.BACKUP_KEY || await askKey();
    const { opened, problems, backup } = openBackup(from, to, readKey(typed));
    console.log(`Opened ${opened.length} ${opened.length === 1 ? "file" : "files"} of the backup ${backup ?? "(not known)"} into ${to}`);
    for (const problem of problems) console.error(`Problem: ${problem}`);
    process.exitCode = problems.length || !opened.length ? 1 : 0;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
