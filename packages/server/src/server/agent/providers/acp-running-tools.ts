// agent.backgroundHold on ACP: tool calls a turn left running hold the agent, and what the agent
// sends of its own accord after its first prompt is a turn of its own. See SEATWORK.md.
import { randomUUID } from "node:crypto";
import type { AnyMessage, SessionUpdate, Stream } from "@agentclientprotocol/sdk";
import { z } from "zod";
import type { AgentStreamEvent } from "../agent-sdk-types.js";

/**
 * agent.backgroundHold's key of a custom ACP provider's options; a provider that leaves it out
 * holds nothing.
 */
export const ACPRunningToolsOptionsShape = {
  holdRunningTools: z.boolean().optional(),
};

/**
 * Upstream's own times for the tail of a deferred ACP turn (the plugin package's ACP connection,
 * `DEFAULT_DEFERRED_SETTLE_DELAY_MS` and `DEFAULT_DEFERRED_QUIET_LIMIT_MS`): after a reply that a
 * usage update closed, and after the last frame when none did, in milliseconds.
 */
export const RUNNING_TOOLS_TURN_TIMES = {
  settleDelayMs: 500,
  quietLimitMs: 120_000,
} as const;

/** Where the agent's reply stands in an autonomous turn, as upstream's deferral reads it. */
type ReplyState = "idle" | "open" | "settled_with_open_tools" | "settled";

interface AutonomousTurn {
  turnId: string;
  reply: ReplyState;
  timer: ReturnType<typeof setTimeout> | null;
}

/** What the session lends: its events and whether a permission request waits for an answer. */
export interface ACPRunningToolsHost {
  provider: string;
  emit(event: AgentStreamEvent): void;
  hasPendingPermissions(): boolean;
}

const OPEN_STATUSES = new Set(["pending", "in_progress"]);
const ENDED_STATUSES = new Set(["completed", "failed"]);

/**
 * The tool calls the agent opened after its first prompt, counted from live frames (a history
 * replayed at a load comes before any prompt, so it never counts). A turn that ends with
 * `end_turn` while one is open leaves the agent held; one that ends any other way drops the calls
 * it opened, which hold nothing, and keeps those of earlier turns.
 * With no prompt open, a frame of the agent's work (a reply, a thought, a plan, an open tool call,
 * or while held any tool call) or a permission request opens a turn of the provider's own, which
 * ends by upstream's settle rule; a frame of session state opens none. At that turn's end the
 * agent is held while a counted call is open, and released otherwise. Frames that follow a
 * prompt's response on the wire reach the session only once it has taken that response, so they
 * are read in wire order.
 */
export class ACPRunningTools {
  /** Each counted call, by tool call id, with the number of the prompt it was opened under. */
  private readonly counted = new Map<string, number>();
  private prompts = 0;
  private promptOpen = false;
  private held = false;
  private turn: AutonomousTurn | null = null;
  private releaseWire: (() => void) | null = null;

  constructor(
    private readonly enabled: () => boolean,
    private readonly host: ACPRunningToolsHost,
  ) {}

  /** The agent's stream, with what follows a prompt's response held back until the session has taken it. */
  tap(stream: Stream): Stream {
    if (!this.enabled()) return stream;
    const gate = new TransformStream<AnyMessage, AnyMessage>({
      transform: (message, controller) => {
        controller.enqueue(message);
        if (!this.promptOpen || !isPromptResponse(message)) return;
        this.promptOpen = false;
        return new Promise<void>((resolve) => {
          this.releaseWire = resolve;
        });
      },
    });
    return {
      readable: stream.readable.pipeThrough(gate),
      writable: stream.writable,
    };
  }

  /** A prompt is about to go. An autonomous turn still open was ended by the manager: it is dropped. */
  promptSent(): void {
    if (!this.enabled()) return;
    this.prompts += 1;
    this.promptOpen = true;
    this.dropTurn();
  }

  /** The prompt's response, taken before the turn it ends is finished. */
  answered(stopReason: string): void {
    if (this.enabled()) {
      if (stopReason !== "end_turn") {
        for (const [id, prompt] of this.counted)
          if (prompt === this.prompts) this.counted.delete(id);
      }
      this.held = this.counted.size > 0;
    }
    this.openWire();
  }

  /** Reads a live frame before the session translates it. */
  frame(update: SessionUpdate, foreground: boolean): void {
    if (!this.enabled() || this.prompts === 0) return;
    const counted = this.counted.size;
    const isToolFrame =
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
    if (isToolFrame) this.countToolCall(update);
    if (foreground) return;
    if (!this.turn && !startsAutonomousTurn(update) && !(this.held && isToolFrame)) return;
    const turn = this.openTurn();
    turn.reply = nextReply(turn.reply, update, {
      open: this.counted.size > 0,
      ended: this.counted.size < counted,
    });
    this.schedule(turn);
  }

