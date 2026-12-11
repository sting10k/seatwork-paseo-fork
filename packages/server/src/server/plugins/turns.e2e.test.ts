import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { experimental_createMCPClient } from "ai";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PLUGIN_TURN_CUT_CAUSE, type PluginTurnOutcome } from "@getpaseo/plugin/server";
import { expect, onTestFinished, test } from "vitest";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentSession,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../agent/agent-sdk-types.js";
import {
  mapClaudeFailedToolCall,
  mapClaudeRunningToolCall,
} from "../agent/providers/claude/tool-call-mapper.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { readLocalCredential } from "../local-credential.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const PLUGIN_ID = "turn-seam";
const CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
} as const;

interface Recorded {
  hook: string;
  event: {
    agent: { id: string };
    turnId: string | null;
    turn: { id: string; startedAt: string; endedAt?: string };
    outcome?: PluginTurnOutcome;
    result?: {
      finalText: string | null;
      prompts: Array<{
        text: string;
        source: { kind: string; pluginId?: string; agentId?: string; event?: string };
      }>;
      items: Array<{ item: AgentTimelineItem; seqStart: number; seqEnd: number }>;
      omittedItems: number;
      rows: { epoch: string; startSeq: number; endSeq: number } | null;
    } | null;
  };
}

/**
 * A provider that answers each prompt with a fixed script of real provider items; its turn ids restart with each session, as Claude's do.
 * It also starts turns of its own, as providers do when a background task wakes them, and its close sends no end for one, as Codex's and OpenCode's do.
 */
class ScriptedSession implements AgentSession {
  readonly provider = "claude" as const;
  readonly capabilities = CAPABILITIES;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private nextTurn = 1;
  private held: string | null = null;
  private wakeOnClose = false;

  constructor(readonly id: string) {}

  async run(): Promise<never> {
    throw new Error("Scripted sessions only stream turns");
  }

