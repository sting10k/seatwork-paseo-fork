// agent.backgroundHold on Codex: commands that outlive their turn hold the agent, and their end
// wakes it with a notice of what ended. See SEATWORK.md.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentTimelineItem } from "../../agent-sdk-types.js";

/**
 * agent.backgroundHold's key of `CodexProviderOptionsSchema`; a provider that leaves it out holds
 * nothing.
 */
export const CodexBackgroundCommandsOptionsShape = {
  holdBackgroundCommands: z.boolean().optional(),
};

/** How much of the ended commands the notice carries: output characters per command, commands listed. */
export const BACKGROUND_COMMANDS_NOTICE_LIMITS = { tailChars: 2_000, commands: 20 } as const;

/**
 * An interrupt's time: how long a cut wake keeps the slot, and how long wakes wait for the start
 * that follows an interrupt. The provider's own interrupt has no bound of its own; the manager
 * gives an acknowledged interrupt's run the same time (`INTERRUPT_SETTLEMENT_TIMEOUT_MS`).
 */
export const WAKE_INTERRUPT_BOUND_MS = 2_000;

const COMMAND_ITEM_TYPES = new Set(["commandExecution", "CommandExecution"]);
const USER_MESSAGE_ITEM_TYPES = new Set(["userMessage", "UserMessage"]);

/** A parsed app-server notification, as far as commands go. */
export interface CodexCommandNotification {
  kind: string;
  source?: string;
  threadId?: string | null;
  turnId?: string | null;
  /** A turn's end status. */
  status?: string;
  item?: { id?: string; type?: string; [key: string]: unknown };
  /** A terminal interaction's command: its item id, and its process id, each null when Codex gave none. */
  callId?: string | null;
  processId?: string | null;
}

interface RunningCommand {
  turnId: string;
  command: string;
  /** Null when Codex gave none. */
  processId: string | null;
  /** Its tool call yielded while it ran in its turn: a model step ended, or the model wrote. */
  detached: boolean;
  /** Its turn ended while it ran. */
  outlived: boolean;
  /** Codex gave its process id, by which the session ends an interrupted turn's commands. */
  endable: boolean;
}

/** A detached command that ended in its turn, owed at that turn's end unless its model read the end first. */
interface StagedCommand {
  turnId: string;
  itemId: string;
  /** Null when Codex gave none. */
  processId: string | null;
  endable: boolean;
  ended: EndedCommand;
  /** The model steps of its turn that ended after it did. */
  tokenUpdatesAfter: number;
}

interface EndedCommand {
  command: string;
  /** Null when Codex gave none. */
  exitCode: number | null;
  output: string;
}

/** The wake turn's input and the timeline item that shows it. */
export interface BackgroundCommandsNotice {
  text: string;
  item: Extract<AgentTimelineItem, { type: "tool_call" }>;
}

interface WakeTurn {
  /** Codex's id for it, once its answer or `turn/started` named it. */
  turnId: string | null;
  /** Codex announced it (`turn/started`): only then does Codex take an interrupt of it. */
  announced: boolean;
  echoSeen: boolean;
  ended: Promise<void>;
  end(): void;
  cut: boolean;
  notice: BackgroundCommandsNotice;
  /** The ends its notice carries, until they are told or given back. */
  carried: EndedCommand[];
  /** Codex recorded its notice: a user message item under its turn, seen before that turn's end. */
  recorded: boolean;
}

/**
 * The root thread's commands, by item id, from `item/started` to any `item/completed`. One that is
 * still open when its turn ends (not interrupted) outlived it: the agent has background work until
 * it ends, and its end is owed to the agent as a notice, which a wake turn of the provider's own
 * carries as soon as no turn is open, whatever else still runs; ends that come while a turn is open
 * go in one notice after it. One whose tool call yielded while it ran, and that ends in its turn
 * with no later model step having read its end (fewer than two steps end after it, and no terminal
 * interaction names it), is owed at its turn's end as one still open then. Codex's interrupt does
 * not end a turn's commands: the session ends them, by their process id, as it ends any
 * interrupted turn's, so their end is owed to no one; one Codex gave no process id stays counted,
 * and its end is owed. A wake's ends are told once Codex has recorded its notice as the turn's user
 * message; a wake Codex ends interrupted with no such record gives them back, owed again ahead of
 * later ones. Nothing is inferred from silence.
 */
