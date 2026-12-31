import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { AgentManager } from "./agent-manager.js";
import type { AgentClient, AgentSession, AgentStreamEvent } from "./agent-sdk-types.js";
import { answerAgentReloadRequest } from "./agent-reload.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import type { ClaudeQueryInput } from "./providers/claude/query.js";
import { FakeClaudeSdk } from "./providers/claude/test-rewind-claude-sdk.js";
import { CodexAppServerAgentSession } from "./providers/codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
} from "./providers/codex/test-utils/fake-app-server.js";
import { createTempDirSync } from "../../test-utils/temp-dir.js";

interface Launch {
  systemPrompt: unknown;
  resume: string | undefined;
}

const REPORTED_SESSION = "session-reported-at-launch";

/**
 * The real Claude client, its SDK query stood in for as `agent.prompt-snapshot.test.ts` does (a
 * query that stays open and answers every prompt); availability and catalog come from the fake
 * client, so no Claude Code binary is looked up. `inFirstTurn` is what Claude sends before its
 * first answer, and `send` has the running query say something between turns.
 */
function createClaudeClient(inFirstTurn: Array<Record<string, unknown>> = []): {
  client: AgentClient;
  launches: Launch[];
  send: (...frames: Array<Record<string, unknown>>) => void;
} {
  const launches: Launch[] = [];
  let send: (...frames: Array<Record<string, unknown>>) => void = () => undefined;
  let turn = 0;
  const queryFactory = vi.fn(({ prompt, options }: ClaudeQueryInput) => {
    launches.push({ systemPrompt: options.systemPrompt, resume: options.resume });
    // Invented, as upstream's harness plays it: no recording the fork holds shows these frames.
    // Claude Code reports the session it resumed, or the one Paseo asked for, then echoes the
    // prompt, answers and ends the turn with a result.
    const sessionId = options.resume ?? options.sessionId ?? REPORTED_SESSION;
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const closed = { value: false };
    const wake = () => waiters.shift()?.();
    send = (...frames) => {
      queued.push(...frames);
      wake();
    };
    void (async () => {
      for await (const sent of prompt as AsyncIterable<{ uuid?: unknown }>) {
        turn += 1;
        queued.push(
          {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
            model: "opus",
          },
          {
            type: "user",
            uuid: String(sent.uuid),
            session_id: sessionId,
            message: { role: "user", content: [{ type: "text", text: "prompt" }] },
          },
          ...(turn === 1 ? inFirstTurn : []),
          {
            type: "assistant",
            uuid: `assistant-${turn}`,
            session_id: sessionId,
            message: { id: `assistant-${turn}`, role: "assistant", content: "done" },
          },
          {
            type: "result",
            subtype: "success",
            session_id: sessionId,
            usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
            total_cost_usd: 0,
          },
        );
        wake();
      }
      closed.value = true;
      wake();
    })();
    return {
      next: async () => {
        while (queued.length === 0 && !closed.value) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        return queued.length === 0
          ? { done: true, value: undefined }
          : { done: false, value: queued.shift() };
      },
      return: async () => {
        closed.value = true;
        wake();
        return { done: true, value: undefined };
      },
      interrupt: async () => undefined,
      close: () => {
        closed.value = true;
        wake();
      },
      setPermissionMode: async () => undefined,
      setModel: async () => undefined,
      applyFlagSettings: async () => undefined,
      supportedModels: async () => [{ value: "opus", displayName: "Opus" }],
      supportedCommands: async () => [],
      rewindFiles: async () => ({ canRewind: true }),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  const claude = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: queryFactory as never,
    resolveBinary: async () => "/test/claude/bin",
    rewindSdk: new FakeClaudeSdk(),
  });
  const fake = createTestAgentClient("claude");
  const client: AgentClient = {
    provider: "claude",
    capabilities: claude.capabilities,
    createSession: (config, context, options) => claude.createSession(config, context, options),
    resumeSession: (handle, config, context, options) =>
      claude.resumeSession(handle, config, context, options),
    isAvailable: () => fake.isAvailable(),
    fetchCatalog: (options) => fake.fetchCatalog(options),
  };
  return { client, launches, send: (...frames) => send(...frames) };
}

const PROMPT = "Write the tests first.";
const preset = (append: string) => ({ type: "preset", preset: "claude_code", append });

test.each([
  {
    reloaded: "Review the diff, then report.",
    resumedWith: { ...preset("Review the diff, then report."), snapshot: false },
  },
  { reloaded: PROMPT, resumedWith: preset(PROMPT) },
])(
  "agent.reload: a live Claude agent reloaded with $reloaded resumes its conversation, keeping Claude Code's recorded prompt only while the prompt is the same",
  async ({ reloaded, resumedWith }) => {
    const workdir = createTempDirSync("agent-reload-");
    const logger = createTestLogger();
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const { client, launches } = createClaudeClient();
    const manager = new AgentManager({ clients: { claude: client }, registry: storage, logger });
    onTestFinished(() => manager.flush());

    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, systemPrompt: PROMPT },
      undefined,
      { workspaceId: undefined },
    );
    await manager.runAgent(agent.id, "first");
    const answer = await answerAgentReloadRequest(
      { agentManager: manager, agentStorage: storage },
      { agentId: agent.id, systemPrompt: reloaded, requestId: "reload-1" },
    );
    expect(answer).toMatchObject({ appliedTo: "live_session", error: null });
    await manager.runAgent(agent.id, "after the reload");

    expect(launches).toEqual([
      { systemPrompt: preset(PROMPT), resume: undefined },
      { systemPrompt: resumedWith, resume: REPORTED_SESSION },
    ]);
  },
);

