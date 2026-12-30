import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { experimental_createMCPClient } from "ai";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, onTestFinished, test } from "vitest";
import type {
  AgentClient,
  AgentPermissionRequest,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentSession,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { ClaudeAgentClient } from "../agent/providers/claude/agent.js";
import { CLAUDE_MCP_SERVERS_VIA_INITIALIZE_MIN_VERSION } from "../agent/providers/claude/model-manifest.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

const PLUGIN_ID = "finish-seam";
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
/** Longer than agent messages wait before they reach a creator, so a finish notice would have landed. */
const NOTICE_WINDOW_MS = 3_000;
const BACKGROUND_PROMPT = "Run the checks in the background";
const OPEN_PROMPT = "Work until you are done";
const STOPPABLE_PROMPT = "Start the checks in the background and keep working";
const FAILING_PROMPT = "Start the checks in the background, then hit the plan's limit";
const CLOSING_PROMPT = "Work on, and answer a Stop only once closed";
const ASKING_PROMPT = "Ask before you run the checks in the background";

interface Recorded {
  hook: string;
  event: {
    agent: { id: string };
    turn?: { id: string };
    outcome?: { kind: string; error?: { message: string } };
    result?: { prompts: Array<{ text: string }> } | null;
  };
}

function promptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") return prompt;
  return prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/**
 * A provider whose turns can leave background work running, as Claude's background shells, Monitors
 * and sub-agents do. It reports that work through the session method the daemon reads, and its end
 * the way Claude's does: a wake-up turn no prompt asked for, a settled notice with no turn, or a
 * runtime exit between turns.
 */
class BackgroundSession implements AgentSession {
  readonly provider = "claude" as const;
  readonly capabilities = { ...CAPABILITIES, supportsRewindConversation: true };
  readonly prompts: string[] = [];
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private nextTurn = 1;
  private pending = false;
  private openTurnId: string | null = null;
  private stoppableTurnId: string | null = null;
  private closingTurnId: string | null = null;
  private asking: { turnId: string; request: AgentPermissionRequest } | null = null;
  private markClosed!: () => void;
  private readonly closed = new Promise<void>((resolve) => {
    this.markClosed = resolve;
  });
  interruptRequested = false;
  rewound = false;

  constructor(readonly id: string) {}

  hasPendingBackgroundWork(): boolean {
    return this.pending;
  }

  async run(): Promise<never> {
    throw new Error("Background sessions only stream turns");
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: { clientMessageId?: string },
  ): Promise<{ turnId: string }> {
    const turnId = `background-turn-${this.nextTurn++}`;
    const text = promptText(prompt);
    const index = this.prompts.push(text);
    setTimeout(() => this.play(turnId, text, `message-${index}`, options?.clientMessageId), 0);
    return { turnId };
  }

  /** Models Claude's steerable session so canSteer is true; held agents have no active turn to join. */
  async steerActiveTurn(): Promise<{ status: "unavailable" }> {
    return { status: "unavailable" };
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

  getPendingPermissions(): AgentPermissionRequest[] {
    return this.asking ? [this.asking.request] : [];
  }

  /** An allowed request starts the background work and ends the turn that asked. */
  async respondToPermission(requestId: string): Promise<void> {
    if (this.asking?.request.id !== requestId) return;
    const { turnId } = this.asking;
    this.asking = null;
    this.emit({
      type: "permission_resolved",
      provider: "claude",
      requestId,
      resolution: { behavior: "allow" },
      turnId,
    });
    this.pending = true;
    this.emit({ type: "turn_completed", provider: "claude", turnId });
  }

  describePersistence(): AgentPersistenceHandle {
    return { provider: "claude", sessionId: this.id };
  }

  /**
   * Between turns nothing is running in the foreground; background work goes on, as Claude's does.
   * A turn left open refuses the interrupt and runs on; a stoppable one ends canceled; a closing
   * one answers only once the session is closed.
   */
  async interrupt(): Promise<void> {
    if (this.closingTurnId) {
      this.interruptRequested = true;
      await this.closed;
      return;
    }
    if (this.stoppableTurnId) {
      const turnId = this.stoppableTurnId;
      this.stoppableTurnId = null;
      this.emit({ type: "turn_canceled", provider: "claude", reason: "interrupted", turnId });
      return;
    }
    if (this.openTurnId) throw new Error("The interrupt was refused");
  }

  async close(): Promise<void> {
    this.markClosed();
  }

  /** As Claude's: the process that ran the work is retired, and its count stands until a new one starts. */
  async revertConversation(): Promise<void> {
    this.rewound = true;
  }

  /** The background work ends and wakes the agent: a turn no prompt asked for, with nothing else left running unless said. */
  wake(options: { stillRunning?: boolean } = {}): void {
    this.pending = options.stillRunning === true;
    this.emit({ type: "turn_started", provider: "claude" });
    this.emit({
      type: "timeline",
      provider: "claude",
      item: { type: "assistant_message", text: "The checks passed." },
    });
    this.emit({ type: "turn_completed", provider: "claude" });
  }

  /** The background work ends and nothing wakes the agent. */
  settle(): void {
    this.pending = false;
    this.emit({ type: "background_work_settled", provider: "claude" });
  }

  /**
   * The background work settles, and before the daemon reads that, a turn of the provider's own
   * starts new work: the order the daemon sees when its events wait behind others.
   */
  settleThenStartWork(): void {
    this.settle();
    this.wake({ stillRunning: true });
  }

  /** The open turn ends on its own. */
  finishOpenTurn(): void {
    const turnId = this.openTurnId!;
    this.openTurnId = null;
    this.emit({ type: "turn_completed", provider: "claude", turnId });
  }

  /** The runtime dies between turns and its background work with it. */
  die(): void {
    this.pending = false;
    this.emit({ type: "turn_failed", provider: "claude", error: "Claude stopped unexpectedly" });
  }

  private emit(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) callback(event);
  }

  /** The prompt's echo carries the provider's id, and the daemon's id when it sent one, as Claude's provider gives it. */
  private play(turnId: string, prompt: string, messageId: string, clientMessageId?: string): void {
    this.emit({ type: "turn_started", provider: "claude", turnId });
    this.emit({
      type: "timeline",
      provider: "claude",
      turnId,
      item: {
        type: "user_message",
        text: prompt,
        messageId,
        ...(clientMessageId ? { clientMessageId } : {}),
      },
    });
    if (
      [BACKGROUND_PROMPT, STOPPABLE_PROMPT, FAILING_PROMPT].some((text) => prompt.includes(text))
    ) {
      this.pending = true;
    }
    this.emit({
      type: "timeline",
      provider: "claude",
      item: { type: "assistant_message", text: "ok" },
      turnId,
    });
    if (prompt.includes(OPEN_PROMPT)) {
      this.openTurnId = turnId;
      return;
    }
    if (prompt.includes(STOPPABLE_PROMPT)) {
      this.stoppableTurnId = turnId;
      return;
    }
    if (prompt.includes(CLOSING_PROMPT)) {
      this.closingTurnId = turnId;
      return;
    }
    if (prompt.includes(ASKING_PROMPT)) {
      const request: AgentPermissionRequest = {
        id: `permission-${turnId}`,
        provider: "claude",
        name: "Bash",
        kind: "tool",
        title: "Run the checks",
      };
      this.asking = { turnId, request };
      this.emit({ type: "permission_requested", provider: "claude", request, turnId });
      return;
    }
    if (prompt.includes(FAILING_PROMPT)) {
      this.emit({
        type: "turn_failed",
        provider: "claude",
        error: "You've hit your limit",
        turnId,
      });
      return;
    }
    this.emit({ type: "turn_completed", provider: "claude", turnId });
  }
}

class BackgroundClient implements AgentClient {
  readonly provider = "claude" as const;
  readonly capabilities = CAPABILITIES;
  readonly sessions: BackgroundSession[] = [];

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
    const session = new BackgroundSession(`background-session-${this.sessions.length + 1}`);
    this.sessions.push(session);
    return session;
  }

  async resumeSession(handle: AgentPersistenceHandle): Promise<AgentSession> {
    const session = new BackgroundSession(handle.sessionId);
    this.sessions.push(session);
    return session;
  }

  /** The session whose first prompt was `prompt`. */
  sessionOf(prompt: string): BackgroundSession {
    const session = this.sessions.find((candidate) => candidate.prompts[0]?.includes(prompt));
    if (!session) throw new Error(`No session was prompted with ${prompt}`);
    return session;
  }
}

