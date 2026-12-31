import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createTempDirSync } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { AgentManager } from "../agent-manager.js";
import { startAgentRun } from "../agent-prompt.js";
import {
  AgentTurnStartCanceledError,
  type AgentPromptInput,
  type AgentSession,
  type AgentStreamEvent,
} from "../agent-sdk-types.js";
import { createJsonPluginDeliveryStore, createPluginDeliveries } from "./index.js";

/**
 * An agent whose provider starts turns of its own through `push`, with the queue of plugin deliveries
 * started. `onStart` may answer a prompt in the provider's place; what it leaves to the provider runs to its end.
 */
async function createRoom(
  onStart: (prompt: AgentPromptInput) => ReturnType<AgentSession["startTurn"]> | null = () => null,
) {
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
  const instrument = (session: AgentSession) => {
    const subscribe = session.subscribe.bind(session);
    const startTurn = session.startTurn.bind(session);
    session.subscribe = (listener) => {
      push = listener;
      return subscribe(listener);
    };
    session.startTurn = (prompt, options) => {
      started.push(prompt);
      return onStart(prompt) ?? startTurn(prompt, options);
    };
    session.interrupt = () => {
      interruptBegan();
      return interruptSettled;
    };
    return session;
  };
  const createSession = client.createSession.bind(client);
  client.createSession = async (...args) => instrument(await createSession(...args));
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
    prompt: (text: string) => startAgentRun(agentManager, agentId, text, logger),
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

test.each(["the provider started by itself", "a prompt started"])(
  "an idle delivery waits behind the prompt that replaces a turn %s, though that turn fails before its interrupt settles",
  async (origin) => {
    const turnId = "replaced-turn";
    const room = await createRoom((prompt) =>
      prompt === "The first prompt" ? Promise.resolve({ turnId }) : null,
    );
    const { agentManager, agentId, started, push, deliverIdle } = room;
    const isRunning = () =>
      expect
        .poll(() => agentManager.getAgent(agentId)?.activeTurnId, { timeout: 10_000 })
        .toBe(turnId);
    if (origin === "a prompt started") await room.prompt("The first prompt");
    else push({ type: "turn_started", provider: "codex", turnId });
    await isRunning();
    started.length = 0;
    await expect(deliverIdle("Waiting mail")).resolves.toMatchObject({ status: "queued" });

    const failed = new Promise<void>((resolve) => {
      agentManager.subscribe((event) => {
        if (event.type === "agent_state" && event.agent.lifecycle === "error") resolve();
      });
    });
    const replacement = agentManager.replaceAgentRun(agentId, "The person's prompt");
    await room.interrupting;
    push({ type: "turn_failed", provider: "codex", error: "It broke", turnId });
    await failed;
    // The queue's own look at the agent, which that failure's state brought, has run once this resolves.
    await deliverIdle("More mail");
    room.settleInterrupt();
    for await (const _event of await replacement) {
      // The person's turn runs to its end.
    }

    await expect.poll(() => started.length, { timeout: 10_000 }).toBe(2);
    expect(started).toEqual(["The person's prompt", "Waiting mail\n\nMore mail"]);
  },
);

test.each([
  { end: "fails to start", error: new Error("The provider is down") },
  { end: "is canceled as it starts", error: new AgentTurnStartCanceledError() },
])(
  "an idle delivery that waited behind a prompt starts once that prompt $end",
  async ({ error }) => {
    let endStart!: () => void;
    const { started, prompt, deliverIdle } = await createRoom((text) =>
      text === "The person's prompt"
        ? new Promise((_resolve, reject) => (endStart = () => reject(error)))
        : null,
    );
    await prompt("The person's prompt");
    await expect.poll(() => started, { timeout: 10_000 }).toEqual(["The person's prompt"]);
    await expect(deliverIdle("Waiting mail")).resolves.toMatchObject({ status: "queued" });

    endStart();
    await expect
      .poll(() => started, { timeout: 10_000 })
      .toEqual(["The person's prompt", "Waiting mail"]);
  },
);
