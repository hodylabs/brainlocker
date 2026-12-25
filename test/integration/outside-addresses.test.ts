/** Every address the owner can enter for this Worker to send to, one list of cases for all of them, and the sealed values that hold them. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { parsePlace, put } from "../../src/backup/storage";
import { SEALED_AS } from "../../src/backup/sealed";
import { open, seal } from "../../src/notify/secret-box";
import { loadWebhooks, parseWebhookUrl, sealWebhook, sendWebhook } from "../../src/notify/webhooks";
import { parseDsn } from "../../src/sentry/dsn";
import { sendEvent } from "../../src/sentry/report";
import { getSettings, resetSettingsKeyCache, saveSetting, settingStatus } from "../../src/settings/secrets";
import { sealedAs } from "../../src/siem/deliver";
import { parseTarget, sendEvents } from "../../src/siem/targets";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

/** Takes the part after https:// as each form does, and gives the host it would send to. */
const FORMS: Record<string, (host: string) => string> = {
  webhook: (h) => parseWebhookUrl(`https://${h}/in`).host,
  splunk: (h) => parseTarget("splunk", { url: `https://${h}/`, token: "t" }).host,
  elastic: (h) => parseTarget("elastic", { url: `https://${h}/`, api_key: "k", index: "logs" }).host,
  generic: (h) => parseTarget("generic", { url: `https://${h}/` }).host,
  storage: (h) => parsePlace({ endpoint: `https://${h}`, region: "r", bucket: "bucket" }).host,
  "storage without https://": (h) => parsePlace({ endpoint: h, region: "r", bucket: "bucket" }).host,
  sentry: (h) => parseDsn(`https://key@${h}/1`).host,
};
const INSIDE = [
  "127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.1:8443", "2130706433", "0x7f000001", "0x7f.1", "0177.0.0.1", "127.1", "0", "127.0.0.1.", "１２７.0.0.1", "127。0。0。1",
  "[::1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[fd00::1]", "[fe80::1]", "[64:ff9b::7f00:1]",
  "localhost", "localhost.", "LOCALHOST..", "localhost:8443", "a.localhost", "db.internal", "db.internal.", "DB.Internal", "metadata.google.internal", "nas.local", "nas.lan", "router.home.arpa", "wiki.corp", "intranet", "wiki",
  "127.0.0.1.nip.io", "10-0-0-1.sslip.io.", "localtest.me", "x.lvh.me", "%6c%6f%63%61%6c%68%6f%73%74", "ｌocalhost",
];

describe("an address that leads inside", () => {
  it.each(Object.keys(FORMS))("%s: is refused, however it is written", (form) => {
    const taken = INSIDE.filter((host) => { try { FORMS[form](host); return true; } catch { return false; } });
    expect(taken).toEqual([]);
  });

  it.each(Object.keys(FORMS))("%s: takes one on the public internet, and sends to the host that is really named", (form) => {
    expect(FORMS[form]("logs.example.com")).toBe("logs.example.com");
    expect(FORMS[form]("localhost.example.com")).toBe("localhost.example.com");
    // What stands before an @ is a name, not the host. A Sentry address has its key there, and the last @ counts.
    for (const host of ["logs.example.com@10.0.0.1", "logs.example.com@localhost", "logs.example.com#@localhost", "logs.example.com\\@localhost"]) {
      let to = "refused";
      try { to = FORMS[form](host); } catch { /* refused */ }
      expect(["refused", "logs.example.com"], host).toContain(to);
    }
  });

  it("only https://, whatever the form", () => {
    for (const scheme of ["http", "ftp", "file", "ws", "javascript", "data"]) {
      const url = `${scheme}://logs.example.com`;
      for (const parse of [() => parseWebhookUrl(url), () => parseTarget("splunk", { url, token: "t" }), () => parsePlace({ endpoint: url, region: "r", bucket: "bucket" }), () => parseDsn(`${scheme}://key@logs.example.com/1`)]) expect(parse, url).toThrow();
    }
  });

  it("Azure: only Microsoft's own endpoint, not a name that has it inside", () => {
    const azure = (endpoint: string) => parseTarget("sentinel", { endpoint, tenant: "11111111-2222-3333-4444-555555555555", app_id: "11111111-2222-3333-4444-555555555555", secret: "s", rule_id: "dcr-1", stream: "Custom-A" }).host;
    expect(azure("https://x.eastus-1.ingest.monitor.azure.com")).toBe("x.eastus-1.ingest.monitor.azure.com");
    for (const bad of ["https://ingest.monitor.azure.com.example.com", "https://example.com/.ingest.monitor.azure.com", "https://example.com#.ingest.monitor.azure.com", "https://a@example.com?.ingest.monitor.azure.com", "https://xingest.monitor.azure.com"]) expect(() => azure(bad), bad).toThrow();
  });
});