const CLAUDE_CAPTURES = path.join(
  import.meta.dirname,
  "../agent/providers/claude/test-fixtures/background-shell",
);

type CaptureLine = Record<string, unknown>;

function isCommandEnd(line: CaptureLine, command: unknown): boolean {
  return (
    line.type === "command_lifecycle" &&
    line.command_uuid === command &&
    (line.state === "completed" || line.state === "cancelled")
  );
}

/**
 * One Claude CLI process replaying a capture of a real one through the production Claude session.
 * A prompt plays the capture's next command, through its end, as the prompt's own; `play` plays the
 * stdout that came after it, between turns. Control responses are left out: the SDK takes them in.
 */
class CaptureRuntime {
  private readonly queue: Array<{ message: unknown; consumed(): void }> = [];
  private readonly commands = new Map<unknown, string>();
  private wakePump: (() => void) | undefined;
  private closed = false;
  private cursor = 0;

  readonly query: Query;

  constructor(
    private readonly lines: readonly CaptureLine[],
    input: AsyncIterable<SDKUserMessage>,
  ) {
    const pump = this.pump();
    const end = () => {
      this.closed = true;
      this.wakePump?.();
    };
    this.query = {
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
    void this.playCommands(input);
  }

  /** Plays the capture through the first line `last` matches, or to its end. */
  async play(last: (line: CaptureLine) => boolean = () => false): Promise<void> {
    while (this.cursor < this.lines.length) {
      const line = this.lines[this.cursor++]!;
      if (line.type !== "control_response") await this.push(this.asLive(line));
      if (last(line)) return;
    }
  }

  private async playCommands(input: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const message of input) {
      const command = this.lines[this.cursor]?.command_uuid;
      this.commands.set(command, message.uuid!);
      await this.play((line) => isCommandEnd(line, command));
    }
  }

  private asLive(line: CaptureLine): CaptureLine {
    const command = this.commands.get(line.command_uuid);
    return command ? { ...line, command_uuid: command } : line;
  }

  private push(message: unknown): Promise<void> {
    return new Promise((consumed) => {
      this.queue.push({ message, consumed });
      this.wakePump?.();
    });
  }

