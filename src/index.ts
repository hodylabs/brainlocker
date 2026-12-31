/**
 * Brain Locker — Cloudflare Worker
 * https://github.com/hodylabs/brainlocker
 */

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./env";
import { withFtsWriteGuard } from "./db/fts-write-guard";
import { INTEGRATION_SYNC_CRON, runScheduledIntegrationSync } from "./integrations/mirror";
import { deliverAfter } from "./siem/soon";
import { MAX_PUSH_FETCHES_PER_RUN, newPushBudget, pushDueItemsAllWorkspaces, PLATFORM_EXTERNAL_FETCH_BUDGET_PER_RUN } from "./push/send";
import { drainOutbox, readAhead, type DrainBudget } from "./notify/outbox";
import { leaving, runHourlyWork } from "./runtime/hourly";
import { renewLicense } from "./license/renew";
import { runNight } from "./runtime/night";
import { runInsightAccrual } from "./insight/candidates";
import { queueWeeklySummaries } from "./family/alerts";
import { nextInsightTeam, runWeeklyInsights } from "./insight/weekly";
import { INSIGHT_ACCRUAL_CRON, INSIGHT_TEAM_WEEKLY_CRON, INSIGHT_WEEKLY_CRON } from "./insight/schedule";
import { resolveConfig } from "./config";
import { guessedTooOften, rememberPlace, tooManyTries } from "./lib/guesses";
import { extractToken, grantOf, resolveIdentityFromToken } from "./lib/identity";
import { noteSign } from "./warnings/signs";
import { apiHandler } from "./mcp/handler";
import { registerApp } from "./oauth/register";
import { ensureOAuthNoExpiryMigration } from "./oauth/no-expiry-migration";
import { keepEarlierSpentCodes } from "./passkeys/setup";
import { defaultHandler } from "./routes";
import { classifyD1DailyLimitError, dailyLimitMcpResponse, dailyLimitRestResponse } from "./lib/daily-limit";
import { flushAiUseAfter } from "./lib/ai-budget";
import { DatabaseNotReadyError } from "./db/init";
import { json } from "./lib/http";
import { noteRefusal, refusedLately } from "./lib/refused-lately";
import { ScopeWriteError, ScopeReadError } from "./lib/scope";
import { SecretRefusedError } from "./secrets/detect";
import { SensitiveBlockedError, SensitiveWarningError, warnedLocker } from "./secrets/sensitive";
import { TeamAdminError } from "./lib/team-admin";
import { jobFailed, reportError, type JobName } from "./sentry/report";
import { routePattern } from "./sentry/route-pattern";

export type { Env } from "./env";

/**
 * Accept the static AUTH_TOKEN or a member token for Claude Desktop + mcp-remote
 * (no browser flow, no OAuth grant). `via: "token"` tells resolveClientLabel
 * (src/mcp/client-label.ts) this caller never held a grant, so it skips the
 * legacy grant lookup outright rather than spend two KV reads on an
 * unwrapToken call that can never succeed for this kind of token.
 *
 * Exported for direct unit testing: the real @cloudflare/workers-oauth-provider
 * only ever calls this through its own `fetch`, which needs a live KV-backed
 * provider this codebase's tests do not stand up.
 */
export async function resolveExternalToken({ token, request, env }: { token: string; request: Request; env: unknown }, resource: string) {
  const e = env as Env;
  // Counted once already where the fetch below read the same key. This is for one that only the library read.
  if (await guessedTooOften(request, e, token) || await refusedLately(request, token)) return null;
  const identity = await resolveIdentityFromToken(token, e);
  if (identity) await rememberPlace(request, e, identity);
  if (identity) return { props: { userId: identity.userId, via: "token" as const }, audience: resource };
  // An app's own access token that ran out has three parts, and is no attempt to sign in.
  // Nor is it remembered as refused: a new one can take a moment to reach every Cloudflare location.
  if (!grantOf(token)) {
    await noteSign(e, "failed_sign_ins");
    await noteRefusal(request, token);
  }
  return null;
}

