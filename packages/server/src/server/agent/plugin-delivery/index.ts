import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { AgentDeliveryRefusal } from "@getpaseo/protocol/agent-delivery";
import { prepareAgentMessage } from "../agent-messages/index.js";
import { ensureAgentLoaded } from "../agent-loading.js";
import type { AgentManager, AgentManagerEvent, ManagedAgent } from "../agent-manager.js";
import {
  sendPreparedPromptToAgent,
  startAgentRun,
  waitForAgentRunStartWithTimeout,
  type PromptDispatchResult,
} from "../agent-prompt.js";
import type { AgentStorage } from "../agent-storage.js";
import type {
  DispatchedPluginDelivery,
  PluginDeliveryStore,
  QueuedPluginDelivery,
} from "./store.js";

export { createJsonPluginDeliveryStore, type PluginDeliveryStore } from "./store.js";

/** `idle` starts a turn only on an agent at rest and otherwise waits for the turn to end; `now` interrupts the running turn. */
export type PluginDeliveryWhen = "idle" | "now";

export interface PluginDeliveryRequest {
  agentId: string;
  pluginId: string;
  text: string;
  when: PluginDeliveryWhen;
  /** Delivering the same id again while it waits, or once a turn carried it, starts no turn. */
  messageId?: string;
}

export interface PluginDeliveryReceipt {
  messageId: string;
  /** `queued` is durable: the daemon delivers it at least once unless the agent is archived. */
  status: "dispatched" | "queued";
}

export const PLUGIN_DELIVERY_LIMITS = {
  /** Messages waiting per agent, of every plugin. */
  perAgent: 50,
  /** Characters of one message, and of the waiting messages one turn carries. */
  textChars: 64_000,
  /** Dispatched ids remembered per agent, the oldest forgotten first. */
  dispatchedPerAgent: 50,
} as const;

export type PluginDeliveryRefusal = AgentDeliveryRefusal;

export class PluginDeliveryRefusedError extends Error {
  constructor(
    readonly agentId: string,
    readonly reason: PluginDeliveryRefusal,
  ) {
    super(`Plugin delivery to ${agentId} refused: ${reason}`);
    this.name = "PluginDeliveryRefusedError";
  }
}

export interface PluginDeliveries {
  deliver(request: PluginDeliveryRequest): Promise<PluginDeliveryReceipt>;
  /** Drops any queued deliveries and remembered ids for an archived or removed agent. */
  clearAgent(agentId: string): Promise<void>;
  /** Loads the durable queue and dispatched ids and starts delivering. */
  start(): Promise<void>;
  close(): Promise<void>;
}

interface Dependencies {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  store: PluginDeliveryStore;
  logger: Logger;
}

/** Wait after a failed dispatch before the agent's queue is tried again. */
const RETRY_DELAY_MS = 30_000;
const TURN_ENDS: ReadonlySet<string> = new Set(["turn_completed", "turn_failed", "turn_canceled"]);