  private async *pump(): AsyncGenerator<SDKMessage> {
    while (!this.closed) {
      const entry = this.queue.shift();
      if (!entry) {
        await new Promise<void>((resolve) => {
          this.wakePump = resolve;
        });
        continue;
      }
      yield entry.message as SDKMessage;
      entry.consumed();
    }
  }
}

/** The production Claude provider over CLI processes that replay a capture: no binary runs. */
class CaptureClaudeClient implements AgentClient {
  readonly provider = "claude" as const;
  readonly runtimes: CaptureRuntime[] = [];
  private readonly inner: ClaudeAgentClient;
  readonly capabilities: AgentClient["capabilities"];

  constructor(lines: readonly CaptureLine[]) {
    this.inner = new ClaudeAgentClient({
      logger: createTestLogger(),
      resolveBinary: async () => "/test/claude/bin",
      resolveVersion: async () => CLAUDE_MCP_SERVERS_VIA_INITIALIZE_MIN_VERSION,
      queryFactory: ({ prompt }) => {
        if (typeof prompt === "string") throw new Error("Expected streaming input");
        const runtime = new CaptureRuntime(lines, prompt);
        this.runtimes.push(runtime);
        return runtime.query;
      },
    });
    this.capabilities = this.inner.capabilities;
  }

  static async of(capture: string): Promise<CaptureClaudeClient> {
    const text = await readFile(path.join(CLAUDE_CAPTURES, capture), "utf8");
    const lines = text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as CaptureLine);
    return new CaptureClaudeClient(lines);
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async fetchCatalog() {
    return {
      models: [{ provider: "claude", id: "scripted", label: "Scripted", isDefault: true }],
      modes: [],
    };
  }

  createSession(...args: Parameters<AgentClient["createSession"]>): Promise<AgentSession> {
    return this.inner.createSession(...args);
  }

  resumeSession(...args: Parameters<AgentClient["resumeSession"]>): Promise<AgentSession> {
    return this.inner.resumeSession(...args);
  }
}

/** A plugin that logs every turn and finish hook it receives, and delivers texts on request. */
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

const deliver = defineRpc({
  name: "deliver",
  input: z.object({ agentId: z.string(), text: z.string(), when: z.enum(["idle", "now"]) }),
  output: z.unknown(),
});

export default function contribute(server) {
  for (const hook of ["agent.turn_started", "agent.turn_ended", "agent.finished"]) {
    server.on(hook, (event) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ hook, event }) + "\\n");
    });
  }
  server.handle(deliver, ({ agentId, text, when }, { paseo }) =>
    paseo.agents.ref(agentId).deliver(text, { when }),
  );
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

async function hooks(log: string, agentId: string, hook: string): Promise<Recorded["event"][]> {
  return (await readRecorded(log, agentId))
    .filter((entry) => entry.hook === hook)
    .map((entry) => entry.event);
}

/** The agent's turn ends whose prompts include `text`. */
async function turnEndsOf(log: string, agentId: string, text: string) {
  const ended = await hooks(log, agentId, "agent.turn_ended");
  return ended.filter((event) =>
    event.result?.prompts.some((prompt) => prompt.text.includes(text)),
  );
}

async function startRoom<Provider extends AgentClient = BackgroundClient>(
  prefix: string,
  provider: Provider = new BackgroundClient() as AgentClient as Provider,
) {
  const root = await createTempDir(prefix);
  const log = path.join(root, "hooks.jsonl");
  const plugin = await createRecordingPlugin(root, log);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "work"),
    cleanup: false,
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: plugin, enabled: true } },
    agentClients: { ...createTestAgentClients(), claude: provider },
  });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  onTestFinished(() => client.close());
  return { log, workspace, provider, daemon, client };
}

function lifecycleOf(daemon: TestPaseoDaemon, agentId: string): string | undefined {
  return daemon.daemon.agentManager.getAgent(agentId)?.lifecycle;
}

/** A Lead created by a person and a peer it creates through its create_agent tool, which reports to it. */
async function createPeer(
  room: Awaited<ReturnType<typeof startRoom<BackgroundClient>>>,
  initialPrompt = BACKGROUND_PROMPT,
) {
  const lead = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Lead",
  });
  const created = await (
    await agentToolsOf(room, lead.id)
  )({
    name: "create_agent",
    args: { title: "Peer", provider: "claude/scripted", initialPrompt },
  });
  const peerId = String(created.structuredContent?.agentId);
  await expect.poll(() => room.provider.sessions.length, { timeout: 10_000 }).toBe(2);
  const leadSession = room.provider.sessions[0]!;
  const notices = () => noticesAbout(leadSession, peerId);
  return { leadId: lead.id, peerId, notices };
}

/** The agent tools an agent calls, reached as the owner names it the caller. */
async function agentToolsOf(
  room: Awaited<ReturnType<typeof startRoom<BackgroundClient>>>,
  callerAgentId: string,
) {
  const url = new URL("/_internal/mcp/agents", `http://127.0.0.1:${room.daemon.port}`);
  url.searchParams.set("callerAgentId", callerAgentId);
  const mcp = await experimental_createMCPClient({
    transport: new StreamableHTTPClientTransport(url, {
      requestInit: ownerRequest(room.daemon.ownerEndpoint!),
    }),
  });
  onTestFinished(() => mcp.close());
  const callTool: (input: {
    name: string;
    args: Record<string, unknown>;
  }) => Promise<{ structuredContent?: Record<string, unknown> }> = Reflect.get(
    mcp,
    "callTool",
  ).bind(mcp);
  return callTool;
}

