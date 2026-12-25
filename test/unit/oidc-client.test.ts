import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, UnsecuredJWT } from "jose";
import { buildAuthorizeUrl, exchangeCode, OidcError, readOidcConfig, resetOidcDiscovery } from "../../src/oidc/client";
import { makeTestEnv } from "../helpers/make-env";
import { CLIENT_ID, CLIENT_SECRET, ISSUER, makeFakeOidc, OIDC_ENV, type FakeOidc } from "../helpers/fake-oidc";

const config = { issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
const attempt = { state: "state-1", nonce: "nonce-1", codeVerifier: "verifier-".repeat(6) };
const REDIRECT = "https://brain.example.test/sign-in/callback";
const ALICE = { sub: "alice-1", name: "Alice", email: "alice@example.test" };

let provider: FakeOidc;
let logged: ReturnType<typeof vi.spyOn>[];

beforeEach(async () => {
  provider = await makeFakeOidc();
  provider.install();
  logged = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function signIn(over: Partial<Parameters<typeof exchangeCode>[1]> = {}) {
  const back = provider.signIn(await buildAuthorizeUrl(config, attempt, REDIRECT), ALICE);
  return exchangeCode(config, {
    code: back.searchParams.get("code")!, codeVerifier: attempt.codeVerifier, nonce: attempt.nonce, redirectUri: REDIRECT, ...over,
  });
}

/** The code the failure carries, after checking it and the logs hold no secret. */
async function failure(run: () => Promise<unknown>): Promise<string> {
  const e = await run().then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(OidcError);
  const said = [String(e), (e as Error).stack, JSON.stringify(e), String((e as Error).cause), ...logged.flatMap((l) => l.mock.calls.flat().map(String))].join("\n");
  for (const secret of [CLIENT_SECRET, "provider-access-token", attempt.codeVerifier, "code-1", "eyJ"]) expect(said).not.toContain(secret);
  return (e as OidcError).code;
}

describe("readOidcConfig", () => {
  it("is off unless all three settings have a value", async () => {
    expect(await readOidcConfig(makeTestEnv())).toBeNull();
    for (const missing of Object.keys(OIDC_ENV)) {
      expect(await readOidcConfig(makeTestEnv(undefined, { ...OIDC_ENV, [missing]: undefined }))).toBeNull();
      expect(await readOidcConfig(makeTestEnv(undefined, { ...OIDC_ENV, [missing]: "  " }))).toBeNull();
    }
    expect(await readOidcConfig(makeTestEnv(undefined, OIDC_ENV))).toEqual(config);
  });
});

describe("buildAuthorizeUrl", () => {
  it("asks for a code with PKCE S256, state and nonce, and keeps the endpoint's own query", async () => {
    provider.metadata.authorization_endpoint = `${ISSUER}/authorize?tenant=a`;
    const url = new URL(await buildAuthorizeUrl(config, attempt, REDIRECT));
    const q = Object.fromEntries(url.searchParams);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    expect(q).toMatchObject({
      tenant: "a", response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT,
      state: "state-1", nonce: "nonce-1", code_challenge_method: "S256",
    });
    expect(q.scope.split(" ")).toContain("openid");
    expect(q.code_challenge).toMatch(/^[\w-]{43}$/);
    expect(url.href).not.toContain(attempt.codeVerifier);
    expect(url.href).not.toContain(CLIENT_SECRET);
  });
});

describe("exchangeCode", () => {
  it("returns the issuer and subject of a correct sign-in", async () => {
    expect(await signIn()).toEqual({ issuer: ISSUER, subject: "alice-1", name: "Alice", email: "alice@example.test" });
  });

  it("sends the secret in the body when that is the only way the provider lists", async () => {
    provider.metadata.token_endpoint_auth_methods_supported = ["client_secret_post"];
    expect((await signIn()).subject).toBe("alice-1");
    expect(new Headers(provider.requests.find((r) => r.url.endsWith("/token"))!.init!.headers).has("Authorization")).toBe(false);
  });

  const now = () => Math.floor(Date.now() / 1000);
  it.each<[string, (c: Record<string, unknown>) => Record<string, unknown>]>([
    ["wrong issuer", (c) => ({ ...c, iss: "https://other.example.test" })],
    ["wrong audience", (c) => ({ ...c, aud: "another-client" })],
    ["several audiences with no authorized party", (c) => ({ ...c, aud: [CLIENT_ID, "another-client"] })],
    ["issued to another party", (c) => ({ ...c, azp: "another-client" })],
    ["wrong nonce", (c) => ({ ...c, nonce: "nonce-2" })],
    ["no nonce", ({ nonce: _, ...c }) => c],
    ["expired past the allowed clock difference", (c) => ({ ...c, exp: now() - 90 })],
    ["no expiry", ({ exp: _, ...c }) => c],
    ["no subject", ({ sub: _, ...c }) => c],
    ["an empty subject", (c) => ({ ...c, sub: "" })],
  ])("refuses a token with %s", async (_name, change) => {
    provider.claims = change;
    expect(await failure(() => signIn())).toBe("invalid_response");
  });

  it("allows 60 seconds of clock difference", async () => {
    provider.claims = (c) => ({ ...c, exp: now() - 30 });
    expect((await signIn()).subject).toBe("alice-1");
  });

  it("refuses a token signed by another key, by the client secret, or not at all", async () => {
    const other = await provider.newKey();
    const forged: ((c: Record<string, unknown>) => Promise<string> | string)[] = [
      (c) => provider.sign(c, other.privateKey),
      (c) => new SignJWT(c).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(CLIENT_SECRET)),
      (c) => new UnsecuredJWT(c).encode(),
    ];
    for (const idToken of forged) {
      provider.idToken = idToken;
      expect(await failure(() => signIn())).toBe("invalid_response");
    }
  });

  it("refuses a symmetric key even when the provider publishes one", async () => {
    const k = btoa(CLIENT_SECRET).replace(/=+$/, "");
    provider.override["/keys"] = () => Response.json({ keys: [{ kty: "oct", k, kid: "shared", alg: "HS256" }] });
    provider.idToken = (c) => new SignJWT(c).setProtectedHeader({ alg: "HS256", kid: "shared" }).sign(new TextEncoder().encode(CLIENT_SECRET));
    expect(await failure(() => signIn())).toBe("invalid_response");
  });

  it("refuses a callback that names another provider, before the code is sent anywhere", async () => {
    expect(await failure(() => signIn({ iss: "https://other.example.test" }))).toBe("invalid_response");
    expect(provider.requests.some((r) => r.url.endsWith("/token"))).toBe(false);
    expect((await signIn({ iss: ISSUER })).subject).toBe("alice-1");
  });

  it("refuses a callback with no issuer when the provider says it always sends one", async () => {
    provider.metadata.authorization_response_iss_parameter_supported = true;
    expect(await failure(() => signIn())).toBe("invalid_response");
    expect((await signIn({ iss: ISSUER })).subject).toBe("alice-1");
  });

  it("refuses a discovery document that names another issuer", async () => {
    provider.metadata.issuer = "https://other.example.test";
    expect(await failure(() => buildAuthorizeUrl(config, attempt, REDIRECT))).toBe("invalid_response");
  });

  it("refuses http addresses, and never calls one", async () => {
    expect(await failure(() => buildAuthorizeUrl({ ...config, issuer: "http://id.example.test" }, attempt, REDIRECT))).toBe("invalid_response");
    expect(provider.requests).toHaveLength(0);
    for (const field of ["token_endpoint", "jwks_uri"]) {
      const url = await buildAuthorizeUrl(config, attempt, REDIRECT);
      const code = provider.signIn(url, ALICE).searchParams.get("code")!;
      const good = provider.metadata[field];
      provider.metadata[field] = String(good).replace("https:", "http:");
      resetOidcDiscovery();
      expect(await failure(() => exchangeCode(config, { code, codeVerifier: attempt.codeVerifier, nonce: attempt.nonce, redirectUri: REDIRECT }))).toBe("invalid_response");
      provider.metadata[field] = good;
      resetOidcDiscovery();
    }
    provider.metadata.authorization_endpoint = "http://id.example.test/authorize";
    expect(await failure(() => buildAuthorizeUrl(config, attempt, REDIRECT))).toBe("invalid_response");
    expect(provider.requests.every((r) => r.url.startsWith("https:"))).toBe(true);
  });

  it("does not follow a redirect, so the code and secret go only to the named address", async () => {
    provider.override["/token"] = () => new Response(null, { status: 307, headers: { Location: "https://other.example.test/token" } });
    expect(await failure(() => signIn())).toBe("invalid_response");
    expect(provider.requests.every((r) => r.init?.redirect === "manual")).toBe(true);
  });

  it.each(["/.well-known/openid-configuration", "/token", "/keys"])("reports %s answering 500 as the provider being unavailable", async (path) => {
    const url = await buildAuthorizeUrl(config, attempt, REDIRECT);
    const code = provider.signIn(url, ALICE).searchParams.get("code")!;
    resetOidcDiscovery();
    provider.override[path] = () => new Response("boom", { status: 500 });
    expect(await failure(() => exchangeCode(config, { code, codeVerifier: attempt.codeVerifier, nonce: attempt.nonce, redirectUri: REDIRECT }))).toBe("provider_unavailable");
  });

  it.each(["/.well-known/openid-configuration", "/token", "/keys"])("gives up on %s after 5 seconds", async (path) => {
    const url = await buildAuthorizeUrl(config, attempt, REDIRECT);
    const code = provider.signIn(url, ALICE).searchParams.get("code")!;
    resetOidcDiscovery();
    // The timers themselves are the platform's; what is ours is the limit, and passing the signal on.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const limits: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { limits.push(ms); return realTimeout(20); });
    provider.override[path] = (init) => new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    });
    expect(await failure(() => exchangeCode(config, { code, codeVerifier: attempt.codeVerifier, nonce: attempt.nonce, redirectUri: REDIRECT }))).toBe("provider_unavailable");
    expect(new Set(limits)).toEqual(new Set([5000]));
  });

  it("reports an answer that is not JSON, or has no ID token, as invalid", async () => {
    provider.override["/token"] = () => new Response("<html>");
    expect(await failure(() => signIn())).toBe("invalid_response");
    provider.override["/token"] = () => Response.json({ access_token: "provider-access-token" });
    expect(await failure(() => signIn())).toBe("invalid_response");
    provider.override["/token"] = () => Response.json(null);
    expect(await failure(() => signIn())).toBe("invalid_response");
  });

  it("reports a key set that stops halfway as the provider being unavailable", async () => {
    provider.override["/keys"] = () => new Response(new ReadableStream({ pull(c) { c.error(new DOMException("timed out", "TimeoutError")); } }));
    expect(await failure(() => signIn())).toBe("provider_unavailable");
    provider.override["/keys"] = () => new Response("<html>");
    expect(await failure(() => signIn())).toBe("invalid_response");
  });

  it("reads the discovery document once in 5 minutes, and never keeps a bad one", async () => {
    const reads = () => provider.requests.filter((r) => r.url.includes("/.well-known/")).length;
    provider.metadata.issuer = "https://other.example.test";
    await failure(() => buildAuthorizeUrl(config, attempt, REDIRECT));
    provider.metadata.issuer = ISSUER;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await signIn();
      await signIn();
      expect(reads()).toBe(2);
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
      await signIn();
      expect(reads()).toBe(3);
    } finally { vi.useRealTimers(); }
  });

  it("works right after the provider rotates its signing key", async () => {
    expect((await signIn()).subject).toBe("alice-1");
    await provider.rotateKey();
    expect((await signIn()).subject).toBe("alice-1");
  });
});
