import { randomUUID } from "node:crypto";
import { PLUGIN_TURN_CUT_CAUSE } from "@getpaseo/plugin/server";
import type {
  PluginFinishOutcome,
  PluginHookAgent,
  PluginPromptSource,
  PluginTurn,
  PluginTurnCutCause,
  PluginTurnItem,
  PluginTurnOutcome,
  PluginTurnPrompt,
  PluginTurnResult,
} from "@getpaseo/plugin/server";
import type { AgentStreamEvent, AgentTimelineItem } from "../../agent/agent-sdk-types.js";
import { agentNoticeOf } from "../../agent/agent-messages/notice-source.js";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type { AgentStorage } from "../../agent/agent-storage.js";
import { TimelineProjection, type ProjectedTimelineRow } from "../../agent/timeline-projection.js";
import { SYSTEM_PLUGIN_CALLER } from "../../authorization/index.js";
import {
  describeHookAgent,
  type PluginLifecycle,
  type PluginLifecycleEmitContext,
} from "./index.js";

/** Codex opens each later message of a turn with this rule, for its own transcript. */
const MESSAGE_BOUNDARY = "\n\n---\n\n";
const EXIT_CODE_ERROR = /^Exit code (\d+)\b/;

const RESULT_ITEMS = 100;
const RESULT_CHARS = 256 * 1024;
const TURN_ENTRIES = 5_000;
const TURN_PROMPTS = 20;
const PROMPT_CHARS = 64 * 1024;
const PLUGIN_PROMPTS = 256;
const EARLY_TURNS = 256;

const TURN_CUT_BY_RESTART = "daemon restarted";
const TURN_SUPERSEDED = "turn superseded";

/** The id plugins see for a turn: the provider's id repeats across sessions, its start time does not. */
export function pluginTurnId(providerTurnId: string, startedAt: string): string {
  return `${providerTurnId}@${startedAt}`;
}

/** The agent fields a turn is described from. */
export interface PluginTurnAgent {
  id: string;
  workspaceId?: string;
  provider: string;
  cwd: string;
  config: { title?: string | null };
  background?: boolean;
  labels: Record<string, string>;
  metadata: Record<string, JsonValue>;
  activeTurnStartedAt: Date | null;
}

/** Where a dispatched stream event sits in the committed timeline, when it was recorded. */
export interface PluginTurnRowMetadata {
  seq?: number;
  epoch?: string;
  timestamp?: string;
}

interface ActiveTurn {
  turn: PluginTurn;
  providerTurnId: string;
  projection: TimelineProjection;
  entries: number;
  omitted: number;
  rows: { epoch: string; startSeq: number; endSeq: number } | null;
  finalText: string | null;
  prompts: Map<number, PluginTurnPrompt>;
  caller: PluginLifecycleEmitContext | undefined;
}

/** Rows published under a turn's id before that turn started: a queued prompt is recorded first. */
interface EarlyRows {
  providerTurnId: string;
  rows: Array<{ item: AgentTimelineItem; metadata: PluginTurnRowMetadata | undefined }>;
}

type TerminalEvent = Extract<
  AgentStreamEvent,
  { type: "turn_completed" | "turn_failed" | "turn_canceled" }
>;

function errorText(error: unknown): string | null {
  if (typeof error === "string") return error;
  if (typeof error !== "object" || error === null || !("content" in error)) return null;
  return typeof error.content === "string" ? error.content : null;
}

/** A shell call's exit code: the one the provider reports, else the one its failure names. */
function exitCodeOf(item: Extract<AgentTimelineItem, { type: "tool_call" }>): number | null {
  if (item.detail.type !== "shell") return null;
  if (typeof item.detail.exitCode === "number") return item.detail.exitCode;
  if (item.status !== "failed") return null;
  const match = EXIT_CODE_ERROR.exec(errorText(item.error) ?? "");
  return match ? Number(match[1]) : null;
}

/** An item as plugins read it: without Codex's message rule, with the exit code a failure names. */
function normalizeItem(item: AgentTimelineItem): AgentTimelineItem {
  if (item.type === "assistant_message" && item.text.startsWith(MESSAGE_BOUNDARY)) {
    return { ...item, text: item.text.slice(MESSAGE_BOUNDARY.length) };
  }
  if (item.type !== "tool_call" || item.detail.type !== "shell") return item;
  const exitCode = exitCodeOf(item);
  if (exitCode === null || item.detail.exitCode === exitCode) return item;
  return { ...item, detail: { ...item.detail, exitCode } };
}