/** The subscription notices about `agentId` a session was prompted with. */
function noticesAbout(session: BackgroundSession, agentId: string): string[] {
  return session.prompts.filter(
    (prompt) => prompt.includes('kind="agent-notification"') && prompt.includes(agentId),
  );
}

async function createHeldAgent(
  room: Awaited<ReturnType<typeof startRoom<AgentClient>>>,
  initialPrompt = BACKGROUND_PROMPT,
) {
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_ended")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  return agent.id;
}

async function firstUserMessageId(client: DaemonClient, agentId: string): Promise<string> {
  const loaded = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 0 });
  const target = loaded.entries.find(
    (entry) => entry.item.type === "user_message" && Boolean(entry.item.messageId),
  );
  if (!target || target.item.type !== "user_message" || !target.item.messageId) {
    throw new Error(`Expected rewindable user message for ${agentId}`);
  }
  return target.item.messageId;
}

test("a turn that leaves background work running is reported finished once, only after the turn its work wakes", async () => {
  const room = await startRoom("finish-seam-wake-");
  const { peerId, notices } = await createPeer(room);
  await expect
    .poll(async () => (await hooks(room.log, peerId, "agent.turn_ended")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  const queued = await room.client.invokePluginRpc(PLUGIN_ID, "deliver", {
    agentId: peerId,
    text: "Mail from the room",
    when: "idle",
  });
  expect(queued).toMatchObject({ status: "queued" });

  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, peerId)).toBe("running");
  expect(await hooks(room.log, peerId, "agent.finished")).toEqual([]);
  expect(notices()).toEqual([]);
  const peerSession = room.provider.sessionOf(BACKGROUND_PROMPT);
  expect(peerSession.prompts).toHaveLength(1);

  peerSession.wake();
  await expect.poll(notices, { timeout: 20_000 }).toHaveLength(1);
  // The waiting delivery then starts a turn of its own, which ends with a finish of its own.
  await expect
    .poll(async () => (await hooks(room.log, peerId, "agent.finished")).length, {
      timeout: 20_000,
    })
    .toBe(2);
  expect(peerSession.prompts.slice(1)).toEqual(["Mail from the room"]);

  const recorded = (await readRecorded(room.log, peerId)).map(({ hook, event }) => ({
    hook,
    turnId: event.turn?.id,
    event,
  }));
  const [, woken, mail] = recorded.filter((entry) => entry.hook === "agent.turn_ended");
  const finishes = recorded.filter((entry) => entry.hook === "agent.finished");
  expect(finishes.map((entry) => entry.event.outcome)).toEqual([
    { kind: "idle" },
    { kind: "idle" },
  ]);
  expect(recorded.indexOf(woken!)).toBeLessThan(recorded.indexOf(finishes[0]!));
  expect(recorded.indexOf(mail!)).toBeLessThan(recorded.indexOf(finishes[1]!));
  expect(mail!.event.result?.prompts.map((prompt) => prompt.text)).toEqual(["Mail from the room"]);
  const mailStartedAt = recorded.findIndex(
    (entry) => entry.hook === "agent.turn_started" && entry.turnId === mail!.turnId,
  );
  expect(mailStartedAt).toBeGreaterThan(recorded.indexOf(finishes[0]!));
}, 90_000);

test("a turn that work wakes while other work it started still runs leaves the agent held, and one finish comes after the last", async () => {
  const room = await startRoom("finish-seam-two-");
  const { peerId, notices } = await createPeer(room);
  const ended = async () => (await hooks(room.log, peerId, "agent.turn_ended")).length;
  await expect.poll(ended, { timeout: 20_000 }).toBe(1);
  const peerSession = room.provider.sessionOf(BACKGROUND_PROMPT);

  peerSession.wake({ stillRunning: true });
  await expect.poll(ended, { timeout: 20_000 }).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, peerId)).toBe("running");
  expect(await hooks(room.log, peerId, "agent.finished")).toEqual([]);
  expect(notices()).toEqual([]);

  peerSession.wake();
  await expect.poll(notices, { timeout: 20_000 }).toHaveLength(1);
  await expect
    .poll(() => hooks(room.log, peerId, "agent.finished"), { timeout: 20_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
}, 90_000);

test("a text sent now to a held agent starts its turn at once, and the hold goes on past it", async () => {
  const room = await startRoom("finish-seam-send-");
  const agentId = await createHeldAgent(room);
  const session = room.provider.sessionOf(BACKGROUND_PROMPT);

  await room.client.invokePluginRpc(PLUGIN_ID, "deliver", {
    agentId,
    text: "Next task",
    when: "now",
  });
  await expect
    .poll(async () => (await hooks(room.log, agentId, "agent.turn_ended")).length, {
      timeout: 10_000,
    })
    .toBe(2);
  // Nothing ran to cut: no turn ends canceled, and the background work still holds the agent.
  const [, next] = await hooks(room.log, agentId, "agent.turn_ended");
  expect(next!.result?.prompts.map((prompt) => prompt.text)).toEqual(["Next task"]);
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.finished")).toEqual([]);

  session.wake();
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
  const ended = await hooks(room.log, agentId, "agent.turn_ended");
  expect(ended.map((event) => event.outcome)).toEqual([
    { kind: "completed" },
    { kind: "completed" },
    { kind: "completed" },
  ]);
}, 60_000);

