import { PASEO_MCP_SERVER_NAME } from "../runtime-mcp-config.js";

const DOTTED_KEY = `mcp_servers.${PASEO_MCP_SERVER_NAME}`;

/**
 * Codex config with the injected `paseo` server's entry changed by `edit`, where Paseo wrote it:
 * under its own dotted key (`mcp_servers.paseo`) first, else in a whole `mcp_servers` table.
 * Unchanged when neither holds it.
 */
export function editCodexPaseoServer(
  config: Record<string, unknown>,
  edit: (server: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const own = config[DOTTED_KEY];
  if (isRecord(own)) return { ...config, [DOTTED_KEY]: edit(own) };
  const servers = config.mcp_servers;
  if (!isRecord(servers)) return config;
  const server = servers[PASEO_MCP_SERVER_NAME];
  if (!isRecord(server)) return config;
  return { ...config, mcp_servers: { ...servers, [PASEO_MCP_SERVER_NAME]: edit(server) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}