export class CodexBackgroundCommands {
  private readonly running = new Map<string, RunningCommand>();
  private readonly ended: EndedCommand[] = [];
  private readonly finishingInTurn: StagedCommand[] = [];
  private wake: WakeTurn | null = null;
  /** A wake given up before Codex named it, kept so that a late name is still known as the wake's. */
  private unnamedGivenUp: WakeTurn | null = null;
  /** The cut wake whose turn Codex has named and whose end is not yet seen, in the slot or given up. */
  private cutTurn: WakeTurn | null = null;

  constructor(private readonly enabled: () => boolean) {}

  /** Reads each notification before the session handles it. `turnId` is the root turn running. */
  observe(
    parsed: CodexCommandNotification,
    root: { threadId: string | null; turnId: string | null },
  ): void {
    if (!this.enabled()) return;
    if (parsed.kind === "turn_completed") {
      if (!parsed.threadId || parsed.threadId === root.threadId) {
        this.turnEnded(root.turnId, parsed.status === "interrupted");
      }
      return;
    }
    if (this.readsRecordedNotice(parsed, root)) return;
    if (parsed.threadId && parsed.threadId !== root.threadId) return;
    const activeTurnId = parsed.turnId ?? root.turnId;
    if (parsed.kind === "token_usage_updated") {
      this.detachRunning(activeTurnId);
      if (activeTurnId !== null) this.countStepAfter(activeTurnId);
      return;
    }
    if (parsed.kind === "agent_message_delta" || parsed.kind === "reasoning_delta") {
      this.detachRunning(activeTurnId);
      return;
    }
    if (parsed.kind === "terminal_interaction") {
      this.readsInteraction(parsed, activeTurnId);
      return;
    }
    if (
      (parsed.kind !== "item_started" && parsed.kind !== "item_completed") ||
      parsed.source !== "item" ||
      !root.threadId ||
      parsed.threadId !== root.threadId
    ) {
      return;
    }
    this.readsItem(parsed, activeTurnId);
  }

  /** A root thread item's start or end: the model wrote, so the turn's commands yielded, or a command started or ended. */
  private readsItem(parsed: CodexCommandNotification, activeTurnId: string | null): void {
    const item = parsed.item;
    const itemType = typeof item?.type === "string" ? item.type.toLowerCase() : "";
    if (itemType === "agentmessage" || itemType === "reasoning") {
      this.detachRunning(activeTurnId);
      return;
    }
    if (!item?.id || !COMMAND_ITEM_TYPES.has(String(item.type))) return;
    if (parsed.kind === "item_started") this.started(item.id, parsed.turnId, item);
    else this.completed(item.id, item.exitCode, item.aggregatedOutput);
  }

  /** A model step of the turn ended: its running commands yielded, and a staged end two steps old was read. */
  private countStepAfter(turnId: string): void {
    let write = 0;
    for (const entry of this.finishingInTurn) {
      if (entry.turnId === turnId) entry.tokenUpdatesAfter += 1;
      if (entry.tokenUpdatesAfter < 2) this.finishingInTurn[write++] = entry;
    }
    this.finishingInTurn.length = write;
  }

  /** The model wrote to a command's terminal, by its item id or process id: it yielded if running, and its end was read if staged. */
  private readsInteraction(parsed: CodexCommandNotification, turnId: string | null): void {
    const matches = (itemId: string, processId: string | null): boolean =>
      (typeof parsed.callId === "string" && parsed.callId !== "" && itemId === parsed.callId) ||
      (typeof parsed.processId === "string" &&
        parsed.processId !== "" &&
        processId !== null &&
        processId === parsed.processId);
    for (const [itemId, command] of this.running) {
      if (command.outlived || (turnId && command.turnId !== turnId)) continue;
      if (matches(itemId, command.processId)) command.detached = true;
    }
    let write = 0;
    for (const entry of this.finishingInTurn) {
      const read = (!turnId || entry.turnId === turnId) && matches(entry.itemId, entry.processId);
      if (!read) this.finishingInTurn[write++] = entry;
    }
    this.finishingInTurn.length = write;
  }