function toTurnItem(row: Readonly<ProjectedTimelineRow>): PluginTurnItem {
  return {
    item: normalizeItem(row.item),
    timestamp: row.timestamp,
    seqStart: row.seqStart,
    seqEnd: row.seqEnd,
  };
}

function itemChars(item: PluginTurnItem): number {
  return JSON.stringify(item).length;
}

function clip(text: string, length: number): string {
  return text.length > length ? text.slice(0, length) : text;
}

function describeTurnAgent(agent: PluginTurnAgent): PluginHookAgent {
  return describeHookAgent({ ...agent, title: agent.config.title });
}

function turnOutcome(event: TerminalEvent): PluginTurnOutcome {
  if (event.type === "turn_completed") return { kind: "completed" };
  if (event.type === "turn_failed") {
    return { kind: "failed", error: { message: event.error, code: event.code } };
  }
  return { kind: "canceled", reason: event.reason };
}

/** The latest entries that fit the result's bounds, oldest first. */
function resultItems(rows: readonly ProjectedTimelineRow[]): PluginTurnItem[] {
  const items: PluginTurnItem[] = [];
  let chars = 0;
  for (let index = rows.length - 1; index >= 0 && items.length < RESULT_ITEMS; index -= 1) {
    const item = toTurnItem(rows[index]!);
    chars += itemChars(item);
    if (items.length > 0 && chars > RESULT_CHARS) break;
    items.push(item);
  }
  return items.toReversed();
}

/** The turn tracker for a daemon whose plugins observe lifecycle hooks; none without them. */
export function createPluginTurns(lifecycle: PluginLifecycle | undefined): PluginTurns | null {
  return lifecycle ? new PluginTurns(lifecycle) : null;
}

/**
 * Turn identity and content for plugin lifecycle hooks: a stable id per turn and what it did when
 * it ends, including a turn its runtime closed under it.
 */
export class PluginTurns {
  private readonly active = new Map<string, ActiveTurn>();
  private readonly pluginPrompts = new Map<string, string>();
  private readonly early = new Map<string, EarlyRows>();
  /** Who each live agent's last ended turn ran for. */
  private readonly lastCallers = new Map<string, PluginLifecycleEmitContext | undefined>();

  constructor(private readonly lifecycle: PluginLifecycle) {}

  /** Remembers that a plugin's daemon session sent the message `messageId`. */
  notePluginPrompt(agentId: string, messageId: string, pluginId: string): void {
    this.pluginPrompts.set(`${agentId}\n${messageId}`, pluginId);
    if (this.pluginPrompts.size > PLUGIN_PROMPTS) {
      this.pluginPrompts.delete(this.pluginPrompts.keys().next().value!);
    }
  }

  /** `caller` is who the event runs for; the hook it becomes names that account. */
  publish(
    agent: PluginTurnAgent,
    event: AgentStreamEvent,
    metadata?: PluginTurnRowMetadata,
    caller?: PluginLifecycleEmitContext,
  ): void {
    switch (event.type) {
      case "turn_started":
        this.start(agent, event.turnId ?? null, caller);
        return;
      case "timeline":
        this.record(agent.id, event.turnId, event.item, metadata);
        return;
      case "turn_completed":
      case "turn_failed":
      case "turn_canceled":
        this.end(agent, event.turnId, turnOutcome(event), caller);
        return;
      case "permission_resolved":
        this.lifecycle.emit(
          "agent.permission.after",
          {
            agent: describeTurnAgent(agent),
            requestId: event.requestId,
            resolution: event.resolution,
          },
          caller,
        );
        return;
      default:
        return;
    }
  }

  /** Ends a closing runtime's turn and drops kept rows, since no turn of that runtime starts after it. */
  cut(
    agent: PluginTurnAgent,
    reason: string,
    cause: PluginTurnCutCause,
    caller?: PluginLifecycleEmitContext,
  ): void {
    this.early.delete(agent.id);
    const turn = this.active.get(agent.id);
    if (turn) this.finish(agent, turn, { kind: "canceled", reason, cause }, caller);
    this.lastCallers.delete(agent.id);
  }