/**
 * The address AI tools connect to, which every connection is bound to: a token for it opens nothing else. It is this
 * request's own hostname, because each deployment has its own, and it equals what 0.x of the library advertised at
 * /.well-known/oauth-protected-resource/mcp, so connections made then keep working. Cloudflare only routes hostnames
 * this Worker owns. Always https, as the library requires, except on a loopback host in local development.
 */
export function mcpResource(url: URL): string {
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);
  return `${loopback ? url.protocol : "https:"}//${url.host}/mcp`;
}

/** Local development, *.localhost included (the library above does not take that one). Decided by the address the Worker was reached at, which Cloudflare has already matched to a route, and never by a header. */
const isThisComputer = (url: URL) => /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(url.hostname);

/**
 * The answer to a request that came without encryption. A page is sent on to https. Everything else is refused and its
 * body left unread: what it carried has already crossed the network in the clear, so the sender has to notice.
 */
function insistOnHttps(req: Request, url: URL): Response {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json({ ok: false, error: "This address must start with https://. Nothing was read or saved. If you sent a key or a password, replace it: it was not encrypted on the way.", code: "https_only" }, 403);
  }
  const to = new URL(url);
  to.protocol = "https:";
  to.port = ""; // a port that speaks http does not speak https
  return new Response(null, { status: 301, headers: { Location: to.href } });
}

/** One year, for this host name only: the owner's domain can have other hosts on it that are not ours. public/_headers says the same for the files. */
const HSTS = "max-age=31536000";

const makeProvider = (resource: string) => new OAuthProvider({
  resourceMetadata: { resource },
  apiRoute: "/mcp",
  apiHandler,
  defaultHandler,
  authorizeEndpoint: "/oauth/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",
  resolveExternalToken: (input) => resolveExternalToken(input, resource),
  // Some Cursor versions still come back through cursor://, which 1.2 of the library stopped allowing by default. A code
  // sent there is useless without the S256 proof the library requires, and the consent page says an app is asking.
  allowPrivateUseRedirectUris: true,
  // Connections must not silently stop working (4.0.4). The library defaults
  // are a 90-day KV TTL on every dynamically registered client and an absolute
  // 30-day lifetime on every grant's refresh token (refreshing does not extend
  // it). Either one lapsing breaks the AI tool's connection with no warning.
  //
  // `undefined`, set explicitly, is the library's documented "never expires"
  // value for both (verified against 1.5.0's dist/oauth-provider.js, and in test/integration/oauth-client-expiry.test.ts: the
  // options are spread over the defaults, and a client/grant is written with no
  // KV expiration when the option is undefined). `0` is NOT equivalent: for
  // clientRegistrationTTL it would be passed to KV as expirationTtl: 0, which KV
  // rejects, and for refreshTokenTTL it disables refresh tokens entirely.
  //
  // Access tokens keep their 1-hour default. Records written before 4.0.4 are
  // rewritten without their expiry by src/oauth/no-expiry-migration.ts.
  // Revoking every connection stays available at POST /oauth/revoke-all.
  // An app that registers and is never approved does lapse: src/oauth/register.ts.
  clientRegistrationTTL: undefined,
  refreshTokenTTL: undefined,
});

/** One provider per address, kept for the isolate. A Worker has a handful of hostnames; the cap is for the odd one out. */
const providers = new Map<string, ReturnType<typeof makeProvider>>();
function providerFor(url: URL): ReturnType<typeof makeProvider> {
  const resource = mcpResource(url);
  let provider = providers.get(resource);
  if (!provider) {
    if (providers.size >= 16) providers.clear();
    providers.set(resource, provider = makeProvider(resource));
  }
  return provider;
}

