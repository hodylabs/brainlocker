import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * The tools an app may use while it is read-only. They change no note, link, skill or status; counting how often a note was
 * found, or that an answer was used, is not a change to it. A tool that is not here is refused, so a new one starts as one
 * that writes: test/integration/app-rules.test.ts fails until it is put on this list or on the one of writing tools there.
 */
export const READING_TOOLS: ReadonlySet<string> = new Set([
  "list_teams", "list_projects", "list_skills", "get_skill", "brief", "digest", "history", "get_prompt_capsule", "recall", "list_recent",
  "explore_memory", "get", "connections",
]);

export const READ_ONLY_NOTE = "The owner of this Brain Locker lets this app read, and not save or change anything.";

/** Every other tool registered from here on answers why, and does nothing. An app that still has the old tool list gets that answer too. */
export function refuseWrites(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: object, run: unknown) => unknown;
  server.registerTool = ((name: string, config: object, run: unknown) => register(name, config, READING_TOOLS.has(name) ? run
    : async () => ({ isError: true, content: [{ type: "text", text: `${READ_ONLY_NOTE} Nothing was changed.` }] }))) as typeof server.registerTool;
}
