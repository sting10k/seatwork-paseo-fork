import type { PluginHookRequests } from "@getpaseo/plugin/server";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentSessionConfig } from "../../agent/agent-sdk-types.js";

interface AgentCreateInput {
  agentId: string;
  config: AgentSessionConfig;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  metadata: Record<string, JsonValue>;
  notifyOnFinish?: boolean;
  workspaceId?: string | null;
}

/** What an agent.create hook reads about the agent it may change or refuse. */
export function describeAgentCreate(
  input: AgentCreateInput,
): PluginHookRequests["agent.create.before"] {
  const labels = input.labels ?? {};
  return {
    agentId: input.agentId,
    parentAgentId: labels[PARENT_AGENT_ID_LABEL] ?? null,
    labels,
    config: input.config,
    env: input.env,
    metadata: input.metadata,
    notifyOnFinish: input.notifyOnFinish ?? false,
    workspaceId: input.workspaceId ?? null,
  };
}

/** The env a hook named in `persistEnv`, which Paseo keeps with the agent; nothing else is kept. */
export function keptSessionEnv(
  env: Record<string, string> | undefined,
  persistEnv: readonly string[] | undefined,
): Record<string, string> | undefined {
  if (!env || !persistEnv?.length) return undefined;
  const kept = Object.fromEntries(
    persistEnv.filter((key) => Object.hasOwn(env, key)).map((key) => [key, env[key]!]),
  );
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** What a known agent's opening starts from: its create env with the kept env over it, and the kept keys. */
export function reopening(
  stored:
    | { launchEnv?: Record<string, string>; persistedEnv?: Record<string, string> }
    | null
    | undefined,
): { env: Record<string, string> | undefined; persistEnv: string[] | undefined } {
  const launchEnv = stored?.launchEnv;
  const persistedEnv = stored?.persistedEnv;
  return {
    env: launchEnv || persistedEnv ? { ...launchEnv, ...persistedEnv } : undefined,
    persistEnv: persistedEnv ? Object.keys(persistedEnv) : undefined,
  };
}

/** The persistEnv an agent.open.before request carries in, when the opening names one. */
export function openingPersistEnv(opening: { persistEnv?: string[] } | undefined): {
  persistEnv?: string[];
} {
  return opening?.persistEnv ? { persistEnv: opening.persistEnv } : {};
}