  /** A permission request with no prompt open: the autonomous turn it belongs to, opened if none is. */
  permissionRequested(): string | null {
    if (!this.enabled() || this.prompts === 0) return null;
    const turn = this.openTurn();
    this.schedule(turn);
    return turn.turnId;
  }

  /** A cancel with no prompt open: an autonomous turn ends here, and nothing is sent to the agent. */
  interrupt(): void {
    const turn = this.turn;
    if (!turn) return;
    this.dropTurn();
    if (this.counted.size === 0) this.held = false;
    this.host.emit({
      type: "turn_canceled",
      provider: this.host.provider,
      reason: "Interrupted",
      turnId: turn.turnId,
    });
  }

  isPending(): boolean {
    return this.enabled() && (this.turn !== null || (this.held && this.counted.size > 0));
  }

  /** Whether no counted tool call is open, so the agent's process may be stopped. */
  canStop(): boolean {
    return this.counted.size === 0;
  }

  /** The agent's process is gone, or the session closes. Whether the agent was held. */
  clear(): boolean {
    const held = this.isPending();
    this.counted.clear();
    this.held = false;
    this.promptOpen = false;
    this.dropTurn();
    this.openWire();
    return held;
  }

  private countToolCall(
    update: Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>,
  ): void {
    const status = update.status ?? (update.sessionUpdate === "tool_call" ? "pending" : null);
    if (status && OPEN_STATUSES.has(status)) {
      if (!this.counted.has(update.toolCallId)) this.counted.set(update.toolCallId, this.prompts);
    } else if (status && ENDED_STATUSES.has(status)) this.counted.delete(update.toolCallId);
  }

  private openTurn(): AutonomousTurn {
    if (this.turn) return this.turn;
    const turn: AutonomousTurn = {
      turnId: randomUUID(),
      reply: "idle",
      timer: null,
    };
    this.turn = turn;
    this.host.emit({
      type: "turn_started",
      provider: this.host.provider,
      turnId: turn.turnId,
    });
    return turn;
  }

  private schedule(turn: AutonomousTurn): void {
    if (turn.timer) clearTimeout(turn.timer);
    const delayMs =
      turn.reply === "settled" || turn.reply === "settled_with_open_tools"
        ? RUNNING_TOOLS_TURN_TIMES.settleDelayMs
        : RUNNING_TOOLS_TURN_TIMES.quietLimitMs;
    turn.timer = setTimeout(() => this.settle(turn), delayMs);
  }

  private settle(turn: AutonomousTurn): void {
    if (this.turn !== turn) return;
    turn.timer = null;
    if (this.host.hasPendingPermissions()) {
      turn.reply = "idle";
      this.schedule(turn);
      return;
    }
    this.turn = null;
    this.held = this.counted.size > 0;
    this.host.emit({
      type: "turn_completed",
      provider: this.host.provider,
      turnId: turn.turnId,
    });
  }

  private dropTurn(): void {
    if (this.turn?.timer) clearTimeout(this.turn.timer);
    this.turn = null;
  }

  private openWire(): void {
    this.releaseWire?.();
    this.releaseWire = null;
  }
}

/** Whether a frame with no turn open is the agent at work: a reply, a thought, a plan or an open tool call. */
function startsAutonomousTurn(update: SessionUpdate): boolean {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "plan":
      return true;
    case "tool_call":
    case "tool_call_update": {
      const status = update.status ?? (update.sessionUpdate === "tool_call" ? "pending" : null);
      return status !== null && OPEN_STATUSES.has(status);
    }
    default:
      return false;
  }
}

/** Upstream's reading of a frame for the settle rule: a reply opens, a usage update after it settles it, a tool call or a thought before it starts it over, as does a call that ends after a reply settled while calls ran. */
function nextReply(
  reply: ReplyState,
  update: SessionUpdate,
  calls: { open: boolean; ended: boolean },
): ReplyState {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return "open";
    case "agent_thought_chunk":
      return reply === "open" ? reply : "idle";
    case "usage_update":
      if (reply !== "open") return reply;
      return calls.open ? "settled_with_open_tools" : "settled";
    case "tool_call":
    case "tool_call_update":
      if (update.status && OPEN_STATUSES.has(update.status)) return "idle";
      return calls.ended && reply === "settled_with_open_tools" ? "idle" : reply;
    default:
      return reply;
  }
}

function isPromptResponse(message: AnyMessage): boolean {
  if ("method" in message || !("id" in message) || !("result" in message)) return false;
  const result = message.result as { stopReason?: unknown } | null | undefined;
  return typeof result?.stopReason === "string";
}