  /** The turn's commands still running, of none an earlier turn left, yielded their tool calls. */
  private detachRunning(turnId: string | null): void {
    if (!turnId) return;
    for (const command of this.running.values()) {
      if (!command.outlived && command.turnId === turnId) command.detached = true;
    }
  }

  /** A user message item of the root thread: Codex recorded the input of the turn it names, a wake's notice if that turn is a wake's. */
  private readsRecordedNotice(
    parsed: CodexCommandNotification,
    root: { threadId: string | null; turnId: string | null },
  ): boolean {
    if (parsed.kind !== "item_started" && parsed.kind !== "item_completed") return false;
    if (!USER_MESSAGE_ITEM_TYPES.has(String(parsed.item?.type))) return false;
    if (parsed.threadId && parsed.threadId !== root.threadId) return false;
    const wake = this.wakeOf(parsed.turnId ?? root.turnId);
    if (wake) wake.recorded = true;
    return true;
  }

  private started(
    itemId: string,
    turnId: string | null | undefined,
    item: { [key: string]: unknown },
  ): void {
    if (!turnId || this.running.has(itemId)) return;
    const processId =
      typeof item.processId === "string" && item.processId !== "" ? item.processId : null;
    this.running.set(itemId, {
      turnId,
      command: typeof item.command === "string" ? item.command : "",
      processId,
      detached: false,
      outlived: false,
      endable: processId !== null,
    });
  }

  private completed(itemId: string, exitCode: unknown, output: unknown): void {
    const command = this.running.get(itemId);
    if (!command) return;
    this.running.delete(itemId);
    const ended: EndedCommand = {
      command: command.command,
      exitCode: typeof exitCode === "number" ? exitCode : null,
      output: typeof output === "string" ? output : "",
    };
    if (command.outlived) {
      this.ended.push(ended);
      return;
    }
    if (!command.detached) return;
    this.finishingInTurn.push({
      turnId: command.turnId,
      itemId,
      processId: command.processId,
      endable: command.endable,
      ended,
      tokenUpdatesAfter: 0,
    });
  }

  /** The turn ended: its staged ends are owed, but on an interrupt, those the session ends by process id. All turns' with no id. */
  private settleStaged(turnId: string | null, interrupted: boolean): void {
    let write = 0;
    for (const entry of this.finishingInTurn) {
      if (turnId !== null && entry.turnId !== turnId) {
        this.finishingInTurn[write++] = entry;
        continue;
      }
      if (!interrupted || !entry.endable) this.ended.push(entry.ended);
    }
    this.finishingInTurn.length = write;
  }

  isPending(): boolean {
    if (!this.enabled()) return false;
    // A cut wake turn's run is over: what it still owes Codex holds no one.
    if ((this.wake && !this.wake.cut) || this.ended.length > 0) return true;
    for (const command of this.running.values()) if (command.outlived) return true;
    return false;
  }

  /** With no turn open and an end owed, the notice for a wake turn of the ends since the last: they are owed no more. */
  takeWake(): BackgroundCommandsNotice | null {
    if (!this.enabled() || this.wake || this.ended.length === 0) return null;
    let end!: () => void;
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    const carried = this.ended.splice(0);
    const notice = noticeOf(carried);
    this.wake = {
      turnId: null,
      announced: false,
      echoSeen: false,
      ended,
      end,
      cut: false,
      notice,
      carried,
      recorded: false,
    };
    // A later turn's start makes a given-up wake's late name indistinguishable from it.
    this.unnamedGivenUp = null;
    return notice;
  }

  /**
   * The answer to the wake turn's own `turn/start` named it, as Codex's answer carries the turn's
   * id. A wake already cut is known by it, to be interrupted once Codex announces it.
   */
  wakeAnswered(notice: BackgroundCommandsNotice, turnId: string): void {
    const given = this.unnamedGivenUp;
    if (given?.notice === notice) {
      this.unnamedGivenUp = null;
      given.turnId = turnId;
      this.cutTurn = given;
      return;
    }
    const wake = this.wake;
    if (!wake || wake.notice !== notice || wake.turnId !== null) return;
    wake.turnId = turnId;
    if (wake.cut) this.cutTurn = wake;
  }

