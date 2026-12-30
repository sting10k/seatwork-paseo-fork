import type { AgentTimelineItem } from "../agent-sdk-types.js";

/**
 * Seatwork fork (turn.result): the agent a notice is about, kept on the tool call the notice is
 * projected as, where upstream keeps only a label (a title or an id).
 */
export interface AgentNoticeSource {
  event: (typeof NOTICE_EVENTS)[number];
  agentId: string;
  serverId?: string;
}

const NOTICE_EVENTS = ["finished", "errored", "permission-required", "closed"] as const;

/** The source a projected notice keeps; undefined for any other item. */
export function agentNoticeOf(item: AgentTimelineItem): AgentNoticeSource | undefined {
  if (item.type !== "tool_call") return undefined;
  const notice = item.agentNotice;
  if (notice === null || typeof notice !== "object") return undefined;
  const { event, agentId, serverId } = notice as Record<string, unknown>;
  if (!NOTICE_EVENTS.some((known) => known === event) || typeof agentId !== "string")
    return undefined;
  return {
    event: event as AgentNoticeSource["event"],
    agentId,
    ...(typeof serverId === "string" ? { serverId } : {}),
  };
}
