import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createTempDirSync } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { AgentManager } from "../agent-manager.js";
import type { AgentPromptInput, AgentStreamEvent } from "../agent-sdk-types.js";
import { createJsonPluginDeliveryStore, createPluginDeliveries } from "./index.js";

/** An agent whose provider starts turns of its own through `push`, with the queue of plugin deliveries started. */
async function createRoom() {
  const workdir = createTempDirSync("plugin-delivery-");
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(join(workdir, "agents"), logger);
  const started: AgentPromptInput[] = [];
  let push!: (event: AgentStreamEvent) => void;
  let interruptBegan!: () => void;
  const interrupting = new Promise<void>((resolve) => (interruptBegan = resolve));
  let settleInterrupt!: () => void;
  const interruptSettled = new Promise<void>((resolve) => (settleInterrupt = resolve));

  const client = createTestAgentClient("codex");
  const createSession = client.createSession.bind(client);
  client.createSession = async (...args) => {
    const session = await createSession(...args);
    const subscribe = session.subscribe.bind(session);
    const startTurn = session.startTurn.bind(session);
    session.subscribe = (listener) => {
      push = listener;
      return subscribe(listener);
    };
    session.startTurn = (prompt, options) => {
      started.push(prompt);
      return startTurn(prompt, options);
    };
    session.interrupt = () => {
      interruptBegan();
      return interruptSettled;
    };
    return session;
  };
  const agentManager = new AgentManager({
    clients: { codex: client },
    registry: agentStorage,
    logger,
  });
  const deliveries = createPluginDeliveries({
    agentManager,
    agentStorage,
    store: createJsonPluginDeliveryStore(workdir),
    logger,
  });
  await deliveries.start();
  const { id: agentId } = await agentManager.createAgent(
    { provider: "codex", cwd: workdir },
    undefined,
    { workspaceId: undefined },
  );
  onTestFinished(async () => {
    settleInterrupt();
    await deliveries.close();
    await agentManager.closeAgent(agentId);
    await agentManager.flush();
  });
  return {
    agentManager,
    agentId,
    started,
    interrupting,
    settleInterrupt,
    push: (event: AgentStreamEvent) => push(event),
    deliverIdle: (text: string) =>
      deliveries.deliver({ agentId, pluginId: "mail", text, when: "idle" }),
    async startOwnTurn() {
      push({ type: "turn_started", provider: "codex", turnId: "its-own-turn" });
      await expect
        .poll(() => agentManager.getAgent(agentId)?.lifecycle, { timeout: 10_000 })
        .toBe("running");
    },
  };
}

test("an idle delivery waits out a turn the provider started by itself, and starts once it ends", async () => {
  const { started, push, deliverIdle, startOwnTurn } = await createRoom();
  await startOwnTurn();
  await expect(deliverIdle("Waiting mail")).resolves.toMatchObject({ status: "queued" });
  expect(started).toEqual([]);
  push({ type: "turn_completed", provider: "codex", turnId: "its-own-turn" });
  await expect.poll(() => started, { timeout: 10_000 }).toEqual(["Waiting mail"]);
});

test("an idle delivery waits behind the prompt that replaces a turn, though that turn fails before its interrupt settles", async () => {
  const room = await createRoom();
  const { agentManager, agentId, started, push, deliverIdle } = room;
  await room.startOwnTurn();
  await expect(deliverIdle("Waiting mail")).resolves.toMatchObject({ status: "queued" });

  const failed = new Promise<void>((resolve) => {
    agentManager.subscribe((event) => {
      if (event.type === "agent_state" && event.agent.lifecycle === "error") resolve();
    });
  });
  const replacement = agentManager.replaceAgentRun(agentId, "The person's prompt");
  await room.interrupting;
  push({ type: "turn_failed", provider: "codex", error: "It broke", turnId: "its-own-turn" });
  await failed;
  // The queue's own look at the agent, which that failure's state brought, has run once this resolves.
  await deliverIdle("More mail");
  room.settleInterrupt();
  for await (const _event of await replacement) {
    // The person's turn runs to its end.
  }

  await expect.poll(() => started.length, { timeout: 10_000 }).toBe(2);
  expect(started).toEqual(["The person's prompt", "Waiting mail\n\nMore mail"]);
});