  /**
   * Codex ended a turn, by its id, that is not the session's current turn: a wake's ends it and
   * settles what it carried, that turn's own commands are ended by the session if it was
   * interrupted or else outlive it, its staged ends are settled as at any turn's end, and a cut
   * wake's id is forgotten.
   */
  turnCompleted(turnId: string, interrupted: boolean): void {
    if (!this.enabled()) return;
    this.settleCarried(turnId, interrupted);
    this.settleStaged(turnId, interrupted);
    if (this.wake && this.wake.turnId === turnId) this.endWake();
    for (const [itemId, command] of this.running) {
      if (command.turnId !== turnId) continue;
      if (interrupted && command.endable) this.running.delete(itemId);
      else command.outlived = true;
    }
    this.forgetCutTurn(turnId);
  }

  /** That turn's end was seen: a cut wake's id is forgotten, and nothing is dropped under it after. */
  forgetCutTurn(turnId: string | null): void {
    if (turnId !== null && this.cutTurn?.turnId === turnId) this.cutTurn = null;
  }

  /** A root turn started with no foreground turn: whether it is the wake turn, now named and announced. */
  wakeStarted(turnId: string): boolean {
    if (this.wake && this.wake.turnId === turnId) {
      this.wake.announced = true;
      return true;
    }
    const given = this.unnamedGivenUp;
    if (given) {
      this.unnamedGivenUp = null;
      given.turnId = turnId;
      this.cutTurn = given;
      return true;
    }
    if (!this.wake || this.wake.turnId !== null) return false;
    this.wake.turnId = turnId;
    this.wake.announced = true;
    if (this.wake.cut) this.cutTurn = this.wake;
    return true;
  }

  /** Whether a wake is open or a cut wake's id is kept: never while the key is absent. */
  knowsWakeTurns(): boolean {
    return this.wake !== null || this.cutTurn !== null;
  }

  /** Whether a wake turn is starting that Codex has not named, or named by its answer alone. */
  isWakeUnstarted(currentTurnId: string | null): boolean {
    return this.wake !== null && (this.wake.turnId === null || this.wake.turnId !== currentTurnId);
  }

  /**
   * Cuts the wake turn: the run it was announced as is over, and nothing it sends reaches anyone.
   * Null with no wake or one cut before; else Codex's id of it to interrupt now, null while Codex
   * has not announced it: an interrupt before that is refused and leaves the turn running.
   */
  cutWake(): { announced: string | null } | null {
    const wake = this.wake;
    if (!wake || wake.cut) return null;
    wake.cut = true;
    if (wake.turnId !== null) this.cutTurn = wake;
    return { announced: wake.announced ? wake.turnId : null };
  }

  /**
   * Gives up the cut wake turn: no later start waits for it, and it holds nothing. Named, it stays
   * known by its id until its end is seen; unnamed, its late name is still known as the wake's, and
   * so cut. Either way its late end settles what it carried; an end never seen gives nothing back.
   */
  giveUpWake(): void {
    const wake = this.wake;
    if (!wake) return;
    this.unnamedGivenUp = wake.turnId === null ? wake : null;
    this.endWake();
  }

  /** Whether the turn is a wake turn that was cut. */
  isCutWakeTurn(turnId: string | null): boolean {
    return turnId !== null && turnId === this.cutTurn?.turnId;
  }

  /** Settles when the wake turn leaves the slot: it ended, was given up, failed to start or was cleared. Null with no wake. */
  wakeEnded(): Promise<void> | null {
    return this.wake ? this.wake.ended : null;
  }

  /** The first user message of the wake turn is the notice sent back, not a person's. */
  isWakeEcho(): boolean {
    if (!this.wake || this.wake.echoSeen) return false;
    this.wake.echoSeen = true;
    return true;
  }

