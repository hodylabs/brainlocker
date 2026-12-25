import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeSqliteD1, splitSchemaStatements, stripSqlComments } from "../helpers/sqlite-d1";
import { startWorkerdD1, type WorkerdD1s } from "./workerd-d1";

export interface EvalD1 { db: D1Database; kind: "sqlite" | "workerd"; close(): Promise<void> }

// Read per call so SB_EVAL_ROOT (set by the bundled CLI) is honored whenever it is set.
const root = () => process.env.SB_EVAL_ROOT ?? resolve(import.meta.dirname, "../..");

/** The repo's own compatibility_date, so the workerd backend measures the runtime production runs. */
export function compatibilityDate(): string {
  const found = /"compatibility_date"\s*:\s*"([^"]+)"/.exec(readFileSync(join(root(), "wrangler.jsonc"), "utf8"));
  if (!found) throw new Error("wrangler.jsonc has no compatibility_date");
  return found[1];
}

export async function openD1(kind: "sqlite" | "workerd"): Promise<EvalD1> {
  if (kind === "sqlite") {
    const sqlite = makeSqliteD1({ vectorOwners: false });
    return { db: sqlite.db as unknown as D1Database, kind, close: async () => sqlite.close() };
  }
  const [name, dir] = ["DB", mkdtempSync(join(tmpdir(), "sb-eval-d1-"))];
  const clean = () => rmSync(dir, { recursive: true, force: true });
  let local: WorkerdD1s | undefined;
  try {
    local = await startWorkerdD1([name], dir, compatibilityDate());
    const db = local.db(name);
    await buildSchema(db);
    const opened = local;
    return { db, kind, close: async () => { try { await opened.dispose(); } finally { clean(); } } };
  } catch (e) {
    try { await local?.dispose(); } finally { clean(); }
    throw e;
  }
}

/** What `npm run db:migrate` runs on a new database, all at once. */
export async function buildSchema(db: D1Database): Promise<void> {
  const schema = readFileSync(join(root(), "db/schema.sql"), "utf8");
  await db.batch(splitSchemaStatements(stripSqlComments(schema)).map((sql) => sql.trim()).filter(Boolean).map((sql) => db.prepare(sql)));
}
