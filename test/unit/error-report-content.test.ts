/** What an error report may say (src/sentry/event.ts, route-pattern.ts), and which Sentry addresses are taken (dsn.ts). */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TeamAdminError } from "../../src/lib/team-admin";
import { parseDsn } from "../../src/sentry/dsn";
import { envelope, errorEvent, FIXED_MESSAGES, framesOf } from "../../src/sentry/event";
import { routePattern } from "../../src/sentry/route-pattern";
import { scanAllRoutes } from "../helpers/route-scan";

const MARK = "MARKERtext";
const values = (e: unknown) => errorEvent(e, "GET /count").exception.values;
const said = (e: unknown) => JSON.stringify(errorEvent(e, "GET /count"));

describe("what is said about an error", () => {
  it("the class and our own frames, newest last, never a free message", () => {
    const [only] = values(new RangeError(`bad ${MARK}`));
    expect(only.type).toBe("RangeError");
    expect(only.value).toBeUndefined();
    const last = only.stacktrace!.frames.at(-1)!;
    expect(last).toMatchObject({ filename: "error-report-content.test.ts", in_app: true });
    expect(last.lineno).toBeGreaterThan(1);
    // A folder can hold a person's name.
    expect(said(new Error("x"))).not.toContain("/test/unit");
  });

  it("a message on the list, compared whole", () => {
    const fixed = [...FIXED_MESSAGES][0];
    expect(values(new Error(fixed))[0].value).toBe(fixed);
    expect(values(new Error(`${fixed}: ${MARK}`))[0].value).toBeUndefined();
    expect(values(new Error(`${fixed} `))[0].value).toBeUndefined();
  });

  it("no listed message has drifted from the source", () => {
    const src = join(import.meta.dirname, "../../src");
    const code = (readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ts") && !f.startsWith("sentry")).map((f) => readFileSync(join(src, f), "utf8")).join("\n");
    expect([...FIXED_MESSAGES].filter((m) => !code.includes(JSON.stringify(m)))).toEqual([]);
  });

  it("nothing from a message that is shaped like a stack, or was changed later", () => {
    const shaped = new Error(`a\n    at ${MARK} (index.js:1:2)\n    at ${MARK} (${MARK}.js:3:4)`);
    expect(framesOf(shaped).length).toBeGreaterThan(0);
    expect(said(shaped)).not.toContain(MARK);
    shaped.message = "something else";
    expect(framesOf(shaped)).toEqual([]);
  });

  it("nothing from a name, a class of its own making, a property or a thrown value", () => {
    const named = Object.assign(new Error("x"), { name: MARK, code: MARK, detail: { note: MARK } });
    expect(said(named)).not.toContain(MARK);
    expect(values(named)[0].type).toBe("Error");
    for (const odd of [MARK, { message: MARK, name: MARK, stack: `Error\n    at ${MARK} (index.js:1:1)` }, null, undefined, 7]) {
      expect(said(odd)).not.toContain(MARK);
      expect(values(odd)).toMatchObject([{ type: "NotAnError" }]);
    }
  });

  it("the cause by the same rules, oldest first, and a circle ends", () => {
    const cause = new TypeError(MARK);
    const e = new TeamAdminError(500, MARK);
    e.cause = cause;
    expect(values(e).map((v) => v.type)).toEqual(["TypeError", "TeamAdminError"]);
    expect(said(e)).not.toContain(MARK);
    cause.cause = e;
    expect(values(e)).toHaveLength(3);
    expect(said(new Error("x", { cause: MARK }))).not.toContain(MARK);
  });

  it("the names the platform gives, only for its own errors", () => {
    expect(values(new DOMException(MARK, "TimeoutError"))[0].type).toBe("TimeoutError");
    expect(values(new DOMException("x", MARK))[0].type).toBe("DOMException");
  });

  it("only bundle files, without runtime frames, in every form a frame has", () => {
    const e = new Error("x");
    e.stack = ["Error: x", "    at handle (index.js:10:2)", "    at async Object.fetch [as MARKERtext] (file:///a/index.js:20:3)", "    at new Thing (index.js:5:1)",
      "    at index.js:7:8", "    at D1.run (cloudflare-internal:d1-api:9:9)", "    at node:internal/process/task_queues:95:5", "    at Promise.all (index 0)",
      "    at eval (eval at x (index.js:1:1), <anonymous>:1:1)", "    at MARKER text (index.js:1:1)"].join("\n");
    expect(framesOf(e).map((f) => `${f.function ?? "-"} ${f.filename}:${f.lineno}`)).toEqual(["- index.js:7", "Thing index.js:5", "Object.fetch index.js:20", "handle index.js:10"]);
  });

  it("is three lines, with the length in bytes", () => {
    const { id, body } = envelope(errorEvent(new Error("x"), "GET /é"), 1_700_000_000_000);
    const [head, item, payload, end] = body.split("\n");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(head)).toEqual({ event_id: id, sent_at: "2023-11-14T22:13:20.000Z" });
    expect(JSON.parse(item)).toEqual({ type: "event", length: Buffer.byteLength(payload), content_type: "application/json" });
    expect(Object.keys(JSON.parse(payload)).sort()).toEqual(["event_id", "exception", "level", "platform", "release", "sdk", "timestamp", "transaction", "user"]);
    // Without both, Sentry keeps the sender's address, or the town it is in.
    expect(JSON.parse(payload)).toMatchObject({ user: { geo: { region: "not recorded" } }, sdk: { settings: { infer_ip: "never" } } });
    expect(end).toBe("");
  });
});