  async startTurn(prompt: unknown): Promise<{ turnId: string }> {
    const turnId = `scripted-turn-${this.nextTurn++}`;
    const text = typeof prompt === "string" ? prompt : JSON.stringify(prompt);
    setTimeout(() => this.play(turnId, text), 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    yield* [];
  }

  async getRuntimeInfo() {
    return { provider: "claude" as const, sessionId: this.id, model: "scripted", modeId: null };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle {
    return { provider: "claude", sessionId: this.id };
  }

  async interrupt(): Promise<void> {
    if (!this.held) return;
    const turnId = this.held;
    this.held = null;
    this.emit({ type: "turn_canceled", provider: "claude", reason: "interrupted", turnId });
  }

  async close(): Promise<void> {
    // The wake lands after the daemon decided to close the session and before it stops listening.
    if (this.wakeOnClose) {
      this.wakeOnClose = false;
      this.wake();
    }
  }

  private emit(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) callback(event);
  }

  private item(turnId: string, item: AgentTimelineItem | null): void {
    if (item) this.emit({ type: "timeline", provider: "claude", item, turnId });
  }

  /** Starts a turn no prompt asked for, running a command. */
  private wake(): string {
    const turnId = `scripted-wake-${this.nextTurn++}`;
    this.emit({ type: "turn_started", provider: "claude", turnId });
    this.item(
      turnId,
      mapClaudeRunningToolCall({ name: "Bash", callId: turnId, input: { command: "sleep 600" } }),
    );
    return turnId;
  }

  private play(turnId: string, prompt: string): void {
    this.emit({ type: "turn_started", provider: "claude", turnId });
    if (prompt.includes("wake twice")) {
      // A plugin-defined provider's turn starts reach the daemon unguarded: the second comes
      // before the first has ended.
      setTimeout(() => {
        this.wake();
        const second = this.wake();
        this.emit({ type: "turn_completed", provider: "claude", turnId: second });
      }, 0);
    }
    if (prompt.includes("wake on close")) this.wakeOnClose = true;
    if (prompt.includes("stray under turn one")) {
      // A row under the id of this session's first turn, which has ended and does not start again.
      // Invented: no provider publishes a row under an ended turn's id, nor numbers its turns again
      // in a new session (Codex's ids are its own, the others' random or namespaced per session).
      this.item("scripted-turn-1", {
        type: "user_message",
        text: "a row of a turn that never starts",
        messageId: "stray",
      });
    }
    if (prompt.includes("stray then wake")) {
      // A row under the id of a turn that never starts, then a turn of the provider's own.
      // Invented: no recording shows a row under the id of a turn that never starts.
      this.item(`scripted-stray-${this.nextTurn++}`, {
        type: "user_message",
        text: "a row of a turn that never starts",
        messageId: "stray",
      });
      setTimeout(() => {
        const wake = `scripted-wake-${this.nextTurn++}`;
        this.emit({ type: "turn_started", provider: "claude", turnId: wake });
        this.item(wake, { type: "assistant_message", text: "woke" });
        this.emit({ type: "turn_completed", provider: "claude", turnId: wake });
      }, 0);
    }
    if (prompt.includes("hold")) {
      this.held = turnId;
      this.item(
        turnId,
        mapClaudeRunningToolCall({ name: "Bash", callId: "held", input: { command: "sleep 600" } }),
      );
      return;
    }
    if (prompt.includes("work")) {
      this.item(turnId, { type: "assistant_message", text: "Checking.", messageId: "first" });
      const call = { name: "Bash", callId: "check", input: { command: "false" } };
      this.item(turnId, mapClaudeRunningToolCall(call));
      this.item(
        turnId,
        mapClaudeFailedToolCall({
          ...call,
          error: { type: "tool_result", content: "Exit code 2\nno" },
        }),
      );
      // Codex opens each later message of a turn with a Markdown rule.
      this.item(turnId, { type: "assistant_message", text: "\n\n---\n\nDone.", messageId: "last" });
    } else {
      this.item(turnId, { type: "assistant_message", text: "ok" });
    }
    this.emit({ type: "turn_completed", provider: "claude", turnId });
  }
}

class ScriptedClient implements AgentClient {
  readonly provider = "claude" as const;
  readonly capabilities = CAPABILITIES;
  private sessions = 0;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async fetchCatalog() {
    return {
      models: [{ provider: "claude", id: "scripted", label: "Scripted", isDefault: true }],
      modes: [],
    };
  }

  async createSession(): Promise<AgentSession> {
    this.sessions += 1;
    return new ScriptedSession(`scripted-session-${this.sessions}`);
  }

  async resumeSession(handle: AgentPersistenceHandle): Promise<AgentSession> {
    return new ScriptedSession(handle.sessionId);
  }
}

/** A plugin that appends every turn hook it receives to `log`, and sends prompts and reloads agents on request. */
async function createRecordingPlugin(root: string, log: string): Promise<string> {
  const directory = path.join(root, "plugin");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { appendFileSync } from "node:fs";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const send = defineRpc({
  name: "send",
  input: z.object({ agentId: z.string(), text: z.string() }),
  output: z.object({}),
});
const reload = defineRpc({
  name: "reload",
  input: z.object({ agentId: z.string(), systemPrompt: z.string() }),
  output: z.object({}),
});

export default function contribute(server) {
  const record = (hook) => (event) => {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ hook, event }) + "\\n");
  };
  for (const hook of ["agent.turn_started", "agent.turn_ended"]) {
    server.on(hook, record(hook));
  }
  server.handle(send, async ({ agentId, text }, { paseo }) => {
    await paseo.agents.ref(agentId).send(text);
    return {};
  });
  server.handle(reload, async ({ agentId, systemPrompt }, { paseo }) => {
    await paseo.agents.ref(agentId).reload({ systemPrompt });
    return {};
  });
  return () => {};
}
`,
  );
  return directory;
}

async function readRecorded(log: string, agentId: string): Promise<Recorded[]> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Recorded)
    .filter((entry) => entry.event.agent.id === agentId);
}

async function startRoom(root: string, log: string) {
  const plugin = await createRecordingPlugin(root, log);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const options = {
    paseoHomeRoot: path.join(root, "daemon"),
    staticDir: path.join(root, "static"),
    cleanup: false,
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory" as const, path: plugin, enabled: true } },
    agentClients: { ...createTestAgentClients(), claude: new ScriptedClient() },
  };
  return { options, workspace };
}

async function connect(port: number): Promise<DaemonClient> {
  const client = new DaemonClient({ url: `ws://127.0.0.1:${port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  return client;
}