/** An agent on `client` whose first turn has ended, and `agent.reload` asked of it as a plugin's session asks. */
async function createAgentAtRest(client: AgentClient, endFirstTurn?: () => Promise<void>) {
  const workdir = createTempDirSync("agent-reload-");
  const logger = createTestLogger();
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const manager = new AgentManager({
    clients: { [client.provider]: client },
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent(
    { provider: client.provider, cwd: workdir, systemPrompt: PROMPT },
    undefined,
    { workspaceId: undefined },
  );
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
  });
  const ran = manager.runAgent(agent.id, "start the work and leave it running");
  await endFirstTurn?.();
  await ran;
  return {
    manager,
    agentId: agent.id,
    lifecycle: () => manager.getAgent(agent.id)?.lifecycle,
    async reload() {
      const { appliedTo, code } = await answerAgentReloadRequest(
        { agentManager: manager, agentStorage: storage },
        { agentId: agent.id, systemPrompt: "Review the diff.", requestId: "reload-1" },
      );
      return { appliedTo, code };
    },
  };
}

const REFUSED = { appliedTo: null, code: "agent_running" };
const RELOADED = { appliedTo: "live_session", code: null };

test("agent.reload: a Claude agent at rest is refused while its background shell runs and until the turn its end wakes is over, and its process lives on", async () => {
  const shell = { task_id: "task-1", task_type: "local_bash", description: "npm test" };
  const { client, launches, send } = createClaudeClient([
    { type: "system", subtype: "background_tasks_changed", tasks: [shell] },
  ]);
  const agent = await createAgentAtRest(client);

  expect(agent.lifecycle()).toBe("idle");
  expect(await agent.reload()).toEqual(REFUSED);

  // The roster empties before Claude hands the shell's end to the model.
  send({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  await expect
    .poll(() => agent.manager.listAgentBackgroundWork(agent.agentId), { timeout: 10_000 })
    .toEqual([]);
  expect(agent.lifecycle()).toBe("idle");
  expect(await agent.reload()).toEqual(REFUSED);

  send(
    { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed" },
    { type: "system", subtype: "init", session_id: REPORTED_SESSION, model: "opus" },
    {
      type: "assistant",
      message: { id: "woken", role: "assistant", content: [{ type: "text", text: "It passed." }] },
    },
    { type: "result", subtype: "success", usage: { input_tokens: 1, output_tokens: 1 } },
  );
  await expect
    .poll(async () => JSON.stringify(await agent.manager.fetchTimeline(agent.agentId)), {
      timeout: 10_000,
    })
    .toContain("It passed.");
  await expect.poll(() => agent.lifecycle(), { timeout: 10_000 }).toBe("idle");
  expect(launches).toHaveLength(1);
  expect(await agent.reload()).toEqual(RELOADED);
});

const roster = (...tasks: Array<Record<string, unknown>>) => ({
  type: "system",
  subtype: "background_tasks_changed",
  tasks,
});

const WATCHER = { task_id: "watch-1", task_type: "local_bash", description: "watch files" };

test.each(
  ["ambient", "awaited"].flatMap((mark) => {
    const marked = roster({ ...WATCHER, [mark]: true });
    return [
      { mark, when: "while it is listed", inFirstTurn: [marked], leaves: false, turns: 0 },
      {
        mark,
        when: "once it left the list without a notification",
        inFirstTurn: [marked],
        leaves: true,
        turns: 0,
      },
      {
        mark,
        when: "one more turn after it left so",
        inFirstTurn: [marked],
        leaves: true,
        turns: 1,
      },
      {
        mark,
        when: "once it left so, marked only after it was first listed",
        inFirstTurn: [roster(WATCHER), marked],
        leaves: true,
        turns: 0,
      },
    ];
  }),
)(
  "agent.reload: a Claude task marked $mark refuses no reload $when",
  async ({ inFirstTurn, leaves, turns }) => {
    const { client, send } = createClaudeClient(inFirstTurn);
    const { manager, agentId, reload } = await createAgentAtRest(client);
    const listed = () => manager.listAgentBackgroundWork(agentId).length;
    expect(listed()).toBe(1);
    if (leaves) {
      send(roster());
      await expect.poll(listed, { timeout: 10_000 }).toBe(0);
    }
    for (let turn = 0; turn < turns; turn += 1) await manager.runAgent(agentId, "one more turn");
    expect(await reload()).toEqual(RELOADED);
  },
);

/** The real Codex session over fake app-servers, one for each opening; `terminals` answers what still runs. */
function createCodexClient(terminals: () => unknown) {
  const appServers: FakeCodexAppServer[] = [];
  const open = async (
    config: ConstructorParameters<typeof CodexAppServerAgentSession>[0],
    handle: ConstructorParameters<typeof CodexAppServerAgentSession>[1],
  ): Promise<AgentSession> => {
    const appServer = createFakeCodexAppServer({
      "thread/backgroundTerminals/list": terminals,
    });
    appServers.push(appServer);
    const session = new CodexAppServerAgentSession(
      config,
      handle,
      createTestLogger(),
      async () => appServer.child,
    );
    await session.connect();
    return session;
  };
  const client = createTestAgentClient("codex");
  client.createSession = (config) => open(config, null);
  client.resumeSession = (handle, config) =>
    open({ provider: "codex", cwd: process.cwd(), ...config }, handle);
  return {
    client,
    appServers,
    async endFirstTurn() {
      const [appServer] = appServers;
      await appServer!.waitForTurnStart();
      appServer!.startsTurn({ threadId: "thread-1", turnId: "fake-turn-1" });
      appServer!.completeTurn({ threadId: "thread-1" });
    },
  };
}

test("agent.reload: a Codex agent at rest is refused while a command outlives its turn, before its inventory says so and after, and reloads once the command ended", async () => {
  let running = [{ itemId: "exec-1", processId: "123", command: "npm test" }];
  let answerInventory!: () => void;
  const inventoryAsked = new Promise<void>((resolve) => (answerInventory = resolve));
  const { client, appServers, endFirstTurn } = createCodexClient(async () => {
    await inventoryAsked;
    return { data: running, nextCursor: null };
  });
  const agent = await createAgentAtRest(client, endFirstTurn);

  expect(agent.lifecycle()).toBe("idle");
  expect(agent.manager.listAgentBackgroundWork(agent.agentId)).toEqual([]);
  expect(await agent.reload()).toEqual(REFUSED);
  answerInventory();
  await expect
    .poll(() => agent.manager.listAgentBackgroundWork(agent.agentId), { timeout: 10_000 })
    .toMatchObject([{ command: "npm test" }]);
  expect(await agent.reload()).toEqual(REFUSED);
  expect(appServers).toHaveLength(1);

  running = [];
  await expect.poll(agent.reload, { timeout: 15_000, interval: 250 }).toEqual(RELOADED);
  expect(appServers).toHaveLength(2);
}, 30_000);

const subagent = (status: "running" | "completed"): AgentStreamEvent => ({
  type: "provider_subagent",
  provider: "codex",
  event: { type: "upsert", id: "child-1", title: "Child", status },
});

test.each<{
  work: string;
  started: AgentStreamEvent;
  ended: AgentStreamEvent;
  tellsWakeups?: boolean;
}>([
  { work: "subagent", started: subagent("running"), ended: subagent("completed") },
  {
    work: "subagent, and says nothing will wake it,",
    started: subagent("running"),
    ended: subagent("completed"),
    tellsWakeups: true,
  },
  {
    work: "background shell",
    started: {
      type: "background_work",
      provider: "codex",
      items: [{ id: "bash-1", kind: "shell", description: "npm test" }],
    },
    ended: { type: "background_work", provider: "codex", items: [] },
  },
])(
  "agent.reload: an agent whose provider only reports a running $work is refused until the report says it ended",
  async ({ started, ended, tellsWakeups }) => {
    const client = createTestAgentClient("codex");
    const createSession = client.createSession.bind(client);
    let push!: (event: AgentStreamEvent) => void;
    client.createSession = async (...args) => {
      const session = await createSession(...args);
      const subscribe = session.subscribe.bind(session);
      session.subscribe = (listener) => {
        push = listener;
        return subscribe(listener);
      };
      if (tellsWakeups) session.hasPendingWakeup = () => false;
      return session;
    };
    const agent = await createAgentAtRest(client);
    const isWorking = async () =>
      agent.manager.listAgentBackgroundWork(agent.agentId).length > 0 ||
      (await agent.manager.listProviderSubagentActivity()).length > 0;

    push(started);
    await expect.poll(isWorking, { timeout: 10_000 }).toBe(true);
    expect(agent.lifecycle()).toBe("idle");
    expect(await agent.reload()).toEqual(REFUSED);
    push(ended);
    await expect.poll(isWorking, { timeout: 10_000 }).toBe(false);
    expect(await agent.reload()).toEqual(RELOADED);
  },
);

test.each<{ probe: string; canStopRuntime: () => Promise<boolean> }>([
  { probe: "fails", canStopRuntime: () => Promise.reject(new Error("The process is gone")) },
  { probe: "never answers", canStopRuntime: () => new Promise(() => undefined) },
])(
  "agent.reload: an agent whose provider's word on stopping its process $probe is refused, and still takes a prompt",
  async ({ canStopRuntime }) => {
    const client = createTestAgentClient("codex");
    const createSession = client.createSession.bind(client);
    client.createSession = async (...args) =>
      Object.assign(await createSession(...args), { canStopRuntime });
    const agent = await createAgentAtRest(client);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const answer = agent.reload();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await answer).toEqual(REFUSED);
    vi.useRealTimers();

    await agent.manager.runAgent(agent.agentId, "after the refusal");
    expect(agent.lifecycle()).toBe("idle");
  },
);
