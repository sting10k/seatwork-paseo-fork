import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, onTestFinished, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import type { AgentSession, AgentStreamEvent } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";

const INIT = {
  type: "system",
  subtype: "init",
  session_id: "background-work",
  claude_code_version: "2.1.292",
  permissionMode: "default",
};
const RESULT = {
  type: "result",
  subtype: "success",
  usage: { input_tokens: 1, output_tokens: 1 },
  total_cost_usd: 0,
};
const MONITOR_STARTED = {
  type: "system",
  subtype: "background_tasks_changed",
  tasks: [{ task_id: "monitor", task_type: "monitor_mcp", description: "watch build" }],
};
const ROSTER_EMPTIED = { type: "system", subtype: "background_tasks_changed", tasks: [] };
const MONITOR_NOTIFIED = {
  type: "system",
  subtype: "task_notification",
  task_id: "monitor",
  status: "completed",
  output_file: "",
  summary: "build finished",
};
const IDLE = { type: "system", subtype: "session_state_changed", state: "idle" };

/**
 * A Claude session over a scripted SDK stream: `push` hands the session one SDK message and
 * resolves once the session has taken it in. The SDK Query is injected through the production
 * adapter's launch port, as upstream's runtime-safety test does.
 */
async function startSession() {
  let wake: (() => void) | undefined;
  const channel = { closed: false };
  const queue: Array<{ message: SDKMessage; consumed(): void }> = [];
  const pump = (async function* () {
    while (!channel.closed) {
      const entry = queue.shift();
      if (!entry) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      yield entry.message;
      entry.consumed();
    }
  })();
  const end = () => {
    channel.closed = true;
    wake?.();
  };
  let nativeInput!: AsyncIterator<SDKUserMessage>;
  let connected!: () => void;
  const connection = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const query = {
    next: () => pump.next(),
    return: async () => {
      end();
      return pump.return(undefined);
    },
    close: end,
    interrupt: async () => {},
    setPermissionMode: async () => {},
    setModel: async () => {},
    supportedModels: async () => [],
    supportedCommands: async () => [],
    [Symbol.asyncIterator]() {
      return this;
    },
  } as unknown as Query;
  const session: AgentSession = await new ClaudeAgentClient({
    logger: createTestLogger(),
    resolveBinary: async () => "/test/claude/bin",
    queryFactory: ({ prompt }) => {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      nativeInput = prompt[Symbol.asyncIterator]();
      connected();
      return query;
    },
  }).createSession({ provider: "claude", cwd: process.cwd() });
  onTestFinished(() => session.close());
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  const push = (message: unknown) =>
    new Promise<void>((consumed) => {
      queue.push({ message: message as SDKMessage, consumed });
      wake?.();
    });
  /** Runs one foreground turn that starts a background Monitor. */
  const startMonitorTurn = async (
    options: { lifecycle?: false; duringTurn?: (turnId: string) => Promise<void> } = {},
  ) => {
    const { turnId } = await session.startTurn("watch the build in the background");
    await connection;
    const input = await nativeInput.next();
    if (options.lifecycle !== false) {
      await push({ type: "command_lifecycle", command_uuid: input.value.uuid, state: "started" });
    }
    await push(INIT);
    await push(MONITOR_STARTED);
    await options.duringTurn?.(turnId);
    await push(RESULT);
  };
  const settled = () => events.filter((event) => event.type === "background_work_settled");
  return { session, push, startMonitorTurn, settled };
}

test("work a turn left running is pending until its notification, and the turn it wakes needs no settled notice", async () => {
  const { session, push, startMonitorTurn, settled } = await startSession();
  await startMonitorTurn();
  expect(session.hasPendingBackgroundWork?.()).toBe(true);

  await push(ROSTER_EMPTIED);
  expect(session.hasPendingBackgroundWork?.()).toBe(true);
  await push(MONITOR_NOTIFIED);
  expect(session.hasPendingBackgroundWork?.()).toBe(false);
  // Claude wakes the agent with the notification; that turn's end tells the daemon.
  await push(INIT);
  await push(RESULT);
  await push(IDLE);
  expect(settled()).toEqual([]);
});

test("work that settles with no turn after it is announced once, when Claude reports it is idle", async () => {
  const { session, push, startMonitorTurn, settled } = await startSession();
  await startMonitorTurn();
  await push(ROSTER_EMPTIED);
  await push(MONITOR_NOTIFIED);
  expect(settled()).toEqual([]);

  await push(IDLE);
  expect(settled()).toHaveLength(1);
  await push(IDLE);
  expect(settled()).toHaveLength(1);
  expect(session.hasPendingBackgroundWork?.()).toBe(false);
});

test("work that settles behind a steer Claude never reported reading is announced once Claude reports it is idle", async () => {
  const { session, push, startMonitorTurn, settled } = await startSession();
  // A CLI without command_lifecycle frames names no message it reads, so the steer stays waiting.
  await startMonitorTurn({
    lifecycle: false,
    duringTurn: async (turnId) => {
      await expect(
        session.steerActiveTurn!("and tell me when it is done", { expectedTurnId: turnId }),
      ).resolves.toMatchObject({ status: "accepted" });
    },
  });
  expect(session.hasPendingBackgroundWork?.()).toBe(true);
  await push(ROSTER_EMPTIED);
  await push(MONITOR_NOTIFIED);
  expect(settled()).toEqual([]);

  await push(IDLE);
  expect(settled()).toHaveLength(1);
  expect(session.hasPendingBackgroundWork?.()).toBe(false);
});

test("a closed session has no work pending", async () => {
  const { session, startMonitorTurn } = await startSession();
  await startMonitorTurn();
  await session.close();
  expect(session.hasPendingBackgroundWork?.()).toBe(false);
});