const app = {
  fetch: async (incoming: Request, rawEnv: Env, ctx: ExecutionContext) => {
    // Some tools look for the metadata without the resource's path. 1.x serves it only with the path, so answer with that.
    const bare = new URL(incoming.url);
    const req = bare.pathname === "/.well-known/oauth-protected-resource" ? new Request(new URL(`${bare.pathname}/mcp`, bare), incoming) : incoming;
    // Every entries write in this Worker — capture, MCP remember/append/update/
    // forget, the dashboard, integration mirroring, import — goes through this
    // one env.DB, so guarding it here is the single choke point: a write that
    // fails because entries_fts is missing or broken repairs it and retries
    // once instead of 500ing (see src/db/fts-write-guard.ts).
    // A copy for this request: the sign-in library writes its helper into it once, and a shared one would keep the first
    // hostname's helper for every other hostname (providerFor).
    const env = { ...withFtsWriteGuard(rawEnv) };
    const url = new URL(req.url);
    const sendActivity = deliverAfter(env, ctx);
    const flushAiUse = flushAiUseAfter(env, ctx);
    try {
      // Every way that takes a key in the header, /mcp too, before anything looks at it. The form at /oauth/authorize asks for itself.
      if (await guessedTooOften(req, env, extractToken(req))) return tooManyTries();
      if (url.pathname === "/oauth/register" && req.method === "POST") {
        return await registerApp(req, env, (checked, to) => providerFor(url).fetch(checked, to as any, ctx));
      }
      return await providerFor(url).fetch(req, env as any, ctx);
    } catch (e) {
      // R3 (budget audit, MAJOR): once the account's daily D1 cap is spent, D1 hard-fails every
      // query — including identity resolution, which every authenticated route runs first — and
      // an uncaught throw here would otherwise reach the caller as Cloudflare's opaque error 1101
      // with no wording about the limit. Caught once, here, for every route including /mcp: the
      // MCP surface's own pre-dispatch identity check is itself a D1 read and fails the same way.
      const kind = classifyD1DailyLimitError(e);
      if (kind) return url.pathname === "/mcp" ? dailyLimitMcpResponse(kind) : dailyLimitRestResponse(kind);
      // A refused credential is a 422 on REST. On /mcp the SDK has already turned a thrown tool error into
      // readable text marked isError, and the Memory Explorer relies on that mark, so no tool catches it.
      if (e instanceof SecretRefusedError && url.pathname !== "/mcp") {
        return json({ ok: false, error: e.message, ...(e instanceof SensitiveBlockedError ? { code: e.code, kind: e.kind } : { code: "secret_refused" }) }, 422);
      }
      if (e instanceof SensitiveWarningError && url.pathname !== "/mcp") {
        return json({ ok: false, error: e.forPerson, code: "sensitive_warning", kind: e.kind, team: await warnedLocker(env, e) }, 409);
      }
      if (e instanceof TeamAdminError && url.pathname !== "/mcp") return json({ ok: false, error: e.message, ...(e.code && { code: e.code }) }, e.status);
      // Map a typed scope refusal (write or read) to a 400 for REST only; a plain Error still rethrows.
      if ((e instanceof ScopeWriteError || e instanceof ScopeReadError) && url.pathname !== "/mcp") {
        // 403 is a team that limits who adds to it; the code tells the dashboard apart from the author lock.
        const code = e.code ?? (e.status === 403 ? "team_restricted" : undefined);
        return json({ ok: false, error: e.message, ...(code ? { code } : {}) }, e.status);
      }
      reportError(env, ctx, e, () => routePattern(req));
      // Nobody could be signed in, so nothing was read or written. The next request does the pass again.
      if (e instanceof DatabaseNotReadyError) {
        console.error("Request refused, the database is not ready:", e);
        const res = json({ ok: false, code: "database_not_ready", error: "The database is not ready yet, so nothing was loaded or saved. Try again in a moment." }, 503);
        res.headers.set("Retry-After", "10");
        return res;
      }
      throw e;
    } finally {
      // One-time, self-limiting rescue of OAuth records written with an expiry
      // before 4.0.4. Off the response path; after the first completed run each
      // isolate pays one KV read, then nothing (see the module comment).
      //
      // Started in `finally`, after this request's own response is computed: if
      // this request is a token refresh, its grant write has already landed, so
      // the pass can't read the grant before the refresh and write it back after.
      //
      // Run from fetch only, not scheduled(): every connection worth rescuing
      // reaches the Worker here (its token refreshes and /mcp calls), and the
      // cron's subrequest budget is locked by test/integration/*budget* tests.
      ctx.waitUntil(ensureOAuthNoExpiryMigration(env));
      ctx.waitUntil(keepEarlierSpentCodes(env));
      // Last, so the AI use of everything above is counted. No AI use, no statement.
      flushAiUse();
      // The activity log to a SIEM, when this request wrote to it and a stream is on. No event, no statement.
      sendActivity();
    }
  },
  scheduled: async (event: ScheduledEvent, rawEnv: Env, ctx: ExecutionContext) => {
    // A copy for this run, as in fetch: work in progress is shared by env object (src/runtime/in-request.ts), and rawEnv is every run's.
    const env = { ...withFtsWriteGuard(rawEnv) };
    // The jobs are independent, and each begins by awaiting the shared schema init. One
    // of them failing — including on that init — must not take the others down or surface
    // as an unhandled rejection inside waitUntil.
    // `Promise<unknown>` rather than `Promise<void>`: runInsightAccrual returns
    // a summary (seeds examined) for POST /insights/accrue to report, and this
    // scheduled path fires the same promise but never reads that value.
    const flushAiUse = flushAiUseAfter(env, ctx);
    const job = (name: JobName, run: Promise<unknown>) => {
      ctx.waitUntil(run.catch((e) => jobFailed(env, ctx, name, e)));
      // Waits for the run and for whatever it hands to waitUntil, then writes the AI use once.
      flushAiUse();
    };

    // Two schedules, two budgets (#290). The free plan's real subrequest ceiling is
    // 1,000 D1/KV/Vectorize calls and 50 external fetch()es per invocation, but every
    // invocation still gets only 10 ms of CPU, and this codebase keeps a much tighter
    // self-imposed D1 budget (~50 statements) for cost discipline; the maintenance jobs
    // below already spend 30 of those, so the mirror sync gets its own invocation rather
    // than the remainder of this one. Routing on the cron string is what makes that
    // real — without the branch both triggers would run everything and the split would
    // cost CPU and D1-cost budget instead of buying it.
    if (event.cron === INTEGRATION_SYNC_CRON) {
      job("integration sync", (async () => {
        // Read once for the whole run: the sync's writes and the push pass over every workspace take it,
        // instead of each resolving its own (a KV read apiece).
        const cfg = await resolveConfig(env);
        // FX3 finding 3: the sync and push are the only two fetchers this invocation ever runs,
        // and they share the platform's real 50-external-fetch ceiling, not one each. Counting
        // real fetch() calls made during the sync (rather than trusting any budget it tracks
        // itself) works regardless of which provider ran or how it accounts for its own calls.
        let syncFetches = 0;
        const realFetch = globalThis.fetch;
        globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
          syncFetches++;
          return realFetch(...args);
        }) as typeof fetch;
        // Says what is on, what has to be kept for it and whether a night waits to be gone on with. The drain reads again if this fails, and reports it.
        const rest: DrainBudget = { fetchesLeft: 0 };
        await readAhead(env, rest).catch(() => {});
        // In every second hour the night goes first: on the free plan, with much switched on, a run is often ended before the end, where it stands in the others.
        if (rest.night && new Date().getUTCHours() % 2) {
          // It needs no outside requests of its own; one is for the report of an error, which can leave after the count below has ended.
          syncFetches++;
          await runNight(env, ctx, rest.night).catch((e) => {
            jobFailed(env, ctx, "nightly maintenance", e);
            syncFetches++;
          });
          rest.night = undefined;
        }
        try {
          await runScheduledIntegrationSync(env, cfg);
        } catch (e) {
          jobFailed(env, ctx, "integration sync", e);
          // The report is an outside request too. Here and below, what runs next gets one fewer.
          syncFetches++;
        } finally {
          globalThis.fetch = realFetch;
        }
        // Own try/catch, run after the sync regardless of whether it
        // succeeded: due items reaching a subscribed device must not depend
        // on the mirror sync's health, and a slow or failing sync must not
        // delay notifications past the hour they were due.
        const fetchesLeft = Math.max(0, PLATFORM_EXTERNAL_FETCH_BUDGET_PER_RUN - syncFetches);
        // What comes after push keeps a few of them when it has something to do, or a sync and push that are busy every hour would leave it none for days.
        rest.fetchesLeft = fetchesLeft;
        const { notices = 0, streams = 0, backup = 0 } = rest.kept ?? {};
        const forPush = Math.max(0, Math.min(MAX_PUSH_FETCHES_PER_RUN, fetchesLeft - notices - streams - backup));
        const pushBudget = newPushBudget(forPush);
        try {
          await pushDueItemsAllWorkspaces(env, cfg, pushBudget);
        } catch (e) {
          jobFailed(env, ctx, "push due items", e);
          pushBudget.fetchesLeft--;
        }
        // Notices take what the two above left of the same 50. An empty queue costs one read.
        rest.fetchesLeft -= forPush - pushBudget.fetchesLeft;
        try {
          await leaving(rest, streams + backup, () => drainOutbox(env, rest));
        } catch (e) {
          jobFailed(env, ctx, "notification retry", e);
          rest.fetchesLeft--;
        }
        await runHourlyWork(env, ctx, cfg, rest);
      })());
      return;
    }

    // Both insight schedules get their own invocation, and therefore their own
    // D1 and CPU budget. They must be routed explicitly: the fallthrough below
    // is maintenance, so without these each new trigger would run compression,
    // the graph pass and staleness a second and third time every day.
    //
    // Accrual and the PERSONAL weekly pass stay whole-corpus: they are already
    // budget-managed on their own invocations (#290), and cross-workspace
    // candidate pairs were handled in P1a, so a maintenance-style rotation
    // slice would only stretch coverage over K nights without buying headroom.
    //
    // The TEAM pass below is the one exception, and it is not that kind of
    // slice. It does not exist to save budget: it is the same pass given one
    // company workspace so the shared layer stops competing with every member's
    // personal pairs for the same ten-candidate slate and the same three write
    // slots (spec 4.5). The teams take turns week by week (nextInsightTeam), by
    // the calendar week rather than a stored position. One implementation, two
    // invocations — see runWeeklyInsights's own note.
    if (event.cron === INSIGHT_ACCRUAL_CRON) {
      job("insight accrual", runInsightAccrual(env, ctx));
      return;
    }
    if (event.cron === INSIGHT_WEEKLY_CRON) {
      job("weekly insights", runWeeklyInsights(env, ctx));
      job("family summary", queueWeeklySummaries(env));
      return;
    }

    // The team pass. Gated on config rather than on "is this a team brain",
    // because a brain can have a company workspace and still not want its
    // shared memory reasoned over. With no company team nextInsightTeam returns
    // null and the job stops: it must never reach runWeeklyInsights with an empty
    // list, which means "no restriction" and would reason over the whole corpus.
    //
    // Each run serves ONE team, chosen by the week number so the teams take turns
    // and a busy one cannot keep the write slots from the others (nextInsightTeam).
    // Nothing is stored, so a failing run cannot hold the turn: next week's team
    // is simply the next one. A single team runs exactly as it always did.
    if (event.cron === INSIGHT_TEAM_WEEKLY_CRON) {
      job("team insights", (async () => {
        const cfg = await resolveConfig(env);
        if (cfg.TEAM_INSIGHTS !== "on") return;
        const team = await nextInsightTeam(env, Date.now());
        if (!team) return;
        await runWeeklyInsights(env, ctx, { onlyWorkspaceIds: [team] });
      })());
      return;
    }

    // Anything else runs maintenance: the nightly cron, and any invocation whose cron we
    // do not recognise (a hand-fired trigger, or a schedule added to wrangler.jsonc and
    // not yet routed here). Maintenance is the safe default — skipping it degrades recall
    // quality silently, whereas a skipped mirror sync is picked up on the next hour.
    //
    // One workspace slice per night (v3 Team Edition), part by part: src/runtime/night.ts.
    job("nightly maintenance", runNight(env, ctx));
    // Apart from its parts: an hourly run goes on with those, and may have no outside request left. When it is off it is one read.
    job("license renewal", renewLicense(env));
  },
};

export default {
  // Before anything else looks at the request: no routing, sign-in, body or database.
  fetch: async (req: Request, env: Env, ctx: ExecutionContext): Promise<Response> => {
    const url = new URL(req.url);
    if (isThisComputer(url)) return app.fetch(req, env, ctx);
    if (url.protocol === "http:") return insistOnHttps(req, url);
    const res = await app.fetch(req, env, ctx);
    const out = new Response(res.body, res); // the headers of some answers cannot be changed
    out.headers.set("Strict-Transport-Security", HSTS);
    return out;
  },
  scheduled: app.scheduled,
};
