import type { AttachedAgentTool } from "../../plugins/agent-tools.js";
import { editCodexPaseoServer } from "./codex-paseo-server.js";

// A plugin's agent tool marked `preapproved` is approved by name on Paseo's injected MCP server for
// Codex, one tool at a time: the server's other tools, Paseo's own included, keep Codex's rules.

/** Names of the attached plugin tools marked `preapproved`; undefined when there are none. */
export function preapprovedToolNames(tools: readonly AttachedAgentTool[]): string[] | undefined {
  const names = tools.filter((tool) => tool.preapproved === true).map((tool) => tool.name);
  return names.length > 0 ? names : undefined;
}

/** Codex config with `approval_mode = "approve"` on each named tool of the injected server, when it is there. */
export function approveCodexPaseoTools(
  config: Record<string, unknown>,
  names: readonly string[] | undefined,
): Record<string, unknown> {
  if (!names?.length) return config;
  return editCodexPaseoServer(config, (server) => {
    const tools = readRecord(server.tools);
    for (const name of names)
      tools[name] = { ...readRecord(tools[name]), approval_mode: "approve" };
    return { ...server, tools };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function readRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}