test("an agent's steer to a held agent starts its turn at once, and the hold goes on past it: one finish comes once the work ends", async () => {
  const room = await startRoom("finish-seam-steer-");
  const agentId = await createHeldAgent(room);
  const session = room.provider.sessionOf(BACKGROUND_PROMPT);
  const sender = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Sender",
  });

  await expect(
    room.client.sendAgentMessage(agentId, "Steer to the other API", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "steer",
    }),
  ).resolves.toMatchObject({ disposition: "turn_started", activeTurnBehavior: "steer" });
  await expect
    .poll(() => turnEndsOf(room.log, agentId, "Steer to the other API"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "completed" } })]);
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.finished")).toEqual([]);

  session.wake();
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
  const ended = await hooks(room.log, agentId, "agent.turn_ended");
  expect(ended.map((event) => event.outcome)).toEqual([
    { kind: "completed" },
    { kind: "completed" },
    { kind: "completed" },
  ]);
}, 60_000);

test("an agent's queued message to a held agent waits for the whole hold and starts its turn once the agent is at rest", async () => {
  const room = await startRoom("finish-seam-queue-");
  const agentId = await createHeldAgent(room);
  const session = room.provider.sessionOf(BACKGROUND_PROMPT);
  const sender = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Sender",
  });

  await expect(
    room.client.sendAgentMessage(agentId, "Report when done", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "queue",
    }),
  ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
  // The note's quiet window closes; from then on it waits only for the agent to be at rest.
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(session.prompts).toHaveLength(1);
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");

  session.wake();
  await expect
    .poll(() => turnEndsOf(room.log, agentId, "Report when done"), { timeout: 10_000 })
    .toHaveLength(1);
  const finished = await hooks(room.log, agentId, "agent.finished");
  expect(finished[0]).toEqual(expect.objectContaining({ outcome: { kind: "idle" } }));
}, 60_000);

/** A turn that starts background work and stays open until the test ends it. */
const OPEN_BACKGROUND_PROMPT = `${OPEN_PROMPT}. ${BACKGROUND_PROMPT}`;

/** An agent whose open turn started background work, with an agent's message queued and ready behind that turn. */
async function heldTurnWithQueuedMessage(room: Awaited<ReturnType<typeof startRoom>>) {
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: OPEN_BACKGROUND_PROMPT,
  });
  const session = room.provider.sessionOf(OPEN_BACKGROUND_PROMPT);
  const sender = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Sender",
  });
  await expect(
    room.client.sendAgentMessage(agent.id, "Report when done", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "queue",
    }),
  ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
  // The note's quiet window closes while the turn runs: it is ready when the turn ends.
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  session.finishOpenTurn();
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_ended")).length, {
      timeout: 10_000,
    })
    .toBe(1);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agent.id)).toBe("running");
  expect(session.prompts).toHaveLength(1);
  return { agentId: agent.id, session };
}

async function nextTurnPending(room: Awaited<ReturnType<typeof startRoom>>, agentId: string) {
  return (await room.client.fetchAgent(agentId))?.agent.nextTurnPending;
}

test("a message ready when a held turn ends waits for the hold, then runs once, with one finish after it and nothing left pending", async () => {
  const room = await startRoom("finish-seam-ready-queue-");
  const { agentId, session } = await heldTurnWithQueuedMessage(room);
  expect(await nextTurnPending(room, agentId)).toBeUndefined();

  session.settle();
  await expect
    .poll(() => turnEndsOf(room.log, agentId, "Report when done"), { timeout: 10_000 })
    .toHaveLength(1);
  await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(session.prompts).toHaveLength(2);
  expect(session.prompts[1]).toContain("Report when done");
  const finished = await hooks(room.log, agentId, "agent.finished");
  expect(finished).toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
  expect(await nextTurnPending(room, agentId)).toBeUndefined();
}, 60_000);

test("a person's Stop of an agent held with a message ready leaves no next turn pending: it rests stopped and the message waits", async () => {
  const room = await startRoom("finish-seam-ready-stop-");
  const { agentId, session } = await heldTurnWithQueuedMessage(room);

  await room.client.cancelAgent(agentId);
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agentId)).toBe("idle");
  expect(session.prompts).toHaveLength(1);
  expect(await nextTurnPending(room, agentId)).toBeUndefined();
}, 60_000);