async function endedTurns(log: string, agentId: string): Promise<Recorded["event"][]> {
  return (await readRecorded(log, agentId))
    .filter((entry) => entry.hook === "agent.turn_ended")
    .map((entry) => entry.event);
}

/** The tool calls among an ended turn's items. */
function toolCallItems(ended: Recorded["event"] | undefined): AgentTimelineItem[] {
  return (ended?.result?.items ?? [])
    .map(({ item }) => item)
    .filter((item) => item.type === "tool_call");
}

const runningSleep = expect.objectContaining({
  status: "running",
  detail: expect.objectContaining({ command: "sleep 600" }),
});

test("a turn's end carries a stable id and what the turn did, each prompt with its sender", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-result-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  onTestFinished(() => client.close());
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });

  await client.sendMessage(agent.id, "work");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(1);
  await client.invokePluginRpc(PLUGIN_ID, "send", { agentId: agent.id, text: "plain" });
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(2);
  // The rows the end names are exactly the turn's history.
  const [work] = await endedTurns(log, agent.id);
  const { rows, items } = work!.result!;
  const page = await client.fetchAgentTimeline(agent.id, {
    direction: "after",
    cursor: { epoch: rows!.epoch, seq: rows!.startSeq - 1 },
    limit: items.length,
  });
  expect(page.entries.map((entry) => entry.item.type)).toEqual(items.map(({ item }) => item.type));
  expect(page.entries.at(-1)?.seqEnd).toBe(rows!.endSeq);
  // A new session numbers its turns from one again.
  await client.refreshAgent(agent.id);
  await client.sendMessage(agent.id, "plain again");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(3);

  const recorded = await readRecorded(log, agent.id);
  const [, plain, again] = await endedTurns(log, agent.id);
  const started = recorded.filter((entry) => entry.hook === "agent.turn_started");
  expect(started.map((entry) => entry.event.turn)).toEqual(
    [work, plain, again].map((ended) => ({ id: ended!.turn.id, startedAt: ended!.turn.startedAt })),
  );
  expect(new Set([work, plain, again].map((ended) => ended!.turn.id)).size).toBe(3);
  expect(work!.turnId).toBe(again!.turnId);

  expect(work!.outcome).toEqual({ kind: "completed" });
  expect(work!.result).toMatchObject({
    finalText: "Done.",
    prompts: [{ text: "work", source: { kind: "person" } }],
    omittedItems: 0,
  });
  expect(toolCallItems(work)).toEqual([
    expect.objectContaining({
      name: "Bash",
      status: "failed",
      detail: expect.objectContaining({ command: "false", exitCode: 2 }),
    }),
  ]);
  expect(work!.result!.items.map(({ item }) => item.type)).toEqual([
    "user_message",
    "assistant_message",
    "tool_call",
    "assistant_message",
  ]);
  expect(plain!.result!.prompts).toEqual([
    expect.objectContaining({ text: "plain", source: { kind: "plugin", pluginId: PLUGIN_ID } }),
  ]);
}, 60_000);

