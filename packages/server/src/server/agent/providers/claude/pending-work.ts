import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";

function isTurnInit(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

/** Claude's own word that nothing runs and no notification waits to be delivered. */
function isSessionIdle(message: SDKMessage): boolean {
  return (
    message.type === "system" &&
    message.subtype === "session_state_changed" &&
    message.state === "idle"
  );
}

export interface ClaudePendingWorkOptions {
  isTurnActive(): boolean;
  onSettled(): void;
}

/**
 * Background work the Claude process runs for the agent: shells, Monitors, sub-agents and
 * workflows that outlive the turn that started them. While any runs or still owes its
 * notification, the agent is not finished. Every task ends with its notification; a wake-up turn
 * then reports the agent's state at its own end, or, with no turn, Claude's next idle report is
 * announced once, so the daemon learns of it without a turn end. Nothing is inferred from silence.
 */
export class ClaudePendingWork {
  private readonly safety = new ClaudeRuntimeSafety();
  /** The last work settled with no turn running and waits for Claude's idle report. */
  private owed = false;

  constructor(private readonly options: ClaudePendingWorkOptions) {}

  isPending(): boolean {
    return this.safety.hasPendingWork();
  }

  /** A fresh or dead process holds no background work. */
  reset(): void {
    this.safety.reset();
    this.owed = false;
  }

  /** The process exited cleanly: its work went with it, and a settlement it owed is announced. */
  exited(): void {
    const owed = this.owed;
    this.reset();
    if (owed) this.options.onSettled();
  }

  observe(message: SDKMessage): void {
    const wasPending = this.isPending();
    this.safety.observe(message);
    // A turn starting now reports the agent's state at its own end.
    if (this.isPending() || isTurnInit(message)) {
      this.owed = false;
    } else if (wasPending) {
      this.owed = !this.options.isTurnActive();
    } else if (this.owed && isSessionIdle(message) && !this.options.isTurnActive()) {
      this.owed = false;
      this.options.onSettled();
    }
  }
}
