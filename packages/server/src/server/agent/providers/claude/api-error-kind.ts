import type { SDKAssistantMessageError, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentStreamEvent } from "../../agent-sdk-types.js";

type TurnFailed = Extract<AgentStreamEvent, { type: "turn_failed" }>;

/**
 * Keeps the kind Claude Code names on an API error's assistant frame (`error: "rate_limit"`…) for the
 * failed turn's code. A later main-thread assistant or user frame lets it go; each result takes it.
 */
export class ClaudeApiErrorKind {
  private kind: SDKAssistantMessageError | undefined;

  /** Sees each main-thread frame. */
  observe(message: SDKMessage): void {
    if (message.type === "assistant") this.kind = message.error;
    else if (message.type === "user") this.kind = undefined;
  }

  /** The kind named since the last result, taken by this one; undefined when none was. */
  take(): SDKAssistantMessageError | undefined {
    const kind = this.kind;
    this.kind = undefined;
    return kind;
  }
}

/** The failed turn with Claude Code's kind as its code where a frame named one; else its own code stands. */
export function withApiErrorKind(
  event: TurnFailed,
  kind: SDKAssistantMessageError | undefined,
): TurnFailed {
  return kind ? { ...event, code: kind } : event;
}