test("Seatwork fork (S1): a named child's finish notice opens its creator's turn, as a prompt from the child by its id", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-notice-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  onTestFinished(() => client.close());
  const lead = await client.createAgent({ provider: "claude", cwd: workspace, title: "Lead" });
  const url = new URL("/mcp/agents", `http://127.0.0.1:${daemon.port}`);
  url.searchParams.set("callerAgentId", lead.id);
  const headers = { Authorization: `Bearer ${readLocalCredential(daemon.paseoHome)}` };
  const mcp = await experimental_createMCPClient({
    transport: new StreamableHTTPClientTransport(url, { requestInit: { headers } }),
  });
  onTestFinished(() => mcp.close());
  const callTool: (input: {
    name: string;
    args: Record<string, unknown>;
  }) => Promise<{ structuredContent?: Record<string, unknown> }> = Reflect.get(
    mcp,
    "callTool",
  ).bind(mcp);

  const created = await callTool({
    name: "create_agent",
    args: { title: "Child", provider: "claude/scripted", initialPrompt: "work" },
  });
  const childId = String(created.structuredContent?.agentId);
  await expect
    .poll(async () => (await endedTurns(log, lead.id)).length, { timeout: 20_000 })
    .toBe(1);

  const [opened] = await endedTurns(log, lead.id);
  expect(opened!.result!.prompts).toEqual([
    expect.objectContaining({
      // The prompt carries the notice's text, which names the child.
      text: expect.stringContaining(childId),
      source: { kind: "agent", agentId: childId, event: "finished" },
    }),
  ]);
}, 60_000);

test("a turn running when the daemon stops ends as canceled with the turn's id and what it did", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-close-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });

  await client.sendMessage(agent.id, "hold");
  await expect
    .poll(async () =>
      (await readRecorded(log, agent.id)).some((entry) => entry.hook === "agent.turn_started"),
    )
    .toBe(true);
  await client.close();
  await daemon.daemon.stop();

  const started = (await readRecorded(log, agent.id)).find(
    (entry) => entry.hook === "agent.turn_started",
  );
  const ended = await endedTurns(log, agent.id);
  expect(ended).toEqual([
    expect.objectContaining({
      turn: expect.objectContaining({ id: started!.event.turn.id }),
      outcome: {
        kind: "canceled",
        reason: expect.any(String),
        cause: PLUGIN_TURN_CUT_CAUSE.agentClosed,
      },
    }),
  ]);
  expect(toolCallItems(ended[0])).toEqual([runningSleep]);
}, 60_000);

test("after a daemon stops without closing a running turn, its next start ends that turn once", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-restart-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const crashed = path.join(root, "agents-at-crash");

  const first = await createTestPaseoDaemon(options);
  const client = await connect(first.port);
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });
  await client.sendMessage(agent.id, "hold");
  await expect
    .poll(async () =>
      (await readRecorded(log, agent.id)).some((entry) => entry.hook === "agent.turn_started"),
    )
    .toBe(true);
  await first.daemon.agentManager.flush();
  await first.daemon.agentStorage.flush();
  // What a crash leaves on disk: the records as they were while the turn ran. The clean stop
  // below ends the turn too; putting the records back makes the next start find it cut.
  await cp(first.config.agentStoragePath, crashed, { recursive: true });
  await client.close();
  await first.daemon.stop();
  await rm(first.config.agentStoragePath, { recursive: true, force: true });
  await cp(crashed, first.config.agentStoragePath, { recursive: true });
  const started = (await readRecorded(log, agent.id)).find(
    (entry) => entry.hook === "agent.turn_started",
  );
  const before = (await endedTurns(log, agent.id)).length;

  const second = await createTestPaseoDaemon(options);
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(before + 1);
  await second.daemon.stop();
  const third = await createTestPaseoDaemon(options);
  onTestFinished(() => third.close());
  // A plugin receives hooks in order: once a later turn of another agent ends, any repeat came first.
  const later = await connect(third.port);
  onTestFinished(() => later.close());
  const other = await later.createAgent({ provider: "claude", cwd: workspace, title: "Other" });
  await later.sendMessage(other.id, "plain");
  await expect
    .poll(async () => (await endedTurns(log, other.id)).length, { timeout: 20_000 })
    .toBe(1);

  const ended = (await endedTurns(log, agent.id)).slice(before);
  expect(ended).toEqual([
    expect.objectContaining({
      turnId: started!.event.turnId,
      turn: expect.objectContaining({
        id: started!.event.turn.id,
        startedAt: started!.event.turn.startedAt,
      }),
      outcome: {
        kind: "canceled",
        reason: expect.any(String),
        cause: PLUGIN_TURN_CUT_CAUSE.daemonRestarted,
      },
      result: null,
    }),
  ]);
}, 90_000);

