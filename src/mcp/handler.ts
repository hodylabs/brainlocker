import { createLegacyMcpHandler } from "agents/mcp";
import { applyAppRule } from "../app-rules/check";
import { READING_TOOLS } from "../app-rules/tools";
import type { Env } from "../env";
import { extractToken, grantOf, requireIdentityForMcp } from "../lib/identity";
import { refuseDisconnected } from "../oauth/connected-apps";
import { refuseBySignInPolicy, signInAgain, type ApprovalProps } from "../oauth/policy";
import { ensureDbReady } from "../runtime/state";
import { buildMcpServer } from "./server";
import type { McpClientProps } from "./client-label";
import { isMcpToolsListRequest, sanitizeToolsListResponse } from "./sanitize";
import { rewriteDailyLimitToolErrors } from "./daily-limit-response";

type McpExecutionContext = ExecutionContext & { props?: ApprovalProps & McpClientProps; auth?: { token?: string } };

export function createApiHandler() {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      await ensureDbReady(ctx, env);
      const props = (ctx as McpExecutionContext).props;
      // R3 (budget audit, MAJOR): identity resolution is itself a D1 read, so a spent daily D1
      // cap throws HERE, before any tool runs. Left to propagate, it reaches the caller through
      // src/index.ts's top-level catch (the "top-level fetch handler" for both REST and MCP).
      // A plain token that was good a moment ago is no grant: it is looked up again, never taken by the user ID it had.
      const userId = props?.via === "token" ? undefined : props?.userId;
      // The token as the library read it: it also takes a "bearer" that extractToken does not, and that must not hide which connection this is.
      const grant = userId === undefined ? "" : grantOf((ctx as McpExecutionContext).auth?.token ?? extractToken(request));
      // Not knowing which one it is, nobody can say it was not disconnected.
      if (userId !== undefined && !grant) return signInAgain(request, "This connection could not be read. Connect the app again.");
      const auth = await requireIdentityForMcp(request, env, userId, props?.linkedAt, props?.approvedBy, props?.tokenHash, props?.passkeyId, Number(props?.signedInAt) || 0, grant, props?.emailAt);
      if (auth instanceof Response) return (grant && (await refuseDisconnected(request, env, grant))) || auth;
      // Before the app rule, which leaves a connection as it is: one the sign-in policy refuses ends, also while its app is blocked.
      const refused = await refuseBySignInPolicy(request, env, auth, props, grant);
      if (refused) return refused;
      const ruled = await applyAppRule(env, ctx, auth, { app: props?.app, grant });
      if (ruled instanceof Response) return ruled;
      // BE-5: ctx.props carries the OAuth grant's own clientName (or via:"token"
      // for a static bearer, src/index.ts's resolveExternalToken), read once here
      // per request and handed to every write tool through resolveClientLabel.
      const clientProps: McpClientProps | undefined = props
        ? { clientId: props.clientId, clientName: props.clientName, via: props.via }
        : undefined;
      const server = buildMcpServer(env, ctx, auth, clientProps, extractToken(request), ruled.readOnly);
      const isToolsList = await isMcpToolsListRequest(request);
      const response = await createLegacyMcpHandler(server)(request, env, ctx);
      // Only a POST carries a JSON-RPC message whose response body ends. A GET opens the
      // standalone server-to-client SSE stream, which stays open indefinitely, so buffering it
      // below (rewriteDailyLimitToolErrors reads the whole SSE body) would hang this request
      // forever. Neither rewrite applies to it anyway: no tool result or tools/list rides on it.
      if (request.method !== "POST") return response;
      // R3 continued: a D1 cap hit INSIDE a tool call never reaches the block above — the SDK's
      // own dispatch already caught it and turned it into a normal-looking CallToolResult whose
      // text is the raw D1 error ("D1_ERROR: ... daily row read/write limit ..."), see
      // node_modules/@modelcontextprotocol/sdk .../server/mcp.js's tool-call catch. This is the
      // one place that response is visible to rewrite it into the named MCP sentence.
      const withDailyLimit = await rewriteDailyLimitToolErrors(response);
      return isToolsList ? sanitizeToolsListResponse(withDailyLimit, ruled.readOnly ? READING_TOOLS : undefined) : withDailyLimit;
    },
  };
}

export const apiHandler = createApiHandler();