test("background work that settles with no turn after it still releases the agent, and its creator hears of it", async () => {
  const room = await startRoom("finish-seam-settle-");
  const { peerId, notices } = await createPeer(room);
  await expect
    .poll(async () => (await hooks(room.log, peerId, "agent.turn_ended")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  expect(lifecycleOf(room.daemon, peerId)).toBe("running");

  room.provider.sessionOf(BACKGROUND_PROMPT).settle();
  await expect.poll(() => lifecycleOf(room.daemon, peerId), { timeout: 10_000 }).toBe("idle");
  await expect
    .poll(() => hooks(room.log, peerId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
  await expect.poll(notices, { timeout: 20_000 }).toHaveLength(1);
  expect(notices()[0]).toContain(`Agent ${peerId} (Peer) finished.`);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(notices()).toHaveLength(1);
}, 60_000);

test("a held agent's silent release is told to each subscriber it did not report to itself", async () => {
  const room = await startRoom("finish-seam-settle-two-");
  const { leadId, peerId, notices } = await createPeer(room);
  await expect
    .poll(async () => (await hooks(room.log, peerId, "agent.turn_ended")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  const watcher = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Watcher",
  });
  await expect.poll(() => room.provider.sessions.length, { timeout: 10_000 }).toBe(3);
  const watcherNotices = () => noticesAbout(room.provider.sessions[2]!, peerId);
  await (
    await agentToolsOf(room, watcher.id)
  )({
    name: "subscribe_agent",
    args: { agentId: peerId },
  });
  // While held, the peer reports to its Lead itself and starts no further work.
  await room.client.sendAgentMessage(leadId, "The checks run; that is all from me", {
    sourceAgentId: peerId,
    activeTurnBehavior: "queue",
  });

  room.provider.sessionOf(BACKGROUND_PROMPT).settle();
  await expect.poll(watcherNotices, { timeout: 20_000 }).toHaveLength(1);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(watcherNotices()).toHaveLength(1);
  expect(notices()).toEqual([]);
}, 60_000);

test("a turn sent now to a held agent ends held, and the release after it is told to the subscriber once", async () => {
  const room = await startRoom("finish-seam-settle-replaced-");
  const { peerId, notices } = await createPeer(room);
  const ended = async () => (await hooks(room.log, peerId, "agent.turn_ended")).length;
  await expect.poll(ended, { timeout: 20_000 }).toBe(1);

  await room.client.invokePluginRpc(PLUGIN_ID, "deliver", {
    agentId: peerId,
    text: "Next task",
    when: "now",
  });
  await expect.poll(ended, { timeout: 10_000 }).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, peerId)).toBe("running");
  expect(notices()).toEqual([]);

  room.provider.sessionOf(BACKGROUND_PROMPT).settle();
  await expect.poll(notices, { timeout: 20_000 }).toHaveLength(1);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(notices()).toHaveLength(1);
}, 60_000);

test("a person's Stop of a held agent is reported stopped to plugins and finished to its subscriber, once each", async () => {
  const room = await startRoom("finish-seam-settle-stopped-");
  const { peerId, notices } = await createPeer(room);
  await expect
    .poll(async () => (await hooks(room.log, peerId, "agent.turn_ended")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  expect(lifecycleOf(room.daemon, peerId)).toBe("running");

  await room.client.cancelAgent(peerId);
  await expect.poll(() => lifecycleOf(room.daemon, peerId), { timeout: 10_000 }).toBe("idle");
  await expect
    .poll(() => hooks(room.log, peerId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);
  await expect.poll(notices, { timeout: 20_000 }).toHaveLength(1);
  expect(notices()[0]).toContain(`Agent ${peerId} (Peer) finished.`);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(notices()).toHaveLength(1);
}, 60_000);

test("a grandparent waits while its grandchild is held, and hears of its child once, after the child heard of the release", async () => {
  const room = await startRoom("finish-seam-settle-three-");
  const { leadId, peerId, notices } = await createPeer(room, OPEN_PROMPT);
  await expect.poll(() => room.provider.sessions.length, { timeout: 10_000 }).toBe(2);
  const peerSession = room.provider.sessionOf(OPEN_PROMPT);
  const created = await (
    await agentToolsOf(room, peerId)
  )({
    name: "create_agent",
    args: { title: "Child", provider: "claude/scripted", initialPrompt: BACKGROUND_PROMPT },
  });
  const childId = String(created.structuredContent?.agentId);
  await expect
    .poll(async () => (await hooks(room.log, childId, "agent.turn_ended")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  expect(lifecycleOf(room.daemon, childId)).toBe("running");

  // The Lead's wait, read at each change of it, with whether the peer had heard of its child yet.
  const manager = room.daemon.daemon.agentManager;
  const waits: Array<{ waitingOn: number; peerHeard: boolean }> = [];
  const unsubscribe = manager.subscribe(
    (event) => {
      if (event.type !== "waiting_on") return;
      waits.push({
        waitingOn: manager.getAgentWaitingOn(leadId),
        peerHeard: noticesAbout(peerSession, childId).length > 0,
      });
    },
    { agentId: leadId, replayState: false },
  );
  onTestFinished(unsubscribe);

  peerSession.finishOpenTurn();
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, peerId)).toBe("idle");
  expect(manager.getAgentWaitingOn(leadId)).toBeGreaterThan(0);
  expect(notices()).toEqual([]);

  room.provider.sessionOf(BACKGROUND_PROMPT).settle();
  await expect.poll(() => noticesAbout(peerSession, childId), { timeout: 20_000 }).toHaveLength(1);
  await expect.poll(notices, { timeout: 20_000 }).toHaveLength(1);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(notices()).toHaveLength(1);
  expect(waits.filter((wait) => !wait.peerHeard && wait.waitingOn === 0)).toEqual([]);
}, 90_000);

test("a settling the daemon reads after new work started does not release the agent", async () => {
  const room = await startRoom("finish-seam-settle-late-");
  const agentId = await createHeldAgent(room);

  room.provider.sessionOf(BACKGROUND_PROMPT).settleThenStartWork();
  await expect
    .poll(async () => (await hooks(room.log, agentId, "agent.turn_ended")).length, {
      timeout: 10_000,
    })
    .toBe(2);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.finished")).toEqual([]);
}, 60_000);

test("a peer held past a turn in which it asked a permission is reported to its creator once at rest", async () => {
  const room = await startRoom("finish-seam-asked-");
  const { peerId, notices } = await createPeer(room, ASKING_PROMPT);
  const session = room.provider.sessionOf(ASKING_PROMPT);
  await expect.poll(() => session.getPendingPermissions().length, { timeout: 20_000 }).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  const heard = notices().length;

  await room.client.respondToPermission(peerId, session.getPendingPermissions()[0]!.id, {
    behavior: "allow",
  });
  await expect
    .poll(async () => (await hooks(room.log, peerId, "agent.turn_ended")).length, {
      timeout: 10_000,
    })
    .toBe(1);
  expect(lifecycleOf(room.daemon, peerId)).toBe("running");

  session.settle();
  await expect.poll(() => lifecycleOf(room.daemon, peerId), { timeout: 10_000 }).toBe("idle");
  await expect.poll(() => notices().length, { timeout: 20_000 }).toBe(heard + 1);
}, 60_000);

test("a rewind of a held agent stops it first: it comes to rest reported stopped, not held by work the rewind retires", async () => {
  const room = await startRoom("finish-seam-rewind-");
  const agentId = await createHeldAgent(room);
  const session = room.provider.sessionOf(BACKGROUND_PROMPT);

  const targetMessageId = await firstUserMessageId(room.client, agentId);
  await room.client.rewindAgent(agentId, targetMessageId, "conversation");
  expect(session.rewound).toBe(true);
  expect(lifecycleOf(room.daemon, agentId)).toBe("idle");
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);
}, 60_000);

test("a runtime that dies while its agent is held releases the hold and the agent is reported in error", async () => {
  const room = await startRoom("finish-seam-exit-");
  const agentId = await createHeldAgent(room);
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");

  room.provider.sessionOf(BACKGROUND_PROMPT).die();
  await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("error");
  await expect
    .poll(async () => (await hooks(room.log, agentId, "agent.finished")).length, {
      timeout: 10_000,
    })
    .toBe(1);
  const [finished] = await hooks(room.log, agentId, "agent.finished");
  expect(finished).toMatchObject({
    outcome: { kind: "error", error: { message: "Claude stopped unexpectedly" } },
  });
}, 60_000);

test("a background shell holds its agent until the turn its end wakes, which one finish reports after both (Claude stream-json fixture)", async () => {
  const claude = await CaptureClaudeClient.of("background-shell-done.jsonl");
  const room = await startRoom("finish-seam-shell-", claude);
  const agentId = await createHeldAgent(room);
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");
  const [runtime] = claude.runtimes;

  // The shell ends; Claude has yet to deliver its notification in a turn.
  await runtime!.play((line) => line.subtype === "task_notification");
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.finished")).toEqual([]);

  await runtime!.play();
  await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  const ended = await hooks(room.log, agentId, "agent.turn_ended");
  expect(ended).toHaveLength(2);
  expect(await hooks(room.log, agentId, "agent.finished")).toEqual([
    expect.objectContaining({ outcome: { kind: "idle" } }),
  ]);
}, 60_000);

test("a person's Stop releases an agent held by a background shell at once, and it is reported stopped once (Claude stream-json fixture)", async () => {
  const claude = await CaptureClaudeClient.of("background-shell-stop.jsonl");
  const room = await startRoom("finish-seam-stop-", claude);
  const agentId = await createHeldAgent(room);
  expect(lifecycleOf(room.daemon, agentId)).toBe("running");

  await room.client.cancelAgent(agentId);
  expect(lifecycleOf(room.daemon, agentId)).toBe("idle");
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);

  // The shell outlived the Stop; its end, with no turn after it, reports nothing more.
  await claude.runtimes[0]!.play();
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agentId)).toBe("idle");
  expect(await hooks(room.log, agentId, "agent.finished")).toHaveLength(1);
}, 60_000);

test("a person's Stop of a turn that started background work ends the agent stopped, not held by that work", async () => {
  const room = await startRoom("finish-seam-stop-turn-");
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: STOPPABLE_PROMPT,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_started")).length, {
      timeout: 20_000,
    })
    .toBe(1);

  await room.client.cancelAgent(agent.id);
  expect(lifecycleOf(room.daemon, agent.id)).toBe("idle");
  await expect
    .poll(() => hooks(room.log, agent.id, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);
}, 60_000);