describe("an answer that sends us elsewhere", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([301, 302, 303, 307, 308])("%i: is not followed, and counts as a failure", async (status) => {
    const asked: [string, string | undefined][] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { asked.push([new URL(url).host, init.redirect]); return new Response(null, { status, headers: { Location: "https://10.0.0.1/" } }); }));
    const event = { id: "1", at: new Date(0).toISOString() } as any;
    for (const [kind, body] of [["splunk", { url: "https://a.example.com", token: "t" }], ["elastic", { url: "https://a.example.com", api_key: "k", index: "logs" }], ["generic", { url: "https://a.example.com" }]] as const) {
      expect(await sendEvents(parseTarget(kind, body).target, [event])).toMatchObject({ code: "failed", status });
    }
    expect(await put(parsePlace({ endpoint: "a.example.com", region: "r", bucket: "bucket" }), { keyId: "k", secret: "s" }, "x.json", new Uint8Array(), "h")).toBe(status);
    expect((await sendEvent({ DB: {} } as any, parseDsn("https://key@a.example.com/1"), {})).status).toBe(status);
    expect(asked).toEqual(Array(5).fill(["a.example.com", "manual"]));
  });
});

describe("a sealed value", () => {
  let w: NotifyWorld;
  beforeEach(async () => { resetSettingsKeyCache(); w = await makeNotifyWorld(); vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 }))); });
  afterEach(async () => { vi.unstubAllGlobals(); await w.sqlite.close(); });

  it("opens only in the row and the column it was made for", async () => {
    const places = ["w1:url", "w2:url", "w1:signing_key", sealedAs("s1"), sealedAs("s2"), SEALED_AS];
    const sealed = await Promise.all(places.map((p) => seal(w.env, `for ${p}`, p)));
    for (const [i, value] of sealed.entries()) for (const [j, place] of places.entries()) {
      if (i === j) expect(await open(w.env, value, place)).toBe(`for ${place}`);
      else await expect(open(w.env, value, place), `${places[i]} in ${place}`).rejects.toThrow(/cannot be read/);
    }
  });

  it("opens only in the install it was made in", async () => {
    const value = await seal(w.env, "x", "w1:url");
    await saveSetting(w.env, "RESEND_API_KEY", "re_here", w.roots.ownerUserId);
    const row = (await w.rows(`SELECT ciphertext, iv, key_id FROM app_secrets WHERE name = 'RESEND_API_KEY'`))[0];
    resetSettingsKeyCache();
    const other = await makeNotifyWorld();
    await seal(other.env, "y", "w1:url");
    await expect(open(other.env, value, "w1:url")).rejects.toThrow(/cannot be read/);
    // Also when the other install's row says it was made with the key that is here.
    await saveSetting(other.env, "RESEND_API_KEY", "re_there", other.roots.ownerUserId);
    for (const keyId of [`'${row.key_id}'`, "key_id"]) {
      await other.run(`UPDATE app_secrets SET ciphertext = ?, iv = ?, key_id = ${keyId} WHERE name = 'RESEND_API_KEY'`, row.ciphertext, row.iv);
      expect(await getSettings(other.env, ["RESEND_API_KEY"])).toEqual({});
    }
    await other.sqlite.close();
  });

  it("a webhook with another one's address sends nothing, and a key saved under another name is no value", async () => {
    for (const [id, host] of [["w1", "one"], ["w2", "two"]]) {
      const s = await sealWebhook(w.env, id, { url: `https://${host}.example.com/in`, signingKey: `key-${id}` });
      await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES (?, 't', 'generic', ?, ?, ?, 'o', 1)`, id, s.url_sealed, s.url_hint, s.signing_key_sealed);
    }
    const send = async (id: string) => sendWebhook(w.env, (await loadWebhooks(w.env, "id", [id]))[0], { type: "test", teamId: "t", teamName: "T", url: "" } as any, "d");
    expect(await send("w1")).toEqual({ ok: true });
    for (const change of [`url_sealed = (SELECT url_sealed FROM team_webhooks WHERE id = 'w2')`, `url_sealed = signing_key_sealed`]) {
      await w.run(`UPDATE team_webhooks SET ${change} WHERE id = 'w1'`);
      expect(await send("w1")).toMatchObject({ ok: false, retry: false });
    }
    expect(fetch).toHaveBeenCalledTimes(1);

    // A secret put where the page shows the value: the issuer is shown, a client secret never.
    await saveSetting(w.env, "OIDC_CLIENT_SECRET", "the-client-secret", w.roots.ownerUserId);
    await saveSetting(w.env, "OIDC_ISSUER", "https://id.example.com", w.roots.ownerUserId);
    await w.run(`UPDATE app_secrets SET (ciphertext, iv) = (SELECT ciphertext, iv FROM app_secrets WHERE name = 'OIDC_CLIENT_SECRET') WHERE name = 'OIDC_ISSUER'`);
    const status = await settingStatus(w.env);
    expect(status.find((s) => s.name === "OIDC_ISSUER")).toMatchObject({ stale: true });
    expect(JSON.stringify(status)).not.toContain("the-client-secret");
  });
});