describe("the route", () => {
  const at = (path: string, method = "GET") => routePattern(new Request(`https://b.example${path}`, { method }));

  it("knows every route, and says none of its parts", () => {
    const { found } = scanAllRoutes();
    const paths = [...new Set(found.map((r) => r.slice(r.indexOf(" ") + 1)))].map((p) => p.replace("/prompt-capsules/*", "/prompt-capsules/projects/*"));
    const wrong = paths.filter((p) => {
      const pattern = at(p.replace(/:(id|slug|provider|action|n)\b|\*/g, MARK));
      return pattern.endsWith(" other") || pattern.includes(MARK);
    });
    expect(wrong).toEqual([]);
  });

  it("is a pattern, or other", () => {
    expect(at(`/projects/${MARK}?q=${MARK}`, "PATCH")).toBe("PATCH /projects/:slug");
    expect(at("/settings/secrets/reset-key", "POST")).toBe("POST /settings/secrets/reset-key");
    expect(at(`/${MARK}`)).toBe("GET other");
    expect(at(`/projects/a/${MARK}`)).toBe("GET other");
    expect(at("/count", MARK)).toBe("OTHER /count");
  });
});

describe("a Sentry address", () => {
  const KEY = "0123456789abcdef0123456789abcdef";
  it("hosted in any region, or self-hosted, also under a path or a port", () => {
    expect(parseDsn(`https://${KEY}@o1.ingest.us.sentry.io/42`)).toEqual({ endpoint: "https://o1.ingest.us.sentry.io/api/42/envelope/", key: KEY, host: "o1.ingest.us.sentry.io" });
    expect(parseDsn(`https://${KEY}@o1.ingest.de.sentry.io/42`).endpoint).toBe("https://o1.ingest.de.sentry.io/api/42/envelope/");
    expect(parseDsn(` https://${KEY}@sentry.example.com:8443/tools/errors/7 `).endpoint).toBe("https://sentry.example.com:8443/tools/errors/api/7/envelope/");
    expect(JSON.stringify(parseDsn(`https://${KEY}:oldsecret@sentry.example.com/7`))).not.toContain("oldsecret");
  });

  it("is refused without repeating it", () => {
    for (const bad of ["nonsense", `http://${KEY}@sentry.example.com/1`, "https://sentry.example.com/1", `https://${KEY}@sentry.example.com/`, `https://${KEY}@sentry.example.com/abc`,
      `https://${KEY}@sentry.example.com/1?x=1`, `https://${KEY}@sentry.example.com/1#x`, `https://${KEY}%0a@sentry.example.com/1`, `https://${KEY}@localhost/1`, `https://${KEY}@127.0.0.1/1`, `https://${KEY}@2130706433/1`,
      `https://${KEY}@[::1]/1`, `https://${KEY}@sentry.internal/1`, `https://${KEY}@sentry.home.arpa./1`, `https://${KEY}@intranet/1`]) {
      let error: unknown;
      try { parseDsn(bad); } catch (e) { error = e; }
      expect(error, bad).toBeInstanceOf(TeamAdminError);
      expect((error as Error).message).not.toContain(KEY);
    }
  });
});