test("a person's Stop of a held agent holds the messages other agents left for it: none starts a turn until a person sends one", async () => {
  const room = await startRoom("finish-seam-stop-queue-");
  const agentId = await createHeldAgent(room);
  const session = room.provider.sessionOf(BACKGROUND_PROMPT);
  const sender = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Sender",
  });
  await expect(
    room.client.sendMessage(agentId, "A note from another agent", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "queue",
    }),
  ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
  // The note's quiet window closes; from then on it waits only for the agent to be at rest.
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(session.prompts).toHaveLength(1);

  await room.client.cancelAgent(agentId);
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agentId)).toBe("idle");
  expect(session.prompts).toHaveLength(1);

  // The person's prompt runs on its own and reopens the held queue; once the background work
  // settles and the agent is at rest, the waiting note runs in its own turn.
  await room.client.sendMessage(agentId, "Go on");
  await expect.poll(() => session.prompts.length, { timeout: 10_000 }).toBe(2);
  expect(session.prompts[1]).toBe("Go on");
  session.settle();
  await expect.poll(() => session.prompts.length, { timeout: 10_000 }).toBe(3);
  expect(session.prompts[2]).toContain("A note from another agent");
}, 60_000);

test("a text sent now to a turn that started background work replaces it without a Stop: the work still holds the agent", async () => {
  const room = await startRoom("finish-seam-replace-");
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: STOPPABLE_PROMPT,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_started")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  const session = room.provider.sessionOf(STOPPABLE_PROMPT);

  await room.client.invokePluginRpc(PLUGIN_ID, "deliver", {
    agentId: agent.id,
    text: "Next task",
    when: "now",
  });
  await expect
    .poll(() => turnEndsOf(room.log, agent.id, "Next task"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "completed" } })]);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agent.id)).toBe("running");
  expect(await hooks(room.log, agent.id, "agent.finished")).toEqual([]);

  session.wake();
  await expect
    .poll(() => hooks(room.log, agent.id, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
}, 60_000);

