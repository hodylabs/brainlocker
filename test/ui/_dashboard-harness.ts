/**
 * Boots the whole dashboard, every script index.html loads in its own order, against a fake Worker.
 * Headers and URL are the real ones, because what a request carries is what these tests are about.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { lockersReply } from "./_lockers-stub";

const ROOT = resolve(import.meta.dirname, "../..");
export const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const SCRIPTS = [...HTML.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => `public/${m[1]}`);
const [ACTIONS, ...REST] = SCRIPTS.map((rel) => readFileSync(resolve(ROOT, rel), "utf8"));
const SOURCE = REST.join("\n");
const SHIPS_HIDDEN = new Set(
  [...HTML.matchAll(/<[a-z0-9]+\b[^>]*?\bid="([^"]+)"[^>]*>/g)].filter((m) => /display: ?none/.test(m[0])).map((m) => m[1]),
);
const SHIPS_CLASSES = new Map(
  [...HTML.matchAll(/<[a-z0-9]+\b[^>]*>/g)].map(([tag]) => [/\bid="([^"]+)"/.exec(tag)?.[1] ?? "", /\bclass="([^"]+)"/.exec(tag)?.[1].split(/\s+/) ?? []]),
);

export const ORIGIN = "https://brain.example";
/** Every field of the page a person could have typed in. */
const FIELDS = [...HTML.matchAll(/<(?:textarea|input)\b[^>]*?\bid="([^"]+)"[^>]*>/g)].filter((m) => !/type="checkbox"/.test(m[0]) && !m[1].startsWith("auth-")).map((m) => m[1]);
export interface Sent { method: string; url: string; path: string; headers: Headers; body: any }
export interface Reply { status?: number; body?: unknown }
export type Answer = (req: Sent) => Reply | undefined | Promise<Reply | undefined>;

function makeEl(id = ""): any {
  const classes = new Set<string>(id ? SHIPS_CLASSES.get(id) : []);
  const attrs = new Map<string, string>();
  const el: any = {
    id, attrs, focused: 0, children: [] as unknown[],
    style: { display: SHIPS_HIDDEN.has(id) ? "none" : "", setProperty() {} },
    classList: {
      add: (c: string) => classes.add(c), remove: (...cs: string[]) => cs.forEach((c) => classes.delete(c)), contains: (c: string) => classes.has(c),
      toggle: (c: string, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)),
    },
    innerHTML: "", textContent: "", value: "", hidden: false, disabled: false, checked: false, dataset: {},
    scrollHeight: 0, offsetHeight: 24,
    setAttribute: (k: string, v: string) => attrs.set(k, v), getAttribute: (k: string) => attrs.get(k) ?? null, removeAttribute: (k: string) => attrs.delete(k), hasAttribute: () => false,
    appendChild: (c: unknown) => el.children.push(c), append() {}, prepend() {}, insertBefore() {}, replaceChildren() {}, remove() {},
    querySelector: () => makeEl(), querySelectorAll: () => [], closest: () => null, addEventListener() {}, removeEventListener() {},
    scrollIntoView() {}, focus() { el.focused++; }, select() {}, click() {},
  };
  return el;
}

export const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