  /** Reports that an agent came to rest, for whoever its last turn ran for. */
  finished(agent: PluginTurnAgent, outcome: PluginFinishOutcome): void {
    this.lifecycle.emit(
      "agent.finish.after",
      { agent: describeTurnAgent(agent), outcome },
      this.lastCallers.get(agent.id),
    );
  }

  private start(
    agent: PluginTurnAgent,
    providerTurnId: string | null,
    caller: PluginLifecycleEmitContext | undefined,
  ): void {
    const startedAt = (agent.activeTurnStartedAt ?? new Date()).toISOString();
    const providerId = providerTurnId ?? randomUUID();
    const previous = this.active.get(agent.id);
    if (previous && previous.providerTurnId !== providerId) {
      this.finish(
        agent,
        previous,
        {
          kind: "canceled",
          reason: TURN_SUPERSEDED,
          cause: PLUGIN_TURN_CUT_CAUSE.turnSuperseded,
        },
        previous.caller,
      );
    }
    const current = this.active.get(agent.id);
    const turn = current?.turn ?? { id: pluginTurnId(providerId, startedAt), startedAt };
    if (!current) {
      this.active.set(agent.id, {
        turn,
        providerTurnId: providerId,
        projection: new TimelineProjection(),
        entries: 0,
        omitted: 0,
        rows: null,
        finalText: null,
        prompts: new Map(),
        caller,
      });
    }
    const early = this.early.get(agent.id);
    this.early.delete(agent.id);
    if (early?.providerTurnId === providerId) {
      for (const row of early.rows) this.record(agent.id, providerId, row.item, row.metadata);
    }
    this.lifecycle.emit(
      "agent.turn.before",
      { agent: describeTurnAgent(agent), turnId: providerTurnId, turn },
      caller,
    );
  }

  private record(
    agentId: string,
    providerTurnId: string | undefined,
    item: AgentTimelineItem,
    metadata: PluginTurnRowMetadata | undefined,
  ): void {
    const turn = this.active.get(agentId);
    // Provider history replays carry no turn id and no live turn owns them.
    if (!turn || providerTurnId !== turn.providerTurnId) {
      if (providerTurnId !== undefined) this.keepEarly(agentId, providerTurnId, item, metadata);
      return;
    }
    if (metadata?.seq === undefined || metadata.epoch === undefined) return;
    const seq = metadata.seq;
    turn.rows =
      turn.rows?.epoch === metadata.epoch
        ? { ...turn.rows, endSeq: seq }
        : { epoch: metadata.epoch, startSeq: seq, endSeq: seq };
    if (turn.entries >= TURN_ENTRIES) {
      turn.omitted += turn.entries;
      turn.entries = 0;
      turn.projection = new TimelineProjection();
    }
    const row = turn.projection.append({
      seq,
      timestamp: metadata.timestamp ?? new Date().toISOString(),
      item,
      turnId: providerTurnId,
    });
    if (row.seqStart === seq) turn.entries += 1;
    this.summarize(agentId, turn, row);
  }

  private summarize(agentId: string, turn: ActiveTurn, row: Readonly<ProjectedTimelineRow>): void {
    const item = normalizeItem(row.item);
    if (item.type === "assistant_message") {
      turn.finalText = item.text;
      return;
    }
    if (item.type === "user_message") {
      const pluginId = item.clientMessageId
        ? this.pluginPrompts.get(`${agentId}\n${item.clientMessageId}`)
        : undefined;
      const source: PluginPromptSource = pluginId
        ? { kind: "plugin", pluginId }
        : { kind: "person" };
      this.addPrompt(turn, row, {
        text: clip(item.text, PROMPT_CHARS),
        messageId: item.clientMessageId ?? null,
        source,
        timestamp: row.timestamp,
      });
      return;
    }
    if (item.type === "tool_call" && item.agentMessage) {
      this.addPrompt(turn, row, {
        text: clip(item.agentMessage.text, PROMPT_CHARS),
        messageId: null,
        source: {
          kind: "agent",
          agentId: item.agentMessage.sender.id,
          event: item.agentMessage.event,
        },
        timestamp: row.timestamp,
      });
      return;
    }
    const notice = agentNoticeOf(item);
    if (item.type === "tool_call" && notice) {
      this.addPrompt(turn, row, {
        text: clip(item.detail.type === "plain_text" ? (item.detail.text ?? "") : "", PROMPT_CHARS),
        messageId: null,
        source: { kind: "agent", agentId: notice.agentId, event: notice.event },
        timestamp: row.timestamp,
      });
    }
  }