  /** The wake turn of `notice` could not start. Whether it was still the one starting and its run is owed the failure. */
  wakeFailed(notice: BackgroundCommandsNotice): boolean {
    if (this.unnamedGivenUp?.notice === notice) this.unnamedGivenUp = null;
    const wake = this.wake;
    if (!wake || wake.notice !== notice || wake.turnId !== null) return false;
    this.endWake();
    return !wake.cut;
  }

  /** The app-server is gone, and every command with it. Whether anything was counted. */
  clear(): boolean {
    const counted =
      this.running.size > 0 ||
      this.finishingInTurn.length > 0 ||
      this.ended.length > 0 ||
      (this.wake !== null && !this.wake.cut);
    this.running.clear();
    this.finishingInTurn.length = 0;
    this.ended.length = 0;
    this.cutTurn = null;
    this.unnamedGivenUp = null;
    this.endWake();
    return counted;
  }

  private turnEnded(turnId: string | null, interrupted: boolean): void {
    if (turnId !== null) this.settleCarried(turnId, interrupted);
    this.settleStaged(turnId, interrupted);
    if (this.wake && this.wake.turnId === turnId) this.endWake();
    for (const [itemId, command] of this.running) {
      if (interrupted && command.turnId === turnId && command.endable) this.running.delete(itemId);
      else command.outlived = true;
    }
  }

  /** The wake whose turn Codex named so: the one in the slot, or a cut one whose end is not yet seen. */
  private wakeOf(turnId: string | null): WakeTurn | null {
    if (turnId === null) return null;
    if (this.wake?.turnId === turnId) return this.wake;
    return this.cutTurn?.turnId === turnId ? this.cutTurn : null;
  }

  /**
   * A wake's turn ended: what it carried is told if Codex recorded its notice or ended it otherwise
   * than interrupted; an interrupted one with no record gives its ends back, ahead of later ones.
   */
  private settleCarried(turnId: string, interrupted: boolean): void {
    const wake = this.wakeOf(turnId);
    if (!wake) return;
    if (interrupted && !wake.recorded) this.ended.unshift(...wake.carried);
    wake.carried = [];
  }

  private endWake(): void {
    this.wake?.end();
    this.wake = null;
  }
}

function noticeOf(ended: readonly EndedCommand[]): BackgroundCommandsNotice {
  const listed = ended.slice(0, BACKGROUND_COMMANDS_NOTICE_LIMITS.commands);
  const head =
    ended.length === 1
      ? "A command left running in the background has ended."
      : `${ended.length} commands left running in the background have ended.`;
  const parts = [head, ...listed.map(describe)];
  if (ended.length > listed.length) {
    parts.push(`${ended.length - listed.length} more are not listed.`);
  }
  const text = parts.join("\n\n");
  const label =
    ended.length === 1 ? "Background command ended" : `${ended.length} background commands ended`;
  return {
    text,
    item: {
      type: "tool_call",
      callId: `codex-background-commands-${randomUUID()}`,
      name: "task_notification",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label, icon: "wrench", text },
      metadata: { synthetic: true, source: "codex_background_commands" },
    },
  };
}

function describe(command: EndedCommand): string {
  const { tailChars } = BACKGROUND_COMMANDS_NOTICE_LIMITS;
  const exit = command.exitCode === null ? "unknown" : String(command.exitCode);
  const lines = [`Command: ${command.command}`, `Exit code: ${exit}`];
  if (command.output.length === 0) {
    lines.push("Output: none");
  } else if (command.output.length > tailChars) {
    lines.push(`Output, its last ${tailChars} characters:`, command.output.slice(-tailChars));
  } else {
    lines.push("Output:", command.output);
  }
  return lines.join("\n");
}

/** The turn a Codex notification names: `turnId`, or `turn.id` on a turn's start and end. */
export function codexNotificationTurnId(params: unknown): string | null {
  if (!params || typeof params !== "object") return null;
  const { turnId, turn } = params as { turnId?: unknown; turn?: { id?: unknown } | null };
  if (typeof turnId === "string") return turnId;
  return turn && typeof turn.id === "string" ? turn.id : null;
}
