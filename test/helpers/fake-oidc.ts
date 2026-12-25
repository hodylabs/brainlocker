import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { vi } from "vitest";
import { resetOidcDiscovery } from "../../src/oidc/client";

/**
 * An identity provider with its own signing key, answering through a stubbed global fetch. It
 * enforces what a real one does at the token endpoint (known code, matching redirect address,
 * PKCE, client secret), so a flow that skips one of those fails here too.
 */
export const ISSUER = "https://id.example.test";
export const CLIENT_ID = "brain-client";
export const CLIENT_SECRET = "client-secret-value-long-enough-to-sign-with";
export const OIDC_ENV = { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: CLIENT_SECRET };

/** Google as its discovery document describes it: the parts are on different hosts, and the callback names the issuer. */
export const GOOGLE_ENV = { GOOGLE_CLIENT_ID: "google-client", GOOGLE_CLIENT_SECRET: "google-secret-value-long-enough-to-sign-with" };
export const makeFakeGoogle = () => makeFakeOidc({
  issuer: "https://accounts.google.com", clientId: GOOGLE_ENV.GOOGLE_CLIENT_ID, clientSecret: GOOGLE_ENV.GOOGLE_CLIENT_SECRET,
  metadata: {
    authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth", token_endpoint: "https://oauth2.googleapis.com/token",
    jwks_uri: "https://www.googleapis.com/oauth2/v3/certs", authorization_response_iss_parameter_supported: true,
  },
});
export const isGoogle = (input: RequestInfo | URL) => /(^|\.)google(apis)?\.com$/.test(new URL(input instanceof Request ? input.url : String(input)).hostname);

export interface Person { sub: string; name?: string; email?: string }
interface Issued { person: Person; nonce: string; challenge: string; redirectUri: string }
type Handler = (init: RequestInit | undefined) => Response | Promise<Response>;

const b64url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function makeFakeOidc({ issuer = ISSUER, clientId = CLIENT_ID, clientSecret = CLIENT_SECRET, metadata = {} as Record<string, unknown> } = {}) {
  let kid = 0;
  const newKey = async () => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const id = `key-${++kid}`;
    return { privateKey: pair.privateKey, jwk: { ...(await exportJWK(pair.publicKey)), kid: id, alg: "RS256", use: "sig" } as JWK };
  };
  let key = await newKey();
  const codes = new Map<string, Issued>();
  const requests: { url: string; init?: RequestInit }[] = [];
  let count = 0;

  const fake = {
    requests,
    metadata: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      jwks_uri: `${issuer}/keys`,
      ...metadata,
    } as Record<string, unknown>,
    /** Replace one endpoint's answer, by path. */
    override: {} as Record<string, Handler | undefined>,
    /** Change the claims before signing. */
    claims: (c: Record<string, unknown>): Record<string, unknown> => c,
    /** Replace the whole ID token. */
    idToken: null as null | ((claims: Record<string, unknown>) => Promise<string> | string),
    /** A real provider takes a code once. False stands in for one that does not. */
    codesWorkOnce: true,
    rotateKey: async () => { key = await newKey(); },
    sign: (claims: Record<string, unknown>, privateKey: CryptoKey = key.privateKey) =>
      new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: key.jwk.kid }).sign(privateKey),
    newKey,
    lastAuthorize: "",
    /** The person signs in at the authorize address; returns where the provider sends the browser. */
    signIn(authorizeUrl: string, person: Person): URL {
      fake.lastAuthorize = authorizeUrl;
      const at = new URL(authorizeUrl);
      const q = at.searchParams;
      const code = `code-${++count}`;
      codes.set(code, { person, nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirectUri: q.get("redirect_uri")! });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state")!);
      if (metadata.authorization_response_iss_parameter_supported) back.searchParams.set("iss", issuer);
      return back;
    },
    async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
      requests.push({ url: url.href, init });
      const custom = fake.override[url.pathname];
      if (custom) return custom(init);
      if (url.pathname === "/.well-known/openid-configuration") return Response.json(fake.metadata);
      if (url.pathname === "/keys" || url.pathname === "/oauth2/v3/certs") return Response.json({ keys: [key.jwk] });
      if (url.pathname === "/token") return fake.token(init);
      return new Response("no such page", { status: 404 });
    },
    async token(init?: RequestInit): Promise<Response> {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const issued = codes.get(form.get("code") ?? "");
      if (fake.codesWorkOnce) codes.delete(form.get("code") ?? "");
      const basic = new Headers(init?.headers).get("Authorization") === `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
      const post = form.get("client_id") === clientId && form.get("client_secret") === clientSecret;
      const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(form.get("code_verifier") ?? "")));
      if (!issued || issued.redirectUri !== form.get("redirect_uri") || issued.challenge !== challenge || !(basic || post)) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = fake.claims({
        iss: issuer, aud: clientId, iat: now, exp: now + 300, nonce: issued.nonce, ...issued.person,
      });
      const id_token = fake.idToken ? await fake.idToken(claims) : await fake.sign(claims);
      return Response.json({ access_token: "provider-access-token", token_type: "Bearer", id_token });
    },
    install() { resetOidcDiscovery(); vi.stubGlobal("fetch", vi.fn(fake.fetch)); },
  };
  return fake;
}
export type FakeOidc = Awaited<ReturnType<typeof makeFakeOidc>>;