  /** Keeps a row of a turn not started yet, for that turn's start; one turn per agent, bounded. */
  private keepEarly(
    agentId: string,
    providerTurnId: string,
    item: AgentTimelineItem,
    metadata: PluginTurnRowMetadata | undefined,
  ): void {
    const kept = this.early.get(agentId);
    const early =
      kept?.providerTurnId === providerTurnId
        ? kept
        : { providerTurnId, rows: [] as EarlyRows["rows"] };
    this.early.delete(agentId);
    this.early.set(agentId, early);
    if (early.rows.length < TURN_PROMPTS) early.rows.push({ item, metadata });
    if (this.early.size > EARLY_TURNS) this.early.delete(this.early.keys().next().value!);
  }

  private addPrompt(
    turn: ActiveTurn,
    row: Readonly<ProjectedTimelineRow>,
    prompt: PluginTurnPrompt,
  ): void {
    turn.prompts.set(row.seqStart, prompt);
    if (turn.prompts.size > TURN_PROMPTS) {
      turn.prompts.delete(turn.prompts.keys().next().value!);
    }
  }

  private end(
    agent: PluginTurnAgent,
    providerTurnId: string | undefined,
    outcome: PluginTurnOutcome,
    caller: PluginLifecycleEmitContext | undefined,
  ): void {
    this.lastCallers.set(agent.id, caller);
    const turn = this.active.get(agent.id);
    if (turn && (providerTurnId === undefined || providerTurnId === turn.providerTurnId)) {
      this.finish(agent, turn, outcome, caller);
      return;
    }
    // A turn that failed before it started, or a terminal event no live turn owns.
    const endedAt = new Date().toISOString();
    const id = pluginTurnId(providerTurnId ?? randomUUID(), endedAt);
    this.lifecycle.emit(
      "agent.turn.after",
      {
        agent: describeTurnAgent(agent),
        turnId: providerTurnId ?? null,
        outcome,
        turn: { id, startedAt: endedAt, endedAt },
        result: null,
      },
      caller,
    );
  }

  private finish(
    agent: PluginTurnAgent,
    turn: ActiveTurn,
    outcome: PluginTurnOutcome,
    caller: PluginLifecycleEmitContext | undefined,
  ): void {
    this.active.delete(agent.id);
    const rows = turn.projection.getRows();
    const items = resultItems(rows);
    const result: PluginTurnResult = {
      finalText: turn.finalText,
      prompts: [...turn.prompts.values()],
      items,
      omittedItems: turn.omitted + rows.length - items.length,
      rows: turn.rows,
    };
    this.lifecycle.emit(
      "agent.turn.after",
      {
        agent: describeTurnAgent(agent),
        turnId: turn.providerTurnId,
        outcome,
        turn: { ...turn.turn, endedAt: new Date().toISOString() },
        result,
      },
      caller,
    );
  }
}

/**
 * Ends, once, each turn a daemon stopped without closing: its agent record still names the turn it
 * was running. Call after plugins start and before any agent loads.
 */
export async function emitInterruptedTurns(params: {
  lifecycle: PluginLifecycle;
  agentStorage: AgentStorage;
  isLive: (agentId: string) => boolean;
}): Promise<void> {
  const endedAt = new Date().toISOString();
  // Startup recovery has set these records' status already: only the turn they name tells.
  const records = [
    ...(await params.agentStorage.listActive()),
    ...(await params.agentStorage.listArchivedWithActiveTurn()),
  ];
  for (const { activeTurn, ...record } of records) {
    if (!activeTurn || params.isLive(record.id)) continue;
    params.lifecycle.emit(
      "agent.turn.after",
      {
        agent: describeHookAgent(record),
        turnId: activeTurn.turnId,
        outcome: {
          kind: "canceled",
          reason: TURN_CUT_BY_RESTART,
          cause: PLUGIN_TURN_CUT_CAUSE.daemonRestarted,
        },
        turn: {
          id: pluginTurnId(activeTurn.turnId, activeTurn.startedAt),
          startedAt: activeTurn.startedAt,
          endedAt,
        },
        result: null,
      },
      // Who the turn ran for went with the daemon that ran it.
      SYSTEM_PLUGIN_CALLER,
    );
    await params.agentStorage.clearActiveTurn(record.id, activeTurn);
  }
}