test("a text sent now to a held agent is no Stop: the messages other agents left for it start their turn once it comes to rest", async () => {
  const room = await startRoom("finish-seam-send-queue-");
  const agentId = await createHeldAgent(room);
  const session = room.provider.sessionOf(BACKGROUND_PROMPT);
  const sender = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Sender",
  });
  await expect(
    room.client.sendMessage(agentId, "A note from another agent", {
      sourceAgentId: sender.id,
      activeTurnBehavior: "queue",
    }),
  ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });

  await room.client.invokePluginRpc(PLUGIN_ID, "deliver", {
    agentId,
    text: "Next task",
    when: "now",
  });
  await expect
    .poll(() => turnEndsOf(room.log, agentId, "Next task"), { timeout: 10_000 })
    .toHaveLength(1);

  session.wake();
  await expect
    .poll(() => turnEndsOf(room.log, agentId, "A note from another agent"), { timeout: 10_000 })
    .toHaveLength(1);
}, 60_000);

test("a rewind of a turn that started background work stops it first: the agent comes to rest reported stopped, not held by that work", async () => {
  const room = await startRoom("finish-seam-rewind-turn-");
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: STOPPABLE_PROMPT,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_started")).length, {
      timeout: 20_000,
    })
    .toBe(1);

  const targetMessageId = await firstUserMessageId(room.client, agent.id);
  await room.client.rewindAgent(agent.id, targetMessageId, "conversation");
  expect(lifecycleOf(room.daemon, agent.id)).toBe("idle");
  await expect
    .poll(() => hooks(room.log, agent.id, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);
}, 60_000);

test("a reload of a held agent stops it first: one finish comes, reported stopped, and the next one is the next turn's", async () => {
  const room = await startRoom("finish-seam-reload-");
  const agentId = await createHeldAgent(room);

  // Paseo reloads a live session itself (a stale session, a voice setting).
  await room.daemon.daemon.agentManager.reloadAgentSession(agentId);
  await expect
    .poll(() => hooks(room.log, agentId, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "stopped" } })]);

  await room.client.sendMessage(agentId, "After the reload");
  await expect
    .poll(() => turnEndsOf(room.log, agentId, "After the reload"), { timeout: 10_000 })
    .toHaveLength(1);
  await expect
    .poll(
      async () => (await hooks(room.log, agentId, "agent.finished")).map((event) => event.outcome),
      {
        timeout: 10_000,
      },
    )
    .toEqual([{ kind: "stopped" }, { kind: "idle" }]);
}, 60_000);

test("a turn that fails with background work still running is not held: the agent is reported in error at once", async () => {
  const room = await startRoom("finish-seam-failed-");
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: FAILING_PROMPT,
  });
  await expect
    .poll(() => hooks(room.log, agent.id, "agent.finished"), { timeout: 20_000 })
    .toEqual([
      expect.objectContaining({
        outcome: { kind: "error", error: { message: "You've hit your limit" } },
      }),
    ]);
  expect(lifecycleOf(room.daemon, agent.id)).toBe("error");
}, 60_000);

test("a Stop whose interrupt is refused leaves the agent's finish its own, not stopped", async () => {
  const room = await startRoom("finish-seam-refused-");
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: OPEN_PROMPT,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_started")).length, {
      timeout: 20_000,
    })
    .toBe(1);

  // The daemon reports the refused Stop to the person; the turn runs on.
  await room.client.cancelAgent(agent.id).catch(() => undefined);
  expect(lifecycleOf(room.daemon, agent.id)).toBe("running");
  expect(await hooks(room.log, agent.id, "agent.finished")).toEqual([]);

  room.provider.sessionOf(OPEN_PROMPT).finishOpenTurn();
  await expect
    .poll(() => hooks(room.log, agent.id, "agent.finished"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "idle" } })]);
}, 60_000);

test("a Stop cut short by the agent's close leaves nothing behind: reopened, its next background work holds it", async () => {
  const room = await startRoom("finish-seam-stop-close-");
  const agent = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Seat",
    initialPrompt: CLOSING_PROMPT,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn_started")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  const session = room.provider.sessionOf(CLOSING_PROMPT);

  // The kill_agent tool and a delete close an agent this way, without a Stop of their own.
  const stop = room.client.cancelAgent(agent.id).catch(() => undefined);
  await expect.poll(() => session.interruptRequested, { timeout: 10_000 }).toBe(true);
  await room.daemon.daemon.agentManager.closeAgent(agent.id);
  await stop;

  await room.client.sendMessage(agent.id, `${BACKGROUND_PROMPT}, now reopened`);
  await expect
    .poll(async () => (await turnEndsOf(room.log, agent.id, "now reopened")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  await new Promise((resolve) => setTimeout(resolve, NOTICE_WINDOW_MS));
  expect(lifecycleOf(room.daemon, agent.id)).toBe("running");
  expect(await hooks(room.log, agent.id, "agent.finished")).toEqual([]);
}, 60_000);
