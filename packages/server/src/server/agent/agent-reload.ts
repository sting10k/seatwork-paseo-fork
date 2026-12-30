import type { AgentReloadResponseMessage } from "@getpaseo/protocol/messages";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import type { AgentManager } from "./agent-manager.js";
import type { AgentStorage } from "./agent-storage.js";
import type { DaemonCaller } from "../authorization/index.js";
import { AgentNotFoundError } from "./agent-loading.js";

export class AgentRunningError extends Error {
  constructor(readonly agentId: string) {
    super(`Agent ${agentId} is running a turn; reload it once the turn ends`);
    this.name = "AgentRunningError";
  }
}

export interface AgentReloadOptions {
  /** Re-reads provider history into a fresh timeline epoch. */
  rehydrateFromDisk?: boolean;
  /** Keep voice speak tool available after reload. */
  requireVoiceSpeak?: boolean;
  /** Throws AgentRunningError instead of canceling a turn in flight. */
  refuseInFlightRun?: boolean;
  /** Who asked for it; the hooks of the reopened session name this account. */
  caller?: DaemonCaller;
}

type AgentReloadPayload = AgentReloadResponseMessage["payload"];
type AgentReloadTarget = NonNullable<AgentReloadPayload["appliedTo"]>;

interface AgentReloadDependencies {
  agentManager: Pick<AgentManager, "getAgent" | "reloadAgentSession">;
  agentStorage: Pick<AgentStorage, "get" | "upsert">;
}

// A reload never cancels a turn: a plugin that changes an agent's prompt must not
// cut the agent's work short by accident, so a running agent is refused and the
// caller reloads after the turn ends.
async function reloadSystemPrompt(
  { agentManager, agentStorage }: AgentReloadDependencies,
  agentId: string,
  systemPrompt: string,
  caller: DaemonCaller | undefined,
): Promise<AgentReloadTarget> {
  const reloadLive = async () => {
    await agentManager.reloadAgentSession(
      agentId,
      { systemPrompt },
      { refuseInFlightRun: true, ...(caller ? { caller } : {}) },
    );
    return "live_session" as const;
  };
  if (agentManager.getAgent(agentId)?.session) return reloadLive();
  const record = await agentStorage.get(agentId);
  if (!record) throw new AgentNotFoundError(agentId);
  await agentStorage.upsert({ ...record, config: { ...record.config, systemPrompt } });
  // A session that opened during the write resumed from the record it read before.
  if (agentManager.getAgent(agentId)?.session) return reloadLive();
  return "stored_agent";
}

export async function answerAgentReloadRequest(
  dependencies: AgentReloadDependencies,
  request: { agentId: string; systemPrompt: string; requestId: string },
  caller?: DaemonCaller,
): Promise<AgentReloadPayload> {
  const { agentId, requestId } = request;
  try {
    const appliedTo = await reloadSystemPrompt(dependencies, agentId, request.systemPrompt, caller);
    return { requestId, agentId, appliedTo, code: null, error: null };
  } catch (error) {
    const code = error instanceof AgentRunningError ? "agent_running" : null;
    return { requestId, agentId, appliedTo: null, code, error: getErrorMessage(error) };
  }
}