/** Plugin messages held by the daemon until their agent's turn allows them. */
export function createPluginDeliveries(dependencies: Dependencies): PluginDeliveries {
  const { agentManager, agentStorage, store } = dependencies;
  const logger = dependencies.logger.child({ module: "plugin-delivery" });
  const queues = new Map<string, QueuedPluginDelivery[]>();
  const dispatched = new Map<string, DispatchedPluginDelivery[]>();
  // A `now` delivery between its request and its turn's start, by deliveryKey.
  const sending = new Map<string, Promise<PluginDeliveryReceipt>>();
  const flushing = new Set<string>();
  const again = new Set<string>();
  const cooling = new Map<string, NodeJS.Timeout>();
  let writes: Promise<void> = Promise.resolve();
  let unsubscribe: (() => void) | null = null;
  let state: "new" | "started" | "closed" = "new";

  function persist(): Promise<void> {
    const snapshot = [...dispatched.values(), ...queues.values()].flat();
    const write = writes.then(() => store.save(snapshot));
    writes = write.catch((error) =>
      logger.error({ err: error }, "Plugin delivery queue write failed"),
    );
    return write;
  }

  function isBusy(agent: ManagedAgent): boolean {
    return (
      agent.lifecycle === "running" ||
      agent.lifecycle === "initializing" ||
      agentManager.hasInFlightRun(agent.id)
    );
  }

  /**
   * The agent an event may leave at rest: its new state, or the end of a turn. A turn the provider
   * started ends idle before its run settles, so only its end event finds it at rest.
   */
  function restingCandidate(event: AgentManagerEvent): ManagedAgent | null {
    if (event.type === "agent_state") return event.agent;
    if (event.type === "agent_stream" && TURN_ENDS.has(event.event.type)) {
      return agentManager.getAgent(event.agentId);
    }
    return null;
  }

  /** Tells the results of turn.result that the prompt with this id is the plugin's. */
  function attribute(agentId: string, messageId: string, pluginId: string): void {
    agentManager.pluginTurns?.notePluginPrompt(agentId, messageId, pluginId);
  }

  /** The waiting messages one turn carries: the first, then each of the same plugin that still fits. */
  function fitted(waiting: readonly QueuedPluginDelivery[]): QueuedPluginDelivery[] {
    const taken: QueuedPluginDelivery[] = [];
    let chars = 0;
    for (const delivery of waiting) {
      if (taken.length > 0 && chars + delivery.text.length > PLUGIN_DELIVERY_LIMITS.textChars)
        break;
      if (taken.length > 0 && delivery.pluginId !== taken[0]!.pluginId) break;
      taken.push(delivery);
      chars += delivery.text.length;
    }
    return taken;
  }

  function take(agentId: string, ids: ReadonlySet<string>): void {
    const rest = (queues.get(agentId) ?? []).filter((delivery) => !ids.has(delivery.id));
    if (rest.length > 0) queues.set(agentId, rest);
    else queues.delete(agentId);
  }

  function remember(
    deliveries: readonly { id: string; agentId: string; pluginId: string }[],
  ): void {
    const dispatchedAt = new Date().toISOString();
    for (const { id, agentId, pluginId } of deliveries) {
      const kept = [...(dispatched.get(agentId) ?? []), { id, agentId, pluginId, dispatchedAt }];
      dispatched.set(agentId, kept.slice(-PLUGIN_DELIVERY_LIMITS.dispatchedPerAgent));
    }
  }

  /** The receipt a repeated id gets: what its first delivery answered, or null for a new id. */
  function repeated(request: PluginDeliveryRequest): PluginDeliveryReceipt | null {
    const { agentId, pluginId, messageId } = request;
    if (!messageId) return null;
    const same = (delivery: { id: string; pluginId: string }) =>
      delivery.id === messageId && delivery.pluginId === pluginId;
    if (dispatched.get(agentId)?.some(same)) return { messageId, status: "dispatched" };
    if (queues.get(agentId)?.some(same)) return { messageId, status: "queued" };
    return null;
  }

  async function drop(agentId: string): Promise<void> {
    queues.delete(agentId);
    dispatched.delete(agentId);
    clearTimeout(cooling.get(agentId));
    cooling.delete(agentId);
    await persist();
  }

  async function requireTarget(agentId: string): Promise<void> {
    const live = agentManager.getAgent(agentId);
    const record = await agentStorage.get(agentId);
    if (!live && !record) throw new PluginDeliveryRefusedError(agentId, "agent_not_found");
    if (record?.archivedAt) throw new PluginDeliveryRefusedError(agentId, "agent_archived");
    if (live?.internal || record?.internal) {
      throw new PluginDeliveryRefusedError(agentId, "agent_internal");
    }
  }

  /** Drops the queue of an agent archived or gone; true when it did. */
  async function dropIfGone(agentId: string): Promise<boolean> {
    const record = await agentStorage.get(agentId);
    if (!record?.archivedAt && (record || agentManager.getAgent(agentId))) return false;
    await drop(agentId);
    return true;
  }

  async function dispatchIdle(agentId: string): Promise<void> {
    const loaded = agentManager.getAgent(agentId);
    if (loaded && isBusy(loaded)) return;
    await ensureAgentLoaded(agentId, { agentManager, agentStorage, logger });
    if (await dropIfGone(agentId)) {
      await agentManager.closeAgent(agentId).catch(() => undefined);
      return;
    }
    const agent = agentManager.getAgent(agentId);
    if (!agent || isBusy(agent)) return;
    const batch = fitted(queues.get(agentId) ?? []);
    const [first] = batch;
    if (!first) return;
    // The plugin's own words, as a plugin's send gives them: only a text that is itself a Paseo envelope is quoted.
    const { prompt } = prepareAgentMessage(
      batch.map((delivery) => delivery.text).join("\n\n"),
      undefined,
      first.id,
    );
    attribute(agentId, first.id, first.pluginId);
    let dispatch: PromptDispatchResult;
    try {
      dispatch = await startAgentRun(agentManager, agentId, prompt, logger, {
        runOptions: { clientMessageId: first.id, promptSource: "plugin-delivery" },
      });
    } catch (error) {
      // Another prompt started a turn first; this batch waits for that turn to end.
      const current = agentManager.getAgent(agentId);
      if (current && isBusy(current)) return;
      throw error;
    }
    if (dispatch.disposition === "turn_started")
      await waitForAgentRunStartWithTimeout(agentManager, agentId, dispatch.started);
    take(agentId, new Set(batch.map((delivery) => delivery.id)));
    remember(batch);
    await persist();
  }

  /** Delivers an agent's waiting batch; an archive drops the queue even while a failed dispatch waits to retry. */
  async function flush(agentId: string): Promise<void> {
    if (state !== "started" || (!queues.has(agentId) && !dispatched.has(agentId))) return;
    if (flushing.has(agentId)) {
      again.add(agentId);
      return;
    }
    flushing.add(agentId);
    try {
      await agentManager.waitForAgentClose(agentId);
      if (await dropIfGone(agentId)) return;
      if (queues.has(agentId) && !cooling.has(agentId)) await dispatchIdle(agentId);
    } catch (error) {
      logger.warn({ err: error, agentId }, "Plugin delivery dispatch failed; retrying later");
      clearTimeout(cooling.get(agentId));
      cooling.set(
        agentId,
        setTimeout(() => {
          cooling.delete(agentId);
          void flush(agentId);
        }, RETRY_DELAY_MS),
      );
    } finally {
      flushing.delete(agentId);
      if (again.delete(agentId)) void flush(agentId);
    }
  }

  async function deliverNow(request: PluginDeliveryRequest): Promise<PluginDeliveryReceipt> {
    const messageId = request.messageId ?? randomUUID();
    attribute(request.agentId, messageId, request.pluginId);
    // Around the agent's message queue: the plugin's words alone, never joined with or held behind queued messages.
    const delivery = prepareAgentMessage(request.text, undefined, messageId);
    const dispatch = await sendPreparedPromptToAgent({
      agentManager,
      agentStorage,
      agentId: request.agentId,
      prompt: delivery.prompt,
      runOptions: { clientMessageId: messageId, promptSource: "plugin-delivery" },
      activeTurnBehavior: "interrupt",
      unarchive: false,
      logger,
    });
    if (dispatch.disposition === "turn_started") {
      await waitForAgentRunStartWithTimeout(agentManager, request.agentId, dispatch.started);
    }
    remember([{ id: messageId, agentId: request.agentId, pluginId: request.pluginId }]);
    await persist();
    return { messageId, status: "dispatched" };
  }

  return {
    async deliver(request) {
      if (state !== "started") throw new Error("Plugin delivery is not accepting messages");
      const key = request.messageId ? deliveryKey(request) : null;
      const answered = repeated(request) ?? (key ? await sending.get(key) : undefined);
      if (answered) return answered;
      refuseUnfit(request);
      await requireTarget(request.agentId);
      if (request.when === "now") {
        const sent = deliverNow(request);
        if (!key) return sent;
        sending.set(key, sent);
        try {
          return await sent;
        } finally {
          sending.delete(key);
        }
      }

      const { agentId } = request;
      const messageId = request.messageId ?? randomUUID();
      const waiting = queues.get(agentId) ?? [];
      if (waiting.length >= PLUGIN_DELIVERY_LIMITS.perAgent) {
        throw new PluginDeliveryRefusedError(agentId, "queue_full");
      }
      const delivery: QueuedPluginDelivery = {
        id: messageId,
        agentId,
        pluginId: request.pluginId,
        text: request.text,
        queuedAt: new Date().toISOString(),
      };
      queues.set(agentId, [...(queues.get(agentId) ?? []), delivery]);
      try {
        await persist();
      } catch (error) {
        take(agentId, new Set([messageId]));
        throw error;
      }
      const agent = agentManager.getAgent(agentId);
      // A closed agent loads first, which can take a provider's startup: that runs on.
      if (!agent) void flush(agentId);
      else if (!isBusy(agent)) await flush(agentId);
      const queued = queues.get(agentId)?.some((entry) => entry.id === messageId) ?? false;
      return { messageId, status: queued ? "queued" : "dispatched" };
    },

    async clearAgent(agentId) {
      // Before the start the file is not read, so a write would empty it; the start's flush drops the agent's texts.
      if (state !== "started") return;
      await drop(agentId);
    },

    async start() {
      if (state !== "new") return;
      for (const record of await store.list()) {
        if ("dispatchedAt" in record) remember([record]);
        else queues.set(record.agentId, [...(queues.get(record.agentId) ?? []), record]);
      }
      unsubscribe = agentManager.subscribe(
        (event) => {
          const agent = restingCandidate(event);
          if (!agent || isBusy(agent)) return;
          const { id, lifecycle } = agent;
          // An agent known only by dispatched ids is looked at once it closes, as an archive does.
          if (queues.has(id) || (dispatched.has(id) && lifecycle === "closed")) void flush(id);
        },
        { replayState: false },
      );
      state = "started";
      for (const agentId of new Set([...queues.keys(), ...dispatched.keys()])) void flush(agentId);
    },

    async close() {
      state = "closed";
      unsubscribe?.();
      unsubscribe = null;
      for (const timer of cooling.values()) clearTimeout(timer);
      cooling.clear();
      await writes;
    },
  };
}

/** Refuses a message too long to deliver. */
function refuseUnfit(request: PluginDeliveryRequest): void {
  if (request.text.length > PLUGIN_DELIVERY_LIMITS.textChars) {
    throw new PluginDeliveryRefusedError(request.agentId, "text_too_long");
  }
}

/** One plugin's message, by its id, to one agent. */
function deliveryKey({ agentId, pluginId, messageId }: PluginDeliveryRequest): string {
  return `${agentId}\n${pluginId}\n${messageId}`;
}
