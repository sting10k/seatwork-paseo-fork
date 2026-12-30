import type { AttachedAgentTool } from "../../plugins/agent-tools.js";
import { editCodexPaseoServer } from "./codex-paseo-server.js";
import type { PaseoToolConfig } from "./types.js";

// Claude Code reads this key on each listed MCP tool and never defers that tool behind its tool
// search, the per-tool form of a server's `alwaysLoad`. Other clients ignore unknown `_meta` keys.
const ALWAYS_LOAD_META_KEY = "anthropic/alwaysLoad";

/** The `_meta` an MCP tool listing carries for a tool marked `alwaysLoad`; empty otherwise. */
export function eagerToolMeta(tool: PaseoToolConfig): { _meta?: Record<string, unknown> } {
  return tool.alwaysLoad ? { _meta: { [ALWAYS_LOAD_META_KEY]: true } } : {};
}

/** Whether any attached plugin tool is marked `alwaysLoad`. */
export function hasEagerTools(tools: readonly AttachedAgentTool[]): boolean {
  return tools.some((tool) => tool.alwaysLoad === true);
}

/**
 * Codex config listing the injected server's tools to the model directly, out of code mode's
 * deferred tools, when `eager` and the server is there. Codex chooses this per server only
 * (`omit_tools_from`), so Paseo's own tools on that server are listed up front too.
 */
export function exposeCodexPaseoTools(
  config: Record<string, unknown>,
  eager: boolean | undefined,
): Record<string, unknown> {
  if (!eager) return config;
  return editCodexPaseoServer(config, (server) => ({ ...server, omit_tools_from: ["code_mode"] }));
}
