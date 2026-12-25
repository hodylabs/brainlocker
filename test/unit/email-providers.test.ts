/** What each email provider is sent and how its answers are read: src/notify/email.ts. Every send is faked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noticeEmail, sendEmail } from "../../src/notify/email";
import { DEFAULTS, resolveConfig, writeOverrides, type Config } from "../../src/config";
import type { Notice } from "../../src/notify/types";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import type { Env } from "../../src/env";

const RESEND = "re_SECRETSECRET";
const SMTP2GO = "api-SECRETSECRET";
const message = { to: "dana@example.com", subject: "Hello\r\nBcc: evil@example.com", text: "plain", html: "<p>rich</p>", id: "row-1" };
const config = (provider: string, from = "Brain Locker <brain@example.com>") => ({ ...DEFAULTS, EMAIL_PROVIDER: provider, EMAIL_FROM: from }) as Config;

let env: Env;
let fetchSpy: ReturnType<typeof vi.fn>;
const answer = (status: number, body: unknown) =>
  fetchSpy.mockImplementation(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const sent = () => ({ url: fetchSpy.mock.calls[0][0], init: fetchSpy.mock.calls[0][1], body: JSON.parse(fetchSpy.mock.calls[0][1].body) });

beforeEach(() => {
  env = makeTestEnv(undefined, { OAUTH_KV: makeMemoryKV(), RESEND_API_KEY: RESEND, SMTP2GO_API_KEY: SMTP2GO });
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("Resend", () => {
  it("sends this exact request, with an idempotency key made from the row and the message", async () => {
    answer(200, { id: "49a3999c" });
    expect(await sendEmail(env, config("resend"), message)).toEqual({ ok: true });
    const { url, init, body } = sent();
    expect(url).toBe("https://api.resend.com/emails");
    expect(init).toMatchObject({ method: "POST", redirect: "manual", signal: expect.any(AbortSignal) });
    expect(init.headers).toEqual({ "Content-Type": "application/json", "User-Agent": "brainlocker", Authorization: `Bearer ${RESEND}`, "Idempotency-Key": expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(body).toEqual({ from: "Brain Locker <brain@example.com>", to: ["dana@example.com"], subject: "Hello Bcc: evil@example.com", text: "plain", html: "<p>rich</p>" });
  });

  it("keeps the key while the message is the same, and makes a new one when the sender or the address changed", async () => {
    answer(200, { id: "x" });
    for (const [from, to] of [["a@example.com", "d@example.com"], ["a@example.com", "d@example.com"], ["b@example.com", "d@example.com"], ["a@example.com", "e@example.com"]]) {
      await sendEmail(env, config("resend", from), { ...message, to });
    }
    const keys = fetchSpy.mock.calls.map(([, init]) => init.headers["Idempotency-Key"]);
    expect(keys[1]).toBe(keys[0]);
    expect(new Set(keys).size).toBe(3);
  });

  it.each([
    [429, { name: "rate_limit_exceeded" }, true, "Resend: rate_limit_exceeded (HTTP 429)"],
    [500, { name: "application_error" }, true, "Resend: application_error (HTTP 500)"],
    [409, { name: "concurrent_idempotent_requests" }, true, "Resend: concurrent_idempotent_requests (HTTP 409)"],
    [409, { name: "invalid_idempotent_request" }, false, "Resend: invalid_idempotent_request (HTTP 409)"],
    [403, { name: "validation_error", message: `key ${RESEND}` }, false, "Resend: validation_error (HTTP 403)"],
    [401, { name: RESEND }, false, "Resend: HTTP 401"],
    [400, "not json", false, "Resend: HTTP 400"],
    [302, "", false, "Resend: HTTP 302"],
    [200, { name: "validation_error" }, false, "Resend: validation_error (HTTP 200)"],
    [200, "", true, "Resend: HTTP 200"],
  ])("%i %j: retry %s", async (status, body, retry, error) => {
    answer(status, body);
    expect(await sendEmail(env, config("resend"), message)).toEqual({ ok: false, retry, error });
  });
});

describe("SMTP2GO", () => {
  it("sends this exact request, asking for the result rather than a fast acceptance", async () => {
    answer(200, { request_id: "r", data: { succeeded: 1, failed: 0, failures: [], email_id: "e" } });
    expect(await sendEmail(env, config("smtp2go"), message)).toEqual({ ok: true });
    const { url, init, body } = sent();
    expect(url).toBe("https://api.smtp2go.com/v3/email/send");
    expect(init.headers).toEqual({ "Content-Type": "application/json", "User-Agent": "brainlocker", "X-Smtp2go-Api-Key": SMTP2GO });
    expect(body).toEqual({
      sender: "Brain Locker <brain@example.com>", to: ["dana@example.com"], subject: "Hello Bcc: evil@example.com",
      text_body: "plain", html_body: "<p>rich</p>", fastaccept: false,
    });
  });

  it.each([
    [200, { data: { succeeded: 0, failed: 1, failures: ["dana@example.com rejected"] } }, false, "SMTP2GO did not accept the message"],
    [200, { data: { error: "bad", error_code: "E_ApiResponseCodes.API_EXCEPTION" } }, false, "SMTP2GO: E_ApiResponseCodes.API_EXCEPTION (HTTP 200)"],
    [200, "not json", false, "SMTP2GO did not accept the message"],
    [400, { data: { error: `key ${SMTP2GO}`, error_code: "E_ApiResponseCodes.ENDPOINT_PERMISSION_DENIED" } }, false, "SMTP2GO: E_ApiResponseCodes.ENDPOINT_PERMISSION_DENIED (HTTP 400)"],
    [401, { data: { error_code: SMTP2GO } }, false, "SMTP2GO: HTTP 401"],
    [429, {}, true, "SMTP2GO: HTTP 429"],
    [503, "", true, "SMTP2GO: HTTP 503"],
  ])("%i %j: retry %s", async (status, body, retry, error) => {
    answer(status, body);
    expect(await sendEmail(env, config("smtp2go"), message)).toEqual({ ok: false, retry, error });
  });
});

describe("Cloudflare", () => {
  const fail = (code: string | undefined, text = `to ${message.to}`) => Object.assign(new Error(text), code ? { code } : {});

  it("sends this exact message through the binding, and makes no outside request", async () => {
    const send = vi.fn(async () => ({ messageId: "m" }));
    env.EMAIL = { send } as unknown as SendEmail;
    expect(await sendEmail(env, config("cloudflare"), message)).toEqual({ ok: true });
    expect(send).toHaveBeenCalledWith({
      from: { name: "Brain Locker", email: "brain@example.com" }, to: "dana@example.com", subject: "Hello Bcc: evil@example.com", text: "plain", html: "<p>rich</p>",
    });
    await sendEmail(env, config("cloudflare", "brain@example.com"), message);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ from: "brain@example.com" }));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["E_RATE_LIMIT_EXCEEDED", true], ["E_DAILY_LIMIT_EXCEEDED", true], ["E_INTERNAL_SERVER_ERROR", true], ["E_EMAIL_SENDING_NOT_READY", true],
    ["E_RECIPIENT_PLAN_RESTRICTED", false], ["E_SENDER_DOMAIN_NOT_AVAILABLE", false], ["E_RECIPIENT_SUPPRESSED", false], ["E_DELIVERY_FAILED", false],
  ])("%s: retry %s", async (code, retry) => {
    env.EMAIL = { send: vi.fn().mockRejectedValue(fail(code)) } as unknown as SendEmail;
    expect(await sendEmail(env, config("cloudflare"), message)).toEqual({ ok: false, retry, error: `Cloudflare: ${code}` });
  });

  it("keeps an unexpected error's text out, and tries again unless the call itself was wrong", async () => {
    env.EMAIL = { send: vi.fn().mockRejectedValueOnce(fail(undefined)).mockRejectedValueOnce(fail(message.to)).mockRejectedValueOnce(new TypeError(message.to)) } as unknown as SendEmail;
    const unknown = { ok: false, retry: true, error: "Cloudflare: No answer" };
    expect(await sendEmail(env, config("cloudflare"), message)).toEqual(unknown);
    expect(await sendEmail(env, config("cloudflare"), message)).toEqual(unknown);
    expect(await sendEmail(env, config("cloudflare"), message)).toEqual({ ok: false, retry: false, error: "Cloudflare refused the message" });
  });

  it("stops waiting after 5 seconds", async () => {
    vi.useFakeTimers();
    env.EMAIL = { send: () => new Promise(() => {}) } as unknown as SendEmail;
    const result = sendEmail(env, config("cloudflare"), message);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await result).toEqual({ ok: false, retry: true, error: "Cloudflare: No answer" });
    vi.useRealTimers();
  });

  it("says when the binding is missing", async () => {
    expect(await sendEmail(env, config("cloudflare"), message)).toEqual({ ok: false, retry: false, error: "The EMAIL binding is missing" });
  });

  it("can be chosen in the settings", async () => {
    expect(await writeOverrides(env, { EMAIL_PROVIDER: "cloudflare" })).toEqual({ ok: true });
  });
});

describe("what is never sent", () => {
  it("no answer is tried again and never moves to the other provider", async () => {
    fetchSpy.mockRejectedValue(new TypeError(`failed with ${RESEND}`));
    expect(await sendEmail(env, config("resend"), message)).toEqual({ ok: false, retry: true, error: "Resend: No answer" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("a missing key is named and nothing is sent", async () => {
    for (const [provider, key] of [["resend", "RESEND_API_KEY"], ["smtp2go", "SMTP2GO_API_KEY"]] as const) {
      const without = { ...env, [key]: undefined };
      expect(await sendEmail(without, config(provider), message)).toEqual({ ok: false, retry: false, error: `The ${key} secret is missing` });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("nothing goes out when email is off, or the sender or recipient is not an address", async () => {
    expect(await sendEmail(env, config("off"), message)).toMatchObject({ ok: false, retry: false });
    expect(await sendEmail(env, config("resend", ""), message)).toMatchObject({ ok: false, retry: false, error: "The sender address is not set" });
    for (const to of ["", "nope", "a@example.com, b@example.com", "a@example.com\r\nBcc: b@example.com"]) {
      expect(await sendEmail(env, config("resend"), { ...message, to })).toMatchObject({ ok: false, retry: false });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("the message for a notice", () => {
  const nasty = `<img src=x onerror=1> & "Dana"\r\nBcc: evil@example.com`;
  it("escapes names in HTML, keeps them plain in text, and puts no line break in the subject", () => {
    const notice: Notice = { type: "approval_waiting", teamId: "t", teamName: nasty, count: 1, requesterName: nasty, url: "https://brain.example/?a=1&b=2" };
    const email = noticeEmail(notice);
    expect(email.html).toContain("&lt;img src=x onerror=1&gt; &amp; &quot;Dana&quot; Bcc: evil@example.\u2060com");
    expect(email.html).toContain('<a href="https://brain.example/?a=1&amp;b=2">');
    expect(email.html).not.toContain("<img");
    expect(email.text).toContain('A memory from <img src=x onerror=1> & "Dana" Bcc: evil@example.\u2060com is waiting');
    expect(email.text).toContain("\n\nhttps://brain.example/?a=1&b=2\n\nYou can turn these emails off");
    expect(email.subject).not.toMatch(/[\r\n]/);
  });
  it("cuts a long name in the subject, and only there", () => {
    const teamName = "The people who look after the garden, the shed and the old greenhouse";
    const email = noticeEmail({ type: "approval_waiting", teamId: "t", teamName, count: 1, requesterName: "Dana", url: "" });
    expect(email.subject).toBe("Waiting for approval in The people who look after the garden, t\u2026");
    expect(email.text).toContain(teamName);
  });
  it("has no link when the dashboard address is not known", () => {
    expect(noticeEmail({ type: "approval_result", teamId: "t", requestId: "r", teamName: "Platform", result: "approved", url: "" })).toEqual({
      subject: "Your memory was approved for Platform", text: expect.stringMatching(/^Your memory was approved for Platform\.\n\nYou can turn these emails off [^\n]+$/),
      html: expect.stringMatching(/^<p>Your memory was approved for Platform\.<\/p><p>You can turn these emails off [^<]+<\/p>$/),
    });
  });
});

describe("the settings", () => {
  it("are off and empty until set", () => {
    expect(DEFAULTS.EMAIL_PROVIDER).toBe("off");
    expect(DEFAULTS.EMAIL_FROM).toBe("");
  });

  it("accept known providers and one sender, and read a bad stored value as off", async () => {
    expect(await writeOverrides(env, { EMAIL_PROVIDER: "smtp2go", EMAIL_FROM: "Brain <brain@example.com>" })).toEqual({ ok: true });
    expect(await resolveConfig(env)).toMatchObject({ EMAIL_PROVIDER: "smtp2go", EMAIL_FROM: "Brain <brain@example.com>" });
    expect(await writeOverrides(env, { EMAIL_FROM: "" })).toEqual({ ok: true });
    expect(await writeOverrides(env, { EMAIL_PROVIDER: "sendmail" })).toMatchObject({ ok: false });
    for (const EMAIL_FROM of ["brain", "a@example.com, b@example.com", "Brain\r\nBcc: x@example.com <brain@example.com>", "<brain@example.com"]) {
      expect(await writeOverrides(env, { EMAIL_FROM })).toMatchObject({ ok: false });
    }
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "sendmail", EMAIL_FROM: "junk" }));
    expect(await resolveConfig(env)).toMatchObject({ EMAIL_PROVIDER: "off", EMAIL_FROM: "" });
  });
});