test("Seatwork fork (S1): rows kept under the id of a turn not started are not given to another turn that starts next", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-stray-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  onTestFinished(() => client.close());
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });

  await client.sendMessage(agent.id, "stray then wake");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(2);

  const [asked, woke] = await endedTurns(log, agent.id);
  expect(asked!.result!.prompts).toEqual([
    expect.objectContaining({ text: "stray then wake", source: { kind: "person" } }),
  ]);
  expect(woke).toMatchObject({ outcome: { kind: "completed" }, result: { finalText: "woke" } });
  expect(woke!.result!.prompts).toEqual([]);
}, 60_000);

test("Seatwork fork (S1): rows kept for a turn a closed runtime never started are not given to a turn of its next session under the same id", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-stray-close-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  onTestFinished(() => client.close());
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });

  await client.sendMessage(agent.id, "plain");
  await client.sendMessage(agent.id, "stray under turn one");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(2);
  await client.refreshAgent(agent.id);
  await client.sendMessage(agent.id, "plain again");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(3);

  const [first, , again] = await endedTurns(log, agent.id);
  expect(again!.turnId).toBe(first!.turnId);
  expect(again!.result!.prompts).toEqual([
    expect.objectContaining({ text: "plain again", source: { kind: "person" } }),
  ]);
}, 60_000);

test("a turn a provider starts before its last turn ended ends that turn as superseded, with what it did", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-superseded-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  onTestFinished(() => client.close());
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });

  await client.sendMessage(agent.id, "wake twice");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(3);

  const started = (await readRecorded(log, agent.id))
    .filter((entry) => entry.hook === "agent.turn_started")
    .map((entry) => entry.event);
  const [, superseded, last] = await endedTurns(log, agent.id);
  expect(started).toHaveLength(3);
  expect(superseded).toMatchObject({
    turn: { id: started[1]!.turn.id },
    outcome: { kind: "canceled", cause: PLUGIN_TURN_CUT_CAUSE.turnSuperseded },
  });
  expect(toolCallItems(superseded)).toEqual([runningSleep]);
  expect(last).toMatchObject({ turn: { id: started[2]!.turn.id }, outcome: { kind: "completed" } });
}, 60_000);

test("a turn the provider starts while a plugin reloads the agent ends as cut by the reload", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-seam-reloaded-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const { options, workspace } = await startRoom(root, log);
  const daemon = await createTestPaseoDaemon(options);
  onTestFinished(() => daemon.close());
  const client = await connect(daemon.port);
  onTestFinished(() => client.close());
  const agent = await client.createAgent({ provider: "claude", cwd: workspace, title: "Seat" });
  await client.sendMessage(agent.id, "wake on close");
  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(1);

  // The agent is idle, so the reload is not refused; the woken turn starts after that check.
  await client.invokePluginRpc(PLUGIN_ID, "reload", {
    agentId: agent.id,
    systemPrompt: "You are the seat.",
  });

  await expect
    .poll(async () => (await endedTurns(log, agent.id)).length, { timeout: 20_000 })
    .toBe(2);
  const woken = (await readRecorded(log, agent.id)).filter(
    (entry) => entry.hook === "agent.turn_started",
  )[1]!.event;
  const ended = await endedTurns(log, agent.id);
  expect(ended[1]).toMatchObject({
    turn: { id: woken.turn.id },
    outcome: { kind: "canceled", cause: PLUGIN_TURN_CUT_CAUSE.agentReloaded },
  });
  expect(toolCallItems(ended[1])).toEqual([runningSleep]);
}, 60_000);