export async function bootDashboard(opts: {
  answer: Answer; stored?: Record<string, string>; kept?: Map<string, string>; locale?: "en" | "it"; clipboard?: (text: string) => unknown;
  /** The desktop app's window, which puts its own token back on every page load. */
  desktop?: boolean;
  hash?: string;
  /** Where the page itself was opened, when that is not ORIGIN. */
  openedAt?: string;
}) {
  const els = new Map<string, any>();
  const el = (id: string) => {
    if (!els.has(id)) els.set(id, makeEl(id));
    return els.get(id);
  };
  const storage = (map: Map<string, string>) => ({
    getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, String(v)), removeItem: (k: string) => void map.delete(k),
  });
  const local = new Map(Object.entries({ "sb-locale": opts.locale ?? "en", ...opts.stored }));
  const session = opts.kept ?? new Map<string, string>();
  const sent: Sent[] = [];
  const raw: unknown[][] = [];
  const reloads: number[] = [];
  const replaced: string[] = [];
  const listeners: [string, (e: unknown) => void][] = [];
  const ctx: any = {
    console: { ...console, error() {}, warn() {} }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, AbortSignal,
    URL, URLSearchParams, Headers, Request, Response, AbortController, Intl, TextEncoder, TextDecoder, crypto, atob,
    navigator: { language: "en-US", userAgent: "test", clipboard: { writeText: opts.clipboard ?? (() => Promise.resolve()) } },
    location: { origin: opts.openedAt ?? ORIGIN, hostname: new URL(opts.openedAt ?? ORIGIN).hostname, href: `${opts.openedAt ?? ORIGIN}/`, hash: opts.hash ?? "", pathname: "/", search: "", reload: () => { reloads.push(1); }, replace: (to: string) => void replaced.push(to) },
    history: { replaceState: () => { ctx.location.hash = ""; } },
    localStorage: storage(local), sessionStorage: storage(session),
    matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener: (type: string, fn: (e: unknown) => void) => void listeners.push([type, fn]), removeEventListener() {}, requestAnimationFrame: () => 0,
    document: {
      documentElement: { lang: "en", setAttribute() {}, getAttribute: () => null, style: { setProperty() {} } },
      getElementById: (id: string) => el(id), querySelector: () => makeEl(),
      querySelectorAll: (selector: string) => (selector.endsWith(", textarea") ? FIELDS.map(el) : []),
      createElement: () => makeEl(), createElementNS: () => makeEl(), createDocumentFragment: () => makeEl(), createTextNode: () => makeEl(),
      addEventListener() {}, removeEventListener() {}, body: makeEl(),
    },
    fetch: async (input: any, init: any = {}) => {
      raw.push([input, init]);
      const url = String(input?.url ?? input);
      const at = new URL(url, ORIGIN);
      const req: Sent = {
        method: init.method ?? "GET", url: at.href, path: at.origin === ORIGIN ? at.pathname : "", headers: new Headers(init.headers),
        body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
      };
      sent.push(req);
      const reply = req.method === "GET" && req.path === "/lockers"
        ? await lockersReply(await opts.answer(req), async (path) => opts.answer({ ...req, path, url: `${ORIGIN}${path}` }))
        : await opts.answer(req);
      if (!reply) throw new TypeError("Failed to fetch");
      return new Response(typeof reply.body === "string" || reply.body instanceof ReadableStream ? reply.body : JSON.stringify(reply.body ?? { ok: true }), { status: reply.status ?? 200 });
    },
  };
  ctx.window = ctx.globalThis = ctx;
  if (opts.desktop) ctx.SB_DESKTOP = true;
  vm.createContext(ctx);
  // Reading the toast off the page would need a real DOM; what it was asked to say is enough.
  const toasts: { message: string; action?: string; onAction?: () => unknown }[] = [];
  ctx.recordToast = (message: string, o = {}) => toasts.push({ message, ...o });
  // By itself, as on the page: it reads the browser's names before a function of ours is there.
  vm.runInContext(ACTIONS, ctx);
  vm.runInContext(SOURCE.replace(/\ninit\(\)\s*$/, "\nshowToast = recordToast\ninit()\n"), ctx);
  await settle();
  return {
    ctx, el, sent, raw, reloads, replaced, local, session, toasts,
    fire: async (type: string, event: object = {}) => { for (const [t, fn] of listeners) if (t === type) fn({ type, ...event }); await settle(); },
    paths: () => sent.map((r) => r.path),
    run: (code: string) => vm.runInContext(code, ctx),
    confirm: async () => { await ctx.runConfirmAction(); await settle(); },
  };
}
export type Dashboard = Awaited<ReturnType<typeof bootDashboard>>;
