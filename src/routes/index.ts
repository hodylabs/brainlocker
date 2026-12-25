import type { Env } from "../env";
import { withAccessLog } from "../access-log/log";
import { CORS_HEADERS } from "../lib/http";
import { extractToken, roleEnded } from "../lib/identity";
import { refuseScriptKey } from "../lib/script-key-routes";
import { handleOAuthAuthorize } from "../oauth/authorize";
import { ensureDbReady } from "../runtime/state";
import { handleCaptureRoutes } from "./capture";
import { handlePromptCapsuleRoutes } from "./prompt-capsule";
import { handleProjectsRoutes } from "./projects";
import { handleSkillsRoutes } from "../skills/routes";
import { handleRecallRoutes } from "./recall";
import { handleEntriesRoutes } from "./entries";
import { handleGraphRoutes } from "./graph";
import { handleIntegrationsRoutes } from "./integrations";
import { handleAdminRoutes } from "./admin";
import { handlePushRoutes } from "./push";
import { handleBriefRoutes } from "./brief";
import { handleConfigRoutes } from "./config";
import { handleMigrationRoutes } from "./migration";
import { handleOAuthRevokeRoutes } from "./oauth-revoke";
import { handleStandingRoutes } from "./standing";
import { handleLedgerRoutes } from "./ledger";
import { handleExportTokensRoutes } from "./export-tokens";
import { handleScriptKeysRoutes } from "./script-keys";
import { handleNotificationsRoutes } from "./notifications";
import { handleApprovalsRoutes } from "./approvals";
import { handleWebhookRoutes } from "./webhooks";
import { handleTeamDeleteRoutes } from "./team-delete";
import { handleMovesRoutes } from "../moves/routes";
import { handleLeaversRoutes } from "../leavers/routes";
import { handleSignInRoutes } from "./sign-in";
import { handlePasskeyRoutes } from "./passkeys";
import { handleEmailCodeRoutes } from "./email-codes";
import { handleSetupRoutes } from "./setup";
import { handleSettingsRoutes } from "./settings";
import { handleAiUsageRoutes } from "./ai-usage";
import { handleScimRoutes } from "./scim";
import { handleLockersRoutes } from "./lockers";
import { handleAutomaticUpdatesRoutes } from "./automatic-updates";
import { handleAppRulesRoutes } from "../app-rules/routes";
import { handleNetworkCheck, handleNetworksRoutes } from "../networks/routes";
import { handleSiemRoutes } from "../siem/routes";
import { handleAccessLogRoutes } from "../access-log/routes";
import { handleHoldRoutes } from "../hold/routes";
import { handleAllLockersRoutes } from "../people/lockers";
import { handleEraseRoutes } from "../people/erase";
import { handlePeopleRoutes } from "../people/role";
import { handleRetentionRoutes } from "../retention/routes";
import { handleBackupStorageRoutes } from "../backup/routes";
import { handleErrorReportsRoutes } from "../sentry/routes";
import { handleFamilyRoutes } from "../family/routes";
import { handleWarningsRoutes } from "../warnings/routes";
import { handleFrozenRoutes } from "../license/freeze";
import { handleLicenseRoutes } from "../license/routes";

type RouteHandler = (
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
) => Promise<Response | null>;

const routeHandlers: RouteHandler[] = [
  // Before the steps that sign somebody in.
  handleNetworkCheck,
  // Before the handlers of the routes it can refuse, and after the network rule.
  handleFrozenRoutes,
  handlePasskeyRoutes,
  handleEmailCodeRoutes,
  handleSetupRoutes,
  handleSignInRoutes,
  handleCaptureRoutes,
  handlePromptCapsuleRoutes,
  handleProjectsRoutes,
  handleSkillsRoutes,
  handleRecallRoutes,
  handleEntriesRoutes,
  handleGraphRoutes,
  handleIntegrationsRoutes,
  handleAdminRoutes,
  handlePeopleRoutes,
  handleEraseRoutes,
  handleAllLockersRoutes,
  handlePushRoutes,
  handleBriefRoutes,
  handleConfigRoutes,
  handleMigrationRoutes,
  handleOAuthRevokeRoutes,
  handleStandingRoutes,
  handleLedgerRoutes,
  handleExportTokensRoutes,
  handleScriptKeysRoutes,
  handleNotificationsRoutes,
  handleApprovalsRoutes,
  handleWebhookRoutes,
  handleTeamDeleteRoutes,
  handleMovesRoutes,
  handleLeaversRoutes,
  handleSettingsRoutes,
  handleScimRoutes,
  handleAiUsageRoutes,
  handleLockersRoutes,
  handleAutomaticUpdatesRoutes,
  handleSiemRoutes,
  handleAppRulesRoutes,
  handleNetworksRoutes,
  handleFamilyRoutes,
  handleAccessLogRoutes,
  handleHoldRoutes,
  handleRetentionRoutes,
  handleErrorReportsRoutes,
  handleBackupStorageRoutes,
  handleWarningsRoutes,
  handleLicenseRoutes,
];

export function createDefaultHandler() {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);

      // First, so a script key reaches nothing that is not on its list, whatever is added below.
      const refused = refuseScriptKey(extractToken(request), request);
      if (refused) return refused;

      // OAuth authorize endpoint — hosted login page for browser-based MCP clients.
      if (url.pathname === "/oauth/authorize") {
        return handleOAuthAuthorize(request, env);
      }

      await ensureDbReady(ctx, env);

      if (request.method === "OPTIONS") {
        return new Response(null, { headers: CORS_HEADERS });
      }

      // One request, one row at most in the access log. HEAD and "not modified" have no text in their answer.
      return withAccessLog(env, ctx, async () => {
        const answer = async () => {
          for (const handler of routeHandlers) {
            const response = await handler(request, url, env, ctx);
            if (response) return response;
          }

          return new Response("Not found", { status: 404 });
        };
        let response = await answer();
        while (await roleEnded(request, env)) response = await answer();
        return response;
      }, (response) => response.ok && response.body !== null);
    },
  };
}

export const defaultHandler = createDefaultHandler();
