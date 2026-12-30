import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import type { AgentClient, AgentSession } from "../agent/agent-sdk-types.js";
import {
  CodexAppServerAgentClient,
  CodexAppServerAgentSession,
} from "../agent/providers/codex-app-server-agent.js";
import { BACKGROUND_COMMANDS_NOTICE_LIMITS } from "../agent/providers/codex/background-commands.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
} from "../agent/providers/codex/test-utils/fake-app-server.js";
import { readAllAgentTimelineItems } from "../agent/test-utils/read-timeline.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

const PLUGIN_ID = "codex-commands-seam";
const THREAD = "thread-1";
const HELD = { holdBackgroundCommands: true };
const ONE = "Start the build in the background";
const TWO = "Start the build and the tests in the background";
const OPEN = "Start the server and keep working";
const OPEN_NO_ID = "Start the server under no process id and keep working";
const QUIET = "Say hello";
const SLOW = "Think it over";
const MANY = "Start every step in the background";
const CHECK = "Run the check";
const SAY_AGAIN = "Say hello again";

interface Recorded {
  hook: string;
  event: {
    agent: { id: string };
    turn?: { id: string };
    outcome?: { kind: string; error?: { message: string } };
    result?: {
      prompts: Array<{ text: string }>;
      items: Array<{ item: { type: string; name?: string; detail?: { text?: string } } }>;
      finalText: string | null;
    } | null;
  };
}

interface Command {
  turnId: string;
  itemId: string;
  processId: string;
  command: string;
}

interface Script {
  /** Holds the start of the wake turn until it resolves; that turn then ends only when interrupted. */
  holdWake?: Promise<void>;
  /** Codex refuses the wake turn's start, once `holdWake` resolves if given. */
  refuseWake?: boolean;
  /**
   * Codex as recorded: it answers the wake turn's start with its id and ends turns under their id;
   * it refuses an interrupt of a turn it has answered and not announced, and that turn runs on; a
   * start over an announced open turn is answered with that turn's id, gets no announcement and
   * joins it; every turn it announces records its input at once as a user message item under its
   * id. Otherwise the answer is `{}` and an end names no turn, as upstream's fake has them.
   */
  answersWakeId?: boolean;
  /**
   * With `answersWakeId`, how the first wake records its notice: `lostIfInterruptedFirst`, a moment
   * after its announcement and only if no interrupt has ended it by then, as recorded within about
   * 2 ms of the announcement; `afterInterrupt`, when an interrupt of it arrives, before its end;
   * `never`, not at all.
   */
  wakeNoticeItem?: "lostIfInterruptedFirst" | "afterInterrupt" | "never";
  /** With `holdWake` and `answersWakeId`, the wake's answer is held too; its announcement follows the answer by a few milliseconds, as recorded. */
  holdsWakeAnswer?: boolean;
  /**
   * Once announced, the held wake turn starts this command and stays at work. With `endsInStep`, the
   * command's call yields and the command ends before the turn's end; with `andTurnEnds`, the turn
   * then ends as its model ends it, before any interrupt of it reaches Codex.
   */
  wakeStartsCommand?: { processId?: string; endsInStep?: boolean; andTurnEnds?: boolean };
  /** Only the first wake turn is held or refused; later ones play. */
  laterWakesPlay?: boolean;
}

function inputText(params: unknown): string {
  const input = (params as { input?: Array<{ type: string; text?: string }> }).input ?? [];
  return input.flatMap((part) => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
}

/** A Codex app-server that answers like 0.169 in the recorded proof: a turn may leave terminal commands running. */
class FakeCodex {
  readonly server: FakeCodexAppServer;
  readonly commands: Command[] = [];
  /** The turns it has started, by id. */
  readonly opened: string[] = [];
  /**
   * What crossed the wire about turns, in order: `start:<id>`, `refused:<id>`, `interrupt:<id>`,
   * `interrupt-refused:<id>`, `completed:<id>`; with `answersWakeId`, also `announced:<id>`, and
   * `joined:<id>` for a start answered with the open turn's id.
   */
  readonly wire: string[] = [];
  /** With `answersWakeId`, each turn whose input Codex recorded, by the length of `wire` when it did. */
  readonly recordedAt = new Map<string, number>();
  private openTurn: string | null = null;
  private turns = 0;
  private wakeStarts = 0;
  /** A wake's notice that Codex records once an interrupt of it arrives. */
  private recordsOnInterrupt: { turnId: string; records: () => void } | null = null;
  private joins = 0;

  constructor(private readonly script: Script) {
    this.server = createFakeCodexAppServer({
      "turn/start": (params) => {
        const text = inputText(params);
        const open = this.openTurn;
        if (this.script.answersWakeId && open) {
          this.wire.push(`joined:${open}`);
          const itemId = `user-${open}-joined-${++this.joins}`;
          setTimeout(
            () => this.server.echoesUserMessage({ threadId: THREAD, turnId: open, itemId, text }),
            0,
          );
          return { turn: { id: open, status: "inProgress" } };
        }
        const turnId = `turn-${++this.turns}`;
        const wake = text.includes("left running");
        const scripted = wake && (this.wakeStarts++ === 0 || !this.script.laterWakesPlay);
        const held = this.script.holdWake;
        if (scripted && this.script.refuseWake) {
          return (held ?? Promise.resolve()).then(() => {
            this.wire.push(`refused:${turnId}`);
            throw new Error("Codex refused the turn");
          });
        }
        this.wire.push(`start:${turnId}`);
        let answer: object = { turn: { id: turnId } };
        if (wake)
          answer = this.script.answersWakeId ? { turn: { id: turnId, status: "inProgress" } } : {};
        if (scripted && held) {
          const announces = () => {
            this.opens(turnId, text, true);
            const command = this.script.wakeStartsCommand;
            if (!command) return;
            const step = this.startsCommand(turnId, "/bin/bash -lc 'run the wake step'", command);
            if (!command.endsInStep) return;
            this.server.updatesTokenUsage({ threadId: THREAD, turnId });
            this.ends(step, { status: "completed", exitCode: 0, output: "stepped\n" });
            if (command.andTurnEnds) this.completes(turnId);
          };
          if (this.script.answersWakeId && this.script.holdsWakeAnswer) {
            return held.then(() => {
              setTimeout(announces, 10);
              return answer;
            });
          }
          void held.then(() => setTimeout(announces, 0));
        } else {
          setTimeout(() => this.play(turnId, text, scripted), 0);
        }
        return answer;
      },
      "turn/interrupt": (params) => {
        const turnId = String((params as { turnId?: unknown }).turnId);
        this.wire.push(`interrupt:${turnId}`);
        if (turnId !== this.openTurn) {
          this.wire.push(`interrupt-refused:${turnId}`);
          return { __jsonRpcError: { code: -32600, message: "no active turn to interrupt" } };
        }
        if (this.recordsOnInterrupt?.turnId === turnId) {
          this.recordsOnInterrupt.records();
          this.recordsOnInterrupt = null;
        }
        setTimeout(() => this.done("interrupted"), 0);
        return {};
      },
      "thread/backgroundTerminals/terminate": (params) => {
        const processId = String((params as { processId?: unknown }).processId);
        const command = this.commands.find((entry) => entry.processId === processId);
        if (command) {
          setTimeout(() => this.ends(command, { status: "failed", exitCode: 143, output: "" }), 0);
        }
        return { terminated: Boolean(command) };
      },
    });
  }

  /** Ends a command its turn left running, as Codex reports it: a delta, then the item, under its turn's id. */
  ends(
    command: Command,
    end: { status: "completed" | "failed"; exitCode: number; output: string },
  ) {
    this.server.endsTerminalCommand({
      threadId: THREAD,
      ...command,
      ...end,
      tail: end.output.split("\n").at(-2) ?? "",
    });
  }

  /** Codex ends the open turn. */
  done(status?: "interrupted"): void {
    if (this.openTurn) {
      this.completes(this.openTurn, status);
      return;
    }
    this.wire.push(`completed:null`);
    this.server.completeTurn({ threadId: THREAD, ...(status ? { status } : {}) });
  }

  /** Codex ends the turn of this id. */
  completes(turnId: string, status?: "interrupted"): void {
    this.wire.push(`completed:${turnId}`);
    if (this.openTurn === turnId) this.openTurn = null;
    this.server.completeTurn({
      threadId: THREAD,
      ...(this.script.answersWakeId ? { turnId } : {}),
      ...(status ? { status } : {}),
    });
  }

  /** The turn it has open, null with none. */
  get open(): string | null {
    return this.openTurn;
  }

  /** A command the open turn starts; Codex gives it a process id unless `processId` is empty. */
  startsCommandIn(turnId: string, name: string, processId: string): Command {
    const command: Command = {
      turnId,
      itemId: `exec-${turnId}-${name}`,
      processId,
      command: `/bin/bash -lc 'run ${name}'`,
    };
    this.commands.push(command);
    this.server.startsTerminalCommand({
      threadId: THREAD,
      ...command,
      processId: processId === "" ? undefined : processId,
    });
    return command;
  }

  turnStarts(): string[] {
    return this.server
      .requests()
      .filter((message) => message.method === "turn/start" && "id" in message)
      .map((message) => inputText(message.params));
  }

  /** Codex starts a turn and echoes its input as a user message. */
  private opens(turnId: string, text: string, scripted = false): void {
    this.opened.push(turnId);
    this.begins(turnId, text, scripted);
    if (!this.script.answersWakeId) {
      this.server.echoesUserMessage({ threadId: THREAD, turnId, itemId: `user-${turnId}`, text });
    }
  }

  private begins(turnId: string, text: string, scripted = false): void {
    this.openTurn = turnId;
    if (!this.script.answersWakeId) {
      this.server.startsTurn({ threadId: THREAD, turnId });
      return;
    }
    this.wire.push(`announced:${turnId}`);
    this.server.startsTurn({ threadId: THREAD, turnId });
    const records = () => {
      this.recordedAt.set(turnId, this.wire.length);
      this.server.echoesUserMessage({ threadId: THREAD, turnId, itemId: `user-${turnId}`, text });
    };
    const item = scripted ? this.script.wakeNoticeItem : undefined;
    if (item === "never") return;
    if (item === "afterInterrupt") {
      this.recordsOnInterrupt = { turnId, records };
      return;
    }
    if (item === "lostIfInterruptedFirst") {
      setTimeout(() => {
        if (this.openTurn === turnId) records();
      }, 50);
      return;
    }
    records();
  }

  /** A command the turn starts and leaves running. */
  private startsCommand(turnId: string, command: string, ids: { processId?: string }): Command {
    const entry = {
      turnId,
      itemId: `exec-${turnId}-wake`,
      command,
      processId: ids.processId ?? "",
    };
    this.commands.push(entry);
    this.server.startsTerminalCommand({ threadId: THREAD, ...entry, processId: ids.processId });
    return entry;
  }

  private play(turnId: string, text: string, scripted = false): void {
    if (text.includes("left running")) {
      this.opens(turnId, text, scripted);
      this.server.says({ threadId: THREAD, itemId: `reply-${turnId}`, text: "The build ended." });
      this.done();
      return;
    }
    this.begins(turnId, text);
    if (text === CHECK) {
      // A command that starts and ends within its turn.
      const command: Command = {
        turnId,
        itemId: `exec-${turnId}-check`,
        processId: String(1431 + this.commands.length),
        command: "/bin/bash -lc 'run the check'",
      };
      this.commands.push(command);
      this.server.startsTerminalCommand({ threadId: THREAD, ...command });
      this.ends(command, { status: "completed", exitCode: 0, output: "ok\n" });
      this.server.says({ threadId: THREAD, itemId: `reply-${turnId}`, text: "Checked." });
      this.done();
      return;
    }
    const many = BACKGROUND_COMMANDS_NOTICE_LIMITS.commands + 1;
    const count = { [MANY]: many, [TWO]: 2, [ONE]: 1, [OPEN]: 1, [OPEN_NO_ID]: 1 }[text] ?? 0;
    for (let index = 0; index < count; index += 1) {
      const command: Command = {
        turnId,
        itemId: `exec-${turnId}-${index}`,
        processId: text === OPEN_NO_ID ? "" : String(1431 + this.commands.length),
        command: `/bin/bash -lc 'run step ${index}'`,
      };
      this.commands.push(command);
      this.server.startsTerminalCommand({ threadId: THREAD, ...command });
    }
    // A turn still at work until a person stops it or the test ends it.
    if (text === OPEN || text === OPEN_NO_ID || text === SLOW) return;
    if (count > 0) {
      // Codex reports the turn's end while its commands still run.
      this.server.says({ threadId: THREAD, itemId: `reply-${turnId}`, text: "Started." });
      setTimeout(() => this.done(), 0);
      return;
    }
    this.server.says({ threadId: THREAD, itemId: `reply-${turnId}`, text: "Hello." });
    this.done();
  }
}

/** The production Codex session over a fake app-server: no binary runs. */
class FakeCodexClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = new CodexAppServerAgentClient(createTestLogger()).capabilities;
  readonly codex: FakeCodex[] = [];
  readonly sessions: CodexAppServerAgentSession[] = [];

  constructor(private readonly script: Script = {}) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async fetchCatalog() {
    return {
      models: [{ provider: "codex", id: "gpt-5.4", label: "GPT", isDefault: true }],
      modes: [],
    };
  }

  /**
   * Each spawn is a new app-server process, as Codex's is: the first one's, then a fresh one per reconnect.
   * The lists hold the agents a test creates; the daemon's internal agents, such as a new workspace's namer, stay out.
   */
  async createSession(config: Parameters<AgentClient["createSession"]>[0]): Promise<AgentSession> {
    const listed = config.internal !== true;
    const codex = new FakeCodex(this.script);
    if (listed) this.codex.push(codex);
    let spawned = 0;
    const session = new CodexAppServerAgentSession(config, null, createTestLogger(), async () => {
      if (spawned++ === 0) return codex.server.child;
      const fresh = new FakeCodex(this.script);
      if (listed) this.codex.push(fresh);
      return fresh.server.child;
    });
    if (listed) this.sessions.push(session);
    return session;
  }

  async resumeSession(): Promise<AgentSession> {
    throw new Error("not resumable");
  }
}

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

export default function contribute(server) {
  for (const hook of ["agent.turn.before", "agent.turn.after", "agent.finish.after"]) {
    server.addHook(hook, (event) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ hook, event }) + "\\n");
    });
  }
  return () => {};
}
`,
  );
  return directory;
}

async function recorded(log: string, agentId: string): Promise<Recorded[]> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Recorded)
    .filter((entry) => entry.event.agent.id === agentId);
}

async function hooks(log: string, agentId: string, hook: string): Promise<Recorded["event"][]> {
  return (await recorded(log, agentId)).filter((e) => e.hook === hook).map((e) => e.event);
}

async function startRoom(prefix: string, script: Script = {}) {
  const root = await createTempDir(prefix);
  const log = path.join(root, "hooks.jsonl");
  const plugin = await createRecordingPlugin(root, log);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const provider = new FakeCodexClient(script);
  const daemon: TestPaseoDaemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "work"),
    cleanup: false,
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: plugin, enabled: true } },
    agentClients: { ...createTestAgentClients(), codex: provider },
  });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  onTestFinished(() => client.close());
  const lifecycle = (agentId: string) => daemon.daemon.agentManager.getAgent(agentId)?.lifecycle;
  return { log, workspace, provider, daemon, client, lifecycle };
}

type Room = Awaited<ReturnType<typeof startRoom>>;

/** A Codex agent whose first turn ends with its commands still running. */
async function createAgent(room: Room, prompt: string, options: object | null = HELD) {
  const agent = await room.client.createAgent({
    config: {
      provider: "codex",
      cwd: room.workspace,
      ...(options ? { providerOptions: options } : {}),
    },
    initialPrompt: prompt,
  });
  await expect
    .poll(async () => (await hooks(room.log, agent.id, "agent.turn.after")).length, {
      timeout: 20_000,
    })
    .toBe(1);
  return { agentId: agent.id, codex: room.provider.codex.at(-1)! };
}

async function waitForHooks(room: Room, agentId: string, hook: string, count: number) {
  await expect
    .poll(async () => (await hooks(room.log, agentId, hook)).length, { timeout: 20_000 })
    .toBe(count);
  return hooks(room.log, agentId, hook);
}

/** Starts Codex took while a turn it had started was not yet completed. */
function startsOverOpenTurns(wire: string[]): string[] {
  const open = new Set<string>();
  const over: string[] = [];
  for (const entry of wire) {
    const [kind, turnId] = entry.split(":");
    if (kind === "joined") over.push(`a start joined ${turnId}`);
    if (kind === "start") {
      if (open.size > 0) over.push(`${turnId} over ${[...open].join(",")}`);
      open.add(turnId!);
    } else if (kind === "completed") open.delete(turnId!);
  }
  return over;
}

/** The notices the manager recorded as a person's prompts, over every turn of the agent. */
async function noticesAsPrompts(room: Room, agentId: string): Promise<string[]> {
  const ends = await hooks(room.log, agentId, "agent.turn.after");
  return ends
    .flatMap((end) => end.result?.prompts.map((prompt) => prompt.text) ?? [])
    .filter((text) => text.includes("left running"));
}

/** The agent's finishes, once a moment has passed for any late one. */
async function settledFinishes(room: Room, agentId: string) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  return hooks(room.log, agentId, "agent.finish.after");
}

/** How long each call of the session's interrupt() took, null while one has not returned. */
function timeInterrupts(session: CodexAppServerAgentSession): Array<number | null> {
  const calls: Array<number | null> = [];
  const interrupt = session.interrupt.bind(session);
  session.interrupt = async () => {
    const index = calls.push(null) - 1;
    const startedAt = Date.now();
    try {
      await interrupt();
    } finally {
      calls[index] = Date.now() - startedAt;
    }
  };
  return calls;
}

/** The manager admits a person's prompt in the tick the session announces its wake turn, before it has taken that announcement. */
function promptBesideTheWake(room: Room, agentId: string, prompt: string): Promise<void> {
  const session = room.provider.sessions.at(-1)!;
  let sent = false;
  return new Promise<void>((resolve, reject) => {
    session.subscribe((event) => {
      if (sent || event.type !== "turn_started" || ("turnId" in event && event.turnId)) return;
      sent = true;
      void (async () => {
        const run = await room.daemon.daemon.agentManager.replaceAgentRun(agentId, prompt);
        for await (const _event of run) {
          // The run is drained as a client's would be.
        }
      })().then(resolve, reject);
    });
  });
}

function heldWake() {
  let release!: () => void;
  const holdWake = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { holdWake, release };
}

test("agent.backgroundHold on Codex: a command its turn left running holds a Codex agent; its end wakes one turn that reads a notice, not a person's message, and one finish follows", async () => {
  const room = await startRoom("codex-commands-wake-");
  const { agentId, codex } = await createAgent(room, ONE);
  expect(room.lifecycle(agentId)).toBe("running");

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\nall done\n" });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });

  const entries = await recorded(room.log, agentId);
  const ends = entries.filter((entry) => entry.hook === "agent.turn.after");
  expect(ends).toHaveLength(2);
  const wake = ends[1]!.event.result!;
  expect(wake.prompts).toEqual([]);
  expect(wake.finalText).toBe("The build ended.");
  const notice = wake.items
    .map((entry) => entry.item)
    .find((item) => item.type === "tool_call" && item.name === "task_notification");
  expect(notice?.detail?.text).toContain("Exit code: 0");
  expect(notice?.detail?.text).toContain("all done");
  // The finish comes after the turn the command's end woke, not after the turn that started it.
  const finishAt = entries.findIndex((entry) => entry.hook === "agent.finish.after");
  expect(finishAt).toBeGreaterThan(entries.indexOf(ends[1]!));

  const [, wakeInput] = codex.turnStarts();
  expect(wakeInput).toContain(codex.commands[0]!.command);
  expect(room.lifecycle(agentId)).toBe("idle");
  // The option is the daemon's: Codex's own config never carries it.
  const configs = codex.server.requests().map((message) => JSON.stringify(message.params ?? {}));
  expect(configs.filter((params) => params.includes("holdBackgroundCommands"))).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a command that ends while a turn is open is told at that turn's end, in a turn of its own, and one finish follows it", async () => {
  const room = await startRoom("codex-commands-open-turn-");
  const { agentId, codex } = await createAgent(room, ONE);
  await room.client.sendMessage(agentId, SLOW);
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  // The provider has read the command's end once the next notification it sends is handled.
  codex.server.says({ threadId: THREAD, itemId: "reply-slow", text: "Thinking." });
  await expect
    .poll(
      async () =>
        (await readAllAgentTimelineItems(room.daemon.daemon.agentManager, agentId)).some(
          (item) => item.type === "assistant_message" && item.text.includes("Thinking."),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  expect(codex.turnStarts()).toEqual([ONE, SLOW]);

  codex.done();
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const starts = codex.turnStarts();
  expect(starts).toHaveLength(3);
  expect(starts[2]).toContain(codex.commands[0]!.command);
  expect(await hooks(room.log, agentId, "agent.turn.after")).toHaveLength(3);
}, 60_000);

test("agent.backgroundHold on Codex: a command that fails still ends the hold; the notice gives its exit code and only the tail of its output", async () => {
  const room = await startRoom("codex-commands-failed-");
  const { agentId, codex } = await createAgent(room, ONE);
  const { tailChars } = BACKGROUND_COMMANDS_NOTICE_LIMITS;
  const output = `${"x".repeat(tailChars)}TAIL-LINE\n`;

  codex.ends(codex.commands[0]!, { status: "failed", exitCode: 3, output });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });

  const [, wakeInput] = codex.turnStarts();
  expect(wakeInput).toContain("Exit code: 3");
  expect(wakeInput).toContain(output.slice(-tailChars));
  expect(wakeInput).not.toContain(output.slice(-tailChars - 1));
}, 60_000);

test("agent.backgroundHold on Codex: a command that ends while another still runs wakes the agent with its own notice; the agent stays held, and the other's end wakes it again before the one finish", async () => {
  const room = await startRoom("codex-commands-each-end-");
  const { agentId, codex } = await createAgent(room, TWO);
  const [build, server] = codex.commands;

  codex.ends(build!, { status: "completed", exitCode: 0, output: "built\n" });
  await waitForHooks(room, agentId, "agent.turn.after", 2);
  const starts = codex.turnStarts();
  expect(starts).toHaveLength(2);
  expect(starts[1]).toContain(build!.command);
  expect(starts[1]).not.toContain(server!.command);
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.finish.after")).toEqual([]);

  codex.ends(server!, { status: "failed", exitCode: 143, output: "" });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const later = codex.turnStarts();
  expect(later).toHaveLength(3);
  expect(later[2]).toContain(server!.command);
  expect(later[2]).not.toContain(build!.command);
}, 60_000);

test("agent.backgroundHold on Codex: two commands that end while a turn is open are told in one notice, in one wake turn after that turn's end", async () => {
  const room = await startRoom("codex-commands-two-");
  const { agentId, codex } = await createAgent(room, TWO);
  const [build, tests] = codex.commands;
  await room.client.sendMessage(agentId, SLOW);
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  codex.ends(build!, { status: "completed", exitCode: 0, output: "built\n" });
  codex.ends(tests!, { status: "failed", exitCode: 1, output: "1 failed\n" });
  // The provider has read both ends once the next notification it sends is handled.
  codex.server.says({ threadId: THREAD, itemId: "reply-slow", text: "Thinking." });
  await expect
    .poll(
      async () =>
        (await readAllAgentTimelineItems(room.daemon.daemon.agentManager, agentId)).some(
          (item) => item.type === "assistant_message" && item.text.includes("Thinking."),
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  expect(codex.turnStarts()).toEqual([TWO, SLOW]);

  codex.done();
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  const starts = codex.turnStarts();
  expect(starts).toHaveLength(3);
  expect(starts[2]).toContain(build!.command);
  expect(starts[2]).toContain(tests!.command);
  expect(await hooks(room.log, agentId, "agent.turn.after")).toHaveLength(3);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop releases a held Codex agent at once and ends nothing; the command's end still wakes one turn, reported as a finish of its own", async () => {
  const room = await startRoom("codex-commands-stop-");
  const { agentId, codex } = await createAgent(room, ONE);

  await room.client.cancelAgent(agentId);
  expect(room.lifecycle(agentId)).toBe("idle");
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  expect(codex.server.requests().some((message) => message.method === "turn/interrupt")).toBe(
    false,
  );

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  expect(codex.turnStarts()).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop of the turn that started a command ends that command with its turn: the agent is not held, and the command's end wakes nothing", async () => {
  const room = await startRoom("codex-commands-stop-turn-");
  const agent = await room.client.createAgent({
    config: { provider: "codex", cwd: room.workspace, providerOptions: HELD },
    initialPrompt: OPEN,
  });
  await waitForHooks(room, agent.id, "agent.turn.before", 1);
  const codex = room.provider.codex.at(-1)!;
  await expect.poll(() => codex.commands.length, { timeout: 10_000 }).toBe(1);

  await room.client.cancelAgent(agent.id);
  const [stopped] = await waitForHooks(room, agent.id, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  // The interrupt's sweep ended the command, which Codex reports failed after the turn's end.
  await expect
    .poll(
      () =>
        codex.server
          .requests()
          .some((message) => message.method === "thread/backgroundTerminals/terminate"),
      { timeout: 10_000 },
    )
    .toBe(true);

  // The next prompt's turn is the only one after the Stop.
  await room.client.sendMessage(agent.id, QUIET);
  await waitForHooks(room, agent.id, "agent.finish.after", 2);
  expect(codex.turnStarts()).toEqual([OPEN, QUIET]);
  expect(await hooks(room.log, agent.id, "agent.turn.before")).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop of the turn that started a command Codex gave no process id leaves that command counted, since nothing can end it, and its end wakes the agent", async () => {
  const room = await startRoom("codex-commands-stop-turn-no-id-");
  const agent = await room.client.createAgent({
    config: { provider: "codex", cwd: room.workspace, providerOptions: HELD },
    initialPrompt: OPEN_NO_ID,
  });
  await waitForHooks(room, agent.id, "agent.turn.before", 1);
  const codex = room.provider.codex.at(-1)!;
  const session = room.provider.sessions.at(-1)!;
  await expect.poll(() => codex.commands.length, { timeout: 10_000 }).toBe(1);

  await room.client.cancelAgent(agent.id);
  const [stopped] = await waitForHooks(room, agent.id, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  expect(
    codex.server
      .requests()
      .some((message) => message.method === "thread/backgroundTerminals/terminate"),
  ).toBe(false);
  expect(session.hasPendingBackgroundWork()).toBe(true);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "served\n" });
  await expect
    .poll(() => codex.turnStarts().filter((text) => text.includes("left running")), {
      timeout: 10_000,
    })
    .toHaveLength(1);
  await waitForHooks(room, agent.id, "agent.finish.after", 2);
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agent.id)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: the app-server's exit while its agent is held releases it in error", async () => {
  const room = await startRoom("codex-commands-exit-");
  const { agentId, codex } = await createAgent(room, ONE);

  codex.server.disconnect();
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome?.kind).toBe("error");
  expect(room.lifecycle(agentId)).toBe("error");
}, 60_000);

test("agent.backgroundHold on Codex: a prompt sent while the wake turn starts waits for it to be cut, so Codex never gets a second turn start over an open turn", async () => {
  let releaseWake!: () => void;
  const holdWake = new Promise<void>((resolve) => {
    releaseWake = resolve;
  });
  const room = await startRoom("codex-commands-race-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts().length, { timeout: 10_000 }).toBe(2);
  const sending = room.client.sendMessage(agentId, QUIET);
  setTimeout(releaseWake, 200);
  await sending;
  await waitForHooks(room, agentId, "agent.finish.after", 1);

  const methods = codex.server
    .requests()
    .filter((message) => "id" in message)
    .map((message) => String(message.method))
    .filter((method) => method === "turn/start" || method === "turn/interrupt");
  expect(methods).toEqual(["turn/start", "turn/start", "turn/interrupt", "turn/start"]);
  const interrupt = codex.server.requests().find((message) => message.method === "turn/interrupt");
  expect((interrupt!.params as { turnId?: string }).turnId).toBe("turn-2");
  expect(codex.turnStarts()[2]).toBe(QUIET);
}, 60_000);

test("agent.backgroundHold on Codex: a command that starts and ends within its turn owes the agent nothing: it is finished at that turn's end, and no wake turn starts", async () => {
  const room = await startRoom("codex-commands-within-turn-");
  const { agentId, codex } = await createAgent(room, CHECK);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });

  await room.client.sendMessage(agentId, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(codex.turnStarts()).toEqual([CHECK, QUIET]);
}, 60_000);

test("agent.backgroundHold on Codex: a command that ends while the wake turn is starting is told in a wake of its own after that turn, never in a second start beside it", async () => {
  let releaseWake!: () => void;
  const holdWake = new Promise<void>((resolve) => {
    releaseWake = resolve;
  });
  const room = await startRoom("codex-commands-wake-starting-", { holdWake });
  const { agentId, codex } = await createAgent(room, TWO);
  const [build, server] = codex.commands;

  codex.ends(build!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts().length, { timeout: 10_000 }).toBe(2);
  codex.ends(server!, { status: "completed", exitCode: 0, output: "served\n" });
  // The fake app-server's notifications reach the session within milliseconds.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.turnStarts()).toHaveLength(2);

  releaseWake();
  // Each wake turn of this fake runs until it is ended here.
  await expect.poll(() => codex.opened, { timeout: 10_000 }).toEqual(["turn-2"]);
  codex.done();
  await expect.poll(() => codex.opened, { timeout: 10_000 }).toEqual(["turn-2", "turn-3"]);
  const starts = codex.turnStarts();
  expect(starts[1]).not.toContain(server!.command);
  expect(starts[2]).toContain(server!.command);
  codex.done();
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
}, 60_000);

test("agent.backgroundHold on Codex: a wake turn Codex refuses to start ends the agent's run in error; the agent is not left running", async () => {
  const room = await startRoom("codex-commands-wake-refused-", { refuseWake: true });
  const { agentId, codex } = await createAgent(room, ONE);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome?.kind).toBe("error");
  expect(room.lifecycle(agentId)).not.toBe("running");
}, 60_000);

test("agent.backgroundHold on Codex: without the option, a Codex agent is finished at its turn's end while its command runs, and the command's end wakes nothing", async () => {
  const room = await startRoom("codex-commands-off-");
  const { agentId, codex } = await createAgent(room, ONE, null);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await room.client.sendMessage(agentId, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(codex.turnStarts()).toEqual([ONE, QUIET]);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt the manager admits as the wake turn is announced cuts that turn before its own start, so one turn is open at a time on the wire", async () => {
  const room = await startRoom("codex-commands-beside-wake-");
  const { agentId, codex } = await createAgent(room, ONE);
  const interrupts = timeInterrupts(room.provider.sessions.at(-1)!);
  promptBesideTheWake(room, agentId, QUIET);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(3);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  expect(codex.turnStarts()[2]).toBe(QUIET);
  // The wake turn's own end reaches no run: the prompt's run ends once, at its own turn's end.
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
  expect(interrupts.every((ms) => ms !== null && ms < 2_000)).toBe(true);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt admitted as the wake turn is announced, before Codex names it, waits for the name, cuts it and then starts", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-beside-unnamed-wake-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);
  const interrupts = timeInterrupts(room.provider.sessions.at(-1)!);
  promptBesideTheWake(room, agentId, QUIET);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  // The fake app-server's answers reach the session within milliseconds.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.turnStarts()).toHaveLength(2);

  release();
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(codex.wire.slice(-4)).toEqual([
    "interrupt:turn-2",
    "completed:turn-2",
    "start:turn-3",
    "completed:turn-3",
  ]);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
  expect(interrupts.every((ms) => ms !== null && ms < 2_000)).toBe(true);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt that waits on a wake turn Codex refuses to start goes once, when the refusal comes", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-beside-refused-wake-", {
    holdWake,
    refuseWake: true,
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, QUIET);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.turnStarts()).toHaveLength(2);
  release();
  await expect
    .poll(() => codex.wire.filter((entry) => entry.startsWith("start:")), { timeout: 10_000 })
    .toEqual(["start:turn-1", "start:turn-3"]);
  await expect
    .poll(async () => (await hooks(room.log, agentId, "agent.turn.after")).length, {
      timeout: 10_000,
    })
    .toBeGreaterThanOrEqual(2);
  expect(codex.wire).toContain("refused:turn-2");
  expect(codex.turnStarts().filter((text) => text === QUIET)).toHaveLength(1);
  // The refusal belonged to the run the prompt replaced: the prompt's run ends at its own turn's end.
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: the app-server's exit while a prompt waits on the unnamed wake turn fails that prompt's start, and nothing is left waiting", async () => {
  const { holdWake } = heldWake();
  const room = await startRoom("codex-commands-beside-wake-exit-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);
  const session = room.provider.sessions.at(-1)!;
  const interrupts = timeInterrupts(session);
  const prompt = promptBesideTheWake(room, agentId, QUIET).then(
    () => ({ rejected: false as const, error: null }),
    (error: unknown) => ({ rejected: true as const, error }),
  );

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  codex.server.disconnect();

  const promptResult = await prompt;
  expect(promptResult.rejected).toBe(true);
  expect(promptResult.error).toBeInstanceOf(Error);
  expect((promptResult.error as Error).message).toMatch(/exited/i);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finishes[0]!.outcome?.kind).toBe("error");
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome?.kind)).toEqual([
    "error",
  ]);
  expect(codex.turnStarts()).toHaveLength(2);
  // Every turn the manager began has ended: the prompt's start did not stay waiting on the wake.
  const begun = (await hooks(room.log, agentId, "agent.turn.before")).length;
  await expect
    .poll(async () => (await hooks(room.log, agentId, "agent.turn.after")).length, {
      timeout: 10_000,
    })
    .toBe(begun);
  expect(room.lifecycle(agentId)).toBe("error");
  expect(room.daemon.daemon.agentManager.hasInFlightRun(agentId)).toBe(false);
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
  expect(interrupts.every((ms) => ms !== null && ms < 2_000)).toBe(true);
}, 60_000);

test("agent.backgroundHold on Codex: the app-server's exit while a replacement prompt waits on a tracked unnamed wake turn with another command running fails the start once, clears held work, and lets a later prompt recover", async () => {
  const { holdWake } = heldWake();
  const room = await startRoom("codex-commands-tracked-wake-exit-", { holdWake });
  const { agentId, codex } = await createAgent(room, TWO);
  const session = room.provider.sessions.at(-1)!;

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  const replacement = (async () => {
    const run = await room.daemon.daemon.agentManager.replaceAgentRun(agentId, QUIET);
    for await (const _event of run) {
      // Drained as a client would.
    }
  })().then(
    () => ({ rejected: false as const, error: null }),
    (error: unknown) => ({ rejected: true as const, error }),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.turnStarts()).toHaveLength(2);

  codex.server.disconnect();
  const replacementOutcome = await replacement;
  expect(replacementOutcome.rejected).toBe(true);
  expect((replacementOutcome.error as Error).message).toMatch(/exited/i);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome?.kind)).toEqual([
    "error",
  ]);
  expect(codex.turnStarts()).toHaveLength(2);
  expect(room.lifecycle(agentId)).toBe("error");
  expect(room.daemon.daemon.agentManager.hasInFlightRun(agentId)).toBe(false);
  expect(session.hasPendingBackgroundWork()).toBe(false);

  // A subsequent prompt recovers cleanly on a fresh reconnect and produces one idle finish.
  await room.client.sendMessage(agentId, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome?.kind)).toEqual([
    "error",
    "idle",
  ]);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: the app-server's exit after a person's Stop cut an unnamed wake turn leaves the stopped agent idle with no second finish", async () => {
  const { holdWake } = heldWake();
  const room = await startRoom("codex-commands-stop-then-exit-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  await room.client.cancelAgent(agentId);
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  expect(room.lifecycle(agentId)).toBe("idle");

  codex.server.disconnect();
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "stopped" },
  ]);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop while a prompt waits on the unnamed wake turn stops it at once, and the prompt never starts", async () => {
  const { holdWake } = heldWake();
  const room = await startRoom("codex-commands-beside-wake-stop-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, QUIET);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const stoppedAt = Date.now();
  await room.client.cancelAgent(agentId);

  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "stopped" });
  expect(Date.now() - stoppedAt).toBeLessThan(2_000);
  expect(codex.turnStarts()).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop while Codex has not named the wake turn ends its run at once; the turn is interrupted once named and reaches no one", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-stop-unnamed-wake-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  const stoppedAt = Date.now();
  await room.client.cancelAgent(agentId);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "stopped" });
  expect(Date.now() - stoppedAt).toBeLessThan(2_000);

  release();
  await expect
    .poll(() => codex.wire.slice(-2), { timeout: 10_000 })
    .toEqual(["interrupt:turn-2", "completed:turn-2"]);
  expect((await settledFinishes(room, agentId)).map((entry) => entry.outcome)).toEqual([
    { kind: "stopped" },
  ]);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: a notice lists no more than its bound of commands and says how many it leaves out", async () => {
  const room = await startRoom("codex-commands-many-");
  const { agentId, codex } = await createAgent(room, MANY);
  const { commands: bound } = BACKGROUND_COMMANDS_NOTICE_LIMITS;
  await room.client.sendMessage(agentId, SLOW);
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  for (const command of codex.commands) {
    codex.ends(command, { status: "completed", exitCode: 0, output: "done\n" });
  }
  await new Promise((resolve) => setTimeout(resolve, 300));
  codex.done();

  await waitForHooks(room, agentId, "agent.finish.after", 1);
  const [, , notice] = codex.turnStarts();
  expect(codex.commands).toHaveLength(bound + 1);
  expect(notice).toContain(codex.commands[bound - 1]!.command);
  expect(notice).not.toContain(codex.commands[bound]!.command);
  expect(notice).toContain("1 more are not listed.");
}, 60_000);

/** An agent of the room that sends messages through upstream's agent-message path. */
async function createSender(room: Room): Promise<string> {
  const sender = await room.client.createAgent({
    provider: "claude",
    cwd: room.workspace,
    title: "Sender",
  });
  return sender.id;
}

/** The agent's turn ends whose prompts include `text`. */
async function turnEndsOf(room: Room, agentId: string, text: string) {
  const ended = await hooks(room.log, agentId, "agent.turn.after");
  return ended.filter((event) =>
    event.result?.prompts.some((prompt) => prompt.text.includes(text)),
  );
}

test("agent.backgroundHold on Codex: an agent's steer to a held Codex agent starts its turn at once, and the hold goes on past it: one finish comes once the command ends", async () => {
  const room = await startRoom("codex-commands-steer-");
  const { agentId, codex } = await createAgent(room, ONE);
  const senderId = await createSender(room);

  await expect(
    room.client.sendAgentMessage(agentId, "Steer to the other API", {
      sourceAgentId: senderId,
      activeTurnBehavior: "steer",
    }),
  ).resolves.toMatchObject({ disposition: "turn_started", activeTurnBehavior: "steer" });
  await expect
    .poll(() => turnEndsOf(room, agentId, "Steer to the other API"), { timeout: 10_000 })
    .toEqual([expect.objectContaining({ outcome: { kind: "completed" } })]);
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.finish.after")).toEqual([]);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await hooks(room.log, agentId, "agent.turn.after")).toHaveLength(3);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: an agent's queued message to a held Codex agent waits for the whole hold and starts its turn once the agent is at rest", async () => {
  const room = await startRoom("codex-commands-queue-");
  const { agentId, codex } = await createAgent(room, ONE);
  const senderId = await createSender(room);

  await expect(
    room.client.sendAgentMessage(agentId, "Report when done", {
      sourceAgentId: senderId,
      activeTurnBehavior: "queue",
    }),
  ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
  // The message's quiet window closes; from then on it waits only for the agent to be at rest.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(codex.turnStarts()).toHaveLength(1);
  expect(room.lifecycle(agentId)).toBe("running");

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect
    .poll(() => turnEndsOf(room, agentId, "Report when done"), { timeout: 10_000 })
    .toHaveLength(1);
  const [finish] = await hooks(room.log, agentId, "agent.finish.after");
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
}, 60_000);

/** A Codex agent whose open turn started a command, with an agent's message queued and ready behind that turn, held once the turn ends. */
async function heldTurnWithQueuedMessage(room: Room) {
  const agent = await room.client.createAgent({
    config: { provider: "codex", cwd: room.workspace, providerOptions: HELD },
    initialPrompt: OPEN,
  });
  const codex = room.provider.codex.at(-1)!;
  await expect.poll(() => codex.commands.length, { timeout: 10_000 }).toBe(1);
  const senderId = await createSender(room);
  await expect(
    room.client.sendAgentMessage(agent.id, "Report when done", {
      sourceAgentId: senderId,
      activeTurnBehavior: "queue",
    }),
  ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
  // The message's quiet window closes while the turn runs: it is ready when the turn ends.
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  codex.done();
  await waitForHooks(room, agent.id, "agent.turn.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(room.lifecycle(agent.id)).toBe("running");
  expect(codex.turnStarts()).toHaveLength(1);
  return { agentId: agent.id, codex };
}

async function nextTurnPending(room: Room, agentId: string) {
  return (await room.client.fetchAgent(agentId))?.agent.nextTurnPending;
}

test("agent.backgroundHold on Codex: a message ready when a held turn ends waits for the hold, then runs once, and the agent rests with nothing pending", async () => {
  const room = await startRoom("codex-commands-ready-queue-");
  const { agentId, codex } = await heldTurnWithQueuedMessage(room);
  expect(await nextTurnPending(room, agentId)).toBeUndefined();

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect
    .poll(() => turnEndsOf(room, agentId, "Report when done"), { timeout: 10_000 })
    .toHaveLength(1);
  await expect.poll(() => room.lifecycle(agentId), { timeout: 10_000 }).toBe("idle");
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(await turnEndsOf(room, agentId, "Report when done")).toHaveLength(1);
  expect(await nextTurnPending(room, agentId)).toBeUndefined();
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop of an agent held with a message ready leaves no next turn pending: it rests stopped and the message waits", async () => {
  const room = await startRoom("codex-commands-ready-stop-");
  const { agentId, codex } = await heldTurnWithQueuedMessage(room);

  await room.client.cancelAgent(agentId);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "stopped" },
  ]);
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(codex.turnStarts()).toHaveLength(1);
  expect(await nextTurnPending(room, agentId)).toBeUndefined();
}, 60_000);

test("agent.backgroundHold on Codex: an agent's interrupt sent at the wake turn's announcement, before Codex names it, waits for the name, cuts it and then starts, so one turn is open at a time on the wire", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-steer-wake-", { holdWake });
  const { agentId, codex } = await createAgent(room, ONE);
  const senderId = await createSender(room);
  const session = room.provider.sessions.at(-1)!;
  const interrupted = new Promise<unknown>((resolve) => {
    const stop = session.subscribe((event) => {
      if (event.type !== "turn_started" || ("turnId" in event && event.turnId)) return;
      stop();
      resolve(
        room.client.sendAgentMessage(agentId, "Steer to the other API", {
          sourceAgentId: senderId,
          activeTurnBehavior: "interrupt",
        }),
      );
    });
  });

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  // The interrupt's start reaches the session within milliseconds and waits there for the name.
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.turnStarts()).toHaveLength(2);

  release();
  await expect(interrupted).resolves.toMatchObject({
    disposition: "turn_started",
    activeTurnBehavior: "interrupt",
  });
  await expect
    .poll(() => turnEndsOf(room, agentId, "Steer to the other API"), { timeout: 10_000 })
    .toHaveLength(1);
  expect(codex.wire.slice(-4)).toEqual([
    "interrupt:turn-2",
    "completed:turn-2",
    "start:turn-3",
    "completed:turn-3",
  ]);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

/** A held agent whose wake turn Codex accepts and has not named: its turn start went out, no name came. */
async function unnamedWake(prefix: string, prompt: string, script: Script = {}) {
  const { holdWake, release } = heldWake();
  const room = await startRoom(prefix, { holdWake, ...script });
  const { agentId, codex } = await createAgent(room, prompt);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  return { room, agentId, codex, release, session: room.provider.sessions.at(-1)! };
}

/** A person's message, ended: its turn started on Codex's wire and its end reached the plugin. */
async function personSays(room: Room, agentId: string, codex: FakeCodex, text: string) {
  const starts = codex.turnStarts().length;
  await room.client.sendMessage(agentId, text);
  await expect.poll(() => codex.turnStarts().slice(starts), { timeout: 20_000 }).toEqual([text]);
  await expect
    .poll(async () => (await turnEndsOf(room, agentId, text)).length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(1);
}

test("agent.backgroundHold on Codex: a person's message to an agent whose wake turn Codex never names starts its turn once the cut's bound has passed, and ends; the agent then rests", async () => {
  const { room, agentId, codex, session } = await unnamedWake("codex-commands-never-named-", ONE);

  await personSays(room, agentId, codex, QUIET);

  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(codex.wire.filter((entry) => entry.startsWith("interrupt:"))).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: after a person's Stop of an agent whose wake turn Codex never names, one finish, the agent at rest and holding nothing; the next message starts and ends", async () => {
  const { room, agentId, codex, session } = await unnamedWake(
    "codex-commands-never-named-stop-",
    ONE,
  );

  await room.client.cancelAgent(agentId);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "stopped" });
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);

  await personSays(room, agentId, codex, QUIET);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes.map((entry) => entry.outcome)).toEqual([{ kind: "stopped" }, { kind: "idle" }]);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: a wake turn a start has waited its bound for is given up: a second message starts with it still unnamed, and the next command's end wakes the agent again", async () => {
  const { room, agentId, codex } = await unnamedWake("codex-commands-given-up-", TWO);

  await personSays(room, agentId, codex, QUIET);
  // The other command still runs: the agent stays held, by the command alone.
  expect(room.lifecycle(agentId)).toBe("running");
  await personSays(room, agentId, codex, SAY_AGAIN);

  codex.ends(codex.commands[1]!, { status: "completed", exitCode: 0, output: "tested\n" });
  await expect
    .poll(() => codex.turnStarts().filter((text) => text.includes("left running")), {
      timeout: 10_000,
    })
    .toHaveLength(2);
  expect(codex.wire.filter((entry) => entry.startsWith("interrupt:"))).toEqual([]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a given-up wake turn that Codex names late is interrupted, and nothing of it reaches a run", async () => {
  const { room, agentId, codex, release } = await unnamedWake("codex-commands-named-late-", ONE);
  await personSays(room, agentId, codex, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  const begun = (await hooks(room.log, agentId, "agent.turn.before")).length;

  release();
  await expect
    .poll(() => codex.wire.slice(-2), { timeout: 10_000 })
    .toEqual(["interrupt:turn-2", "completed:turn-2"]);
  expect((await settledFinishes(room, agentId)).map((entry) => entry.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await hooks(room.log, agentId, "agent.turn.before")).toHaveLength(begun);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

/** A prompt the manager admits now, beside whatever the agent runs, drained as a client's would be. */
function promptNow(room: Room, agentId: string, prompt: string): void {
  void (async () => {
    const run = await room.daemon.daemon.agentManager.replaceAgentRun(agentId, prompt);
    for await (const _event of run) {
      // The run is drained as a client's would be.
    }
  })();
}

/** The prompt that cut the recorded Codex's wake turn-2 ran as a turn of its own, turn-3, after the wake was interrupted on its announcement. */
async function promptRanAsItsOwn(room: Room, agentId: string, codex: FakeCodex) {
  await expect
    .poll(
      () => codex.wire.some((entry) => entry === "completed:turn-3" || entry.startsWith("joined:")),
      {
        timeout: 20_000,
      },
    )
    .toBe(true);
  expect(codex.wire.slice(codex.wire.indexOf("start:turn-2"))).toEqual([
    "start:turn-2",
    "announced:turn-2",
    "interrupt:turn-2",
    "completed:turn-2",
    "start:turn-3",
    "announced:turn-3",
    "completed:turn-3",
  ]);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  const own = (await hooks(room.log, agentId, "agent.turn.after")).at(-1)!;
  expect(own.outcome).toEqual({ kind: "completed" });
  expect(JSON.stringify(own.result)).not.toContain("left running");
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}

test("agent.backgroundHold on Codex: where Codex's answer names the wake turn, a prompt that cuts the wake before its answer puts no interrupt on the wire until Codex announces the wake, one after, and runs as a turn of its own", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-cut-before-answer-", {
    holdWake,
    holdsWakeAnswer: true,
    answersWakeId: true,
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, QUIET);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("start:turn-2");
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  await promptRanAsItsOwn(room, agentId, codex);
}, 60_000);

test("agent.backgroundHold on Codex: where Codex's answer names the wake turn, a prompt that cuts the wake between its answer and its announcement puts no interrupt on the wire until the announcement, one after, and runs as a turn of its own", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-cut-before-announcement-", {
    holdWake,
    answersWakeId: true,
  });
  const { agentId, codex } = await createAgent(room, ONE);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("start:turn-2");
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await new Promise((resolve) => setTimeout(resolve, 200));
  promptNow(room, agentId, QUIET);
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  await promptRanAsItsOwn(room, agentId, codex);
}, 60_000);

test("agent.backgroundHold on Codex: a given-up wake turn its answer named, which Codex announces late while a prompt's turn is open, is interrupted on its announcement and reaches no run; the prompt's turn ends as its own", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-answer-named-late-", {
    holdWake,
    answersWakeId: true,
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, SLOW);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 20_000 }).toHaveLength(3);
  expect(codex.turnStarts()[2]).toBe(SLOW);
  expect(codex.wire.filter((entry) => entry.startsWith("interrupt"))).toEqual([]);
  const begun = (await hooks(room.log, agentId, "agent.turn.before")).length;
  const ended = (await hooks(room.log, agentId, "agent.turn.after")).length;

  release();
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("completed:turn-2");
  const late = codex.wire.slice(codex.wire.indexOf("announced:turn-2"));
  expect(late).toEqual(["announced:turn-2", "interrupt:turn-2", "completed:turn-2"]);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room.log, agentId, "agent.turn.after")).toHaveLength(ended);

  codex.completes("turn-3");
  await waitForHooks(room, agentId, "agent.turn.after", ended + 1);
  const own = (await hooks(room.log, agentId, "agent.turn.after")).at(-1)!;
  expect(own.outcome).toEqual({ kind: "completed" });
  expect(JSON.stringify(own.result)).not.toContain("left running");
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await hooks(room.log, agentId, "agent.turn.before")).toHaveLength(begun);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: where Codex's answer names the wake turn, a command's end wakes the agent, and the wake turn runs and ends as its own with nothing interrupted", async () => {
  const room = await startRoom("codex-commands-answer-plain-wake-", { answersWakeId: true });
  const { agentId, codex } = await createAgent(room, ONE);

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(codex.wire).toEqual([
    "start:turn-1",
    "announced:turn-1",
    "completed:turn-1",
    "start:turn-2",
    "announced:turn-2",
    "completed:turn-2",
  ]);
  expect(codex.opened).toContain("turn-2");
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 2);
  expect(ends.map((end) => end.outcome)).toEqual([{ kind: "completed" }, { kind: "completed" }]);
  expect(await hooks(room.log, agentId, "agent.turn.before")).toHaveLength(2);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: where Codex's answer names the wake turn, a person's Stop before Codex announces it ends the run at once and interrupts the turn on the wire once Codex announces it; one finish, the agent at rest and holding nothing; the next message starts and ends", async () => {
  const { room, agentId, codex, session, release } = await unnamedWake(
    "codex-commands-answer-named-stop-",
    ONE,
    { answersWakeId: true },
  );

  await room.client.cancelAgent(agentId);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "stopped" });
  expect(codex.wire.filter((entry) => entry.startsWith("interrupt"))).toEqual([]);
  release();
  await expect
    .poll(() => codex.wire.slice(-3), { timeout: 10_000 })
    .toEqual(["announced:turn-2", "interrupt:turn-2", "completed:turn-2"]);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);

  await personSays(room, agentId, codex, QUIET);
  expect(codex.wire.slice(-3)).toEqual(["start:turn-3", "announced:turn-3", "completed:turn-3"]);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes.map((entry) => entry.outcome)).toEqual([{ kind: "stopped" }, { kind: "idle" }]);
}, 60_000);

/** Two commands outlive the first turn; the first's end starts a wake Codex holds; the second ends behind it; then a person's Stop. */
async function stopWithASecondEndBehind(prefix: string, script: Script) {
  const { holdWake, release } = heldWake();
  const room = await startRoom(prefix, { holdWake, laterWakesPlay: true, ...script });
  const { agentId, codex } = await createAgent(room, TWO);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  codex.ends(codex.commands[1]!, { status: "completed", exitCode: 0, output: "tested\n" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await room.client.cancelAgent(agentId);
  return { room, agentId, codex, release, session: room.provider.sessions.at(-1)! };
}

/** The second command's end woke the agent: a wake turn of its own that tells it, one finish for it after the first's. */
async function secondEndWakes(
  room: Room,
  agentId: string,
  codex: FakeCodex,
  session: CodexAppServerAgentSession,
  first: string,
) {
  const wakes = () => codex.turnStarts().filter((text) => text.includes("left running"));
  await expect.poll(() => wakes().length, { timeout: 10_000 }).toBe(2);
  expect(wakes()[1]).toContain("tested");
  await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome?.kind)).toEqual([
    first,
    "idle",
  ]);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}

test("agent.backgroundHold on Codex: after a person's Stop of a wake its answer named, a second command's end that waited behind that wake wakes the agent", async () => {
  const { room, agentId, codex, session, release } = await stopWithASecondEndBehind(
    "codex-commands-stop-end-behind-named-",
    { answersWakeId: true },
  );
  release();
  await secondEndWakes(room, agentId, codex, session, "stopped");
  const wake = codex.wire.slice(codex.wire.indexOf("announced:turn-2"));
  expect(wake.slice(0, 3)).toEqual(["announced:turn-2", "interrupt:turn-2", "completed:turn-2"]);
}, 60_000);

test("agent.backgroundHold on Codex: after a person's Stop of a wake Codex never names, a second command's end that waited behind that wake wakes the agent once the cut's bound has passed", async () => {
  const { room, agentId, codex, session } = await stopWithASecondEndBehind(
    "codex-commands-stop-end-behind-unnamed-",
    {},
  );
  await secondEndWakes(room, agentId, codex, session, "stopped");
  expect(codex.wire.filter((entry) => entry.startsWith("interrupt:"))).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a wake turn Codex refuses to start leaves the slot, and a command's end that waited behind it wakes the agent", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-refused-end-behind-", {
    holdWake,
    refuseWake: true,
    laterWakesPlay: true,
  });
  const { agentId, codex } = await createAgent(room, TWO);
  const session = room.provider.sessions.at(-1)!;
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  codex.ends(codex.commands[1]!, { status: "completed", exitCode: 0, output: "tested\n" });
  await new Promise((resolve) => setTimeout(resolve, 300));

  release();
  await secondEndWakes(room, agentId, codex, session, "error");
  expect(codex.wire).toContain("refused:turn-2");
}, 60_000);

/** A held agent whose wake, named by its answer, a person stops before Codex announces it; Codex then announces it and the wake starts a command. */
async function stoppedWakeStartsCommand(prefix: string, command: { processId?: string }) {
  const { room, agentId, codex, session, release } = await unnamedWake(prefix, ONE, {
    answersWakeId: true,
    wakeStartsCommand: command,
    laterWakesPlay: true,
  });
  await room.client.cancelAgent(agentId);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  release();
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("completed:turn-2");
  return { room, agentId, codex, session };
}

test("agent.backgroundHold on Codex: a command a cut wake turn starts is ended by its process id once Codex accepts the wake's interrupt, as any interrupted turn's are, and holds nothing", async () => {
  const { room, agentId, codex, session } = await stoppedWakeStartsCommand(
    "codex-commands-cut-wake-command-",
    { processId: "4460" },
  );

  await expect
    .poll(
      () =>
        codex.server
          .requests()
          .filter((message) => message.method === "thread/backgroundTerminals/terminate")
          .map((message) => (message.params as { processId?: unknown }).processId),
      { timeout: 10_000 },
    )
    .toEqual(["4460"]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(codex.turnStarts().filter((text) => text.includes("left running"))).toHaveLength(1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "stopped" },
  ]);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: a command a cut wake turn starts with no process id stays counted after the wake's interrupt, and its end wakes the agent", async () => {
  const { room, agentId, codex, session } = await stoppedWakeStartsCommand(
    "codex-commands-cut-wake-command-unnamed-",
    {},
  );

  expect(session.hasPendingBackgroundWork()).toBe(true);
  codex.ends(codex.commands.at(-1)!, { status: "completed", exitCode: 0, output: "late\n" });
  await expect
    .poll(() => codex.turnStarts().filter((text) => text.includes("left running")), {
      timeout: 10_000,
    })
    .toHaveLength(2);
  expect(codex.turnStarts().at(-1)).toContain("run the wake step");
  await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: after a person's Stop of a wake its answer named, a command still running stays counted, and its end wakes the agent", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-stop-named-wake-other-runs-", {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
  });
  const { agentId, codex } = await createAgent(room, TWO);
  const session = room.provider.sessions.at(-1)!;
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 10_000 }).toHaveLength(2);
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  await room.client.cancelAgent(agentId);
  expect(codex.wire.filter((entry) => entry.startsWith("interrupt"))).toEqual([]);
  release();
  await expect
    .poll(() => codex.wire.slice(-3), { timeout: 10_000 })
    .toEqual(["announced:turn-2", "interrupt:turn-2", "completed:turn-2"]);
  expect(session.hasPendingBackgroundWork()).toBe(true);

  codex.ends(codex.commands[1]!, { status: "completed", exitCode: 0, output: "tested\n" });
  await secondEndWakes(room, agentId, codex, session, "stopped");
}, 60_000);

/** The notice texts of the wake turns Codex was asked to start, in order. */
function wakesOf(codex: FakeCodex): string[] {
  return codex.turnStarts().filter((text) => text.includes("left running"));
}

/** A wake Codex holds before its announcement, cut by a prompt at its start; Codex then announces it. */
async function promptCutsHeldWake(prefix: string, prompt: string, script: Script) {
  const { holdWake, release } = heldWake();
  const room = await startRoom(prefix, {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
    ...script,
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, prompt);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("start:turn-2");
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  return { room, agentId, codex, session: room.provider.sessions.at(-1)! };
}

test("agent.backgroundHold on Codex: a prompt that cuts a wake whose notice Codex never recorded runs as its own turn; then one wake tells the same ends, and one finish follows", async () => {
  const { room, agentId, codex, session } = await promptCutsHeldWake(
    "codex-commands-notice-lost-",
    QUIET,
    { wakeNoticeItem: "lostIfInterruptedFirst" },
  );

  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(2);
  const [first, second] = wakesOf(codex);
  expect(second).toBe(first);
  expect(codex.turnStarts()).toEqual([ONE, first, QUIET, first]);
  expect(codex.recordedAt.has("turn-2")).toBe(false);
  await expect.poll(() => codex.recordedAt.has("turn-4"), { timeout: 10_000 }).toBe(true);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  const ends = await hooks(room.log, agentId, "agent.turn.after");
  expect(ends.at(-1)!.outcome).toEqual({ kind: "completed" });
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt that cuts a wake whose notice Codex recorded after the interrupt was written does not tell its ends again", async () => {
  const { room, agentId, codex, session } = await promptCutsHeldWake(
    "codex-commands-notice-after-interrupt-",
    QUIET,
    { wakeNoticeItem: "afterInterrupt" },
  );

  await expect.poll(() => codex.wire, { timeout: 20_000 }).toContain("completed:turn-3");
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.recordedAt.get("turn-2")).toBeGreaterThan(codex.wire.indexOf("interrupt:turn-2"));
  expect(wakesOf(codex)).toHaveLength(1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(session.hasPendingBackgroundWork()).toBe(false);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt that cuts a wake whose notice Codex recorded before the interrupt was written does not tell its ends again", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-notice-before-interrupt-", {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
  });
  const { agentId, codex } = await createAgent(room, ONE);
  const session = room.provider.sessions.at(-1)!;
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("start:turn-2");
  release();
  await expect.poll(() => codex.recordedAt.has("turn-2"), { timeout: 10_000 }).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  promptNow(room, agentId, QUIET);

  await expect.poll(() => codex.wire, { timeout: 20_000 }).toContain("completed:turn-3");
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.recordedAt.get("turn-2")).toBeLessThanOrEqual(
    codex.wire.indexOf("interrupt:turn-2"),
  );
  expect(wakesOf(codex)).toHaveLength(1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(session.hasPendingBackgroundWork()).toBe(false);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop of a wake whose notice Codex never recorded leaves its ends owed; a wake of its own tells them, a finish of its own", async () => {
  const { room, agentId, codex, session, release } = await unnamedWake(
    "codex-commands-notice-lost-stop-",
    ONE,
    { answersWakeId: true, wakeNoticeItem: "lostIfInterruptedFirst", laterWakesPlay: true },
  );

  await room.client.cancelAgent(agentId);
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  release();
  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(2);
  const [first, second] = wakesOf(codex);
  expect(second).toBe(first);
  expect(codex.turnStarts()).toEqual([ONE, first, first]);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes.map((entry) => entry.outcome)).toEqual([{ kind: "stopped" }, { kind: "idle" }]);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a wake that Codex completes with no record of its notice is not told again", async () => {
  const room = await startRoom("codex-commands-notice-never-recorded-", {
    answersWakeId: true,
    wakeNoticeItem: "never",
  });
  const { agentId, codex } = await createAgent(room, ONE);
  const session = room.provider.sessions.at(-1)!;

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(codex.recordedAt.has("turn-2")).toBe(false);
  expect(codex.wire).toContain("completed:turn-2");
  expect(wakesOf(codex)).toHaveLength(1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(session.hasPendingBackgroundWork()).toBe(false);
}, 60_000);

test("agent.backgroundHold on Codex: ends given back by a wake whose notice Codex never recorded go first in the next notice, with an end that came while that wake waited", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-notice-lost-order-", {
    holdWake,
    answersWakeId: true,
    wakeNoticeItem: "lostIfInterruptedFirst",
    laterWakesPlay: true,
  });
  const { agentId, codex } = await createAgent(room, TWO);
  promptBesideTheWake(room, agentId, QUIET);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("start:turn-2");
  codex.ends(codex.commands[1]!, { status: "completed", exitCode: 0, output: "tested\n" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();

  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(2);
  const [first, second] = wakesOf(codex);
  expect(first).toContain("run step 0");
  expect(first).not.toContain("run step 1");
  expect(second).toContain("2 commands left running in the background have ended.");
  expect(second!.indexOf("run step 0")).toBeLessThan(second!.indexOf("run step 1"));
  expect(second!.indexOf("run step 0")).toBeGreaterThan(-1);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
}, 60_000);

test("agent.backgroundHold on Codex: a given-up wake whose notice Codex never recorded, announced and interrupted late while a prompt's turn is open, gives its ends back, told after that turn", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-notice-lost-given-up-", {
    holdWake,
    answersWakeId: true,
    wakeNoticeItem: "lostIfInterruptedFirst",
    laterWakesPlay: true,
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, SLOW);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 20_000 }).toHaveLength(3);
  expect(codex.turnStarts()[2]).toBe(SLOW);

  release();
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("completed:turn-2");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(codex.recordedAt.has("turn-2")).toBe(false);
  expect(wakesOf(codex)).toHaveLength(1);

  codex.completes("turn-3");
  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(2);
  expect(wakesOf(codex)[1]).toBe(wakesOf(codex)[0]);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}, 60_000);

/** The prompt's run through the manager's replace path, drained: "ran", or the message it was refused with. */
function promptOutcome(room: Room, agentId: string, prompt: string): Promise<string> {
  return (async () => {
    const run = await room.daemon.daemon.agentManager.replaceAgentRun(agentId, prompt);
    for await (const _event of run) {
      // The run is drained as a client's would be.
    }
    return "ran";
  })().catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
}

/** Codex announces the held wake turn-2; once the session has read that, the wake is its own turn. */
async function wakeAnnounced(codex: FakeCodex) {
  await expect
    .poll(() => codex.wire.includes("announced:turn-2"), { timeout: 10_000, interval: 1 })
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 5));
}

/** A held wake for the end of the agent's first command, released to be announced. */
async function announcedWake(prefix: string, prompt: string, script: Script) {
  const { holdWake, release } = heldWake();
  const room = await startRoom(prefix, {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
    ...script,
  });
  const { agentId, codex } = await createAgent(room, prompt);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("start:turn-2");
  release();
  await wakeAnnounced(codex);
  return { room, agentId, codex, session: room.provider.sessions.at(-1)! };
}

async function oneIdleFinish(room: Room, agentId: string, session: CodexAppServerAgentSession) {
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect((await settledFinishes(room, agentId)).map((finish) => finish.outcome)).toEqual([
    { kind: "idle" },
  ]);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);
  expect(await noticesAsPrompts(room, agentId)).toEqual([]);
}

test("agent.backgroundHold on Codex: a prompt that replaces an announced wake whose notice Codex never recorded is not refused: it runs as its own turn, then one wake tells the given-back ends", async () => {
  const { room, agentId, codex, session } = await announcedWake(
    "codex-commands-replace-announced-lost-",
    ONE,
    { wakeNoticeItem: "lostIfInterruptedFirst" },
  );

  expect(await promptOutcome(room, agentId, QUIET)).toBe("ran");
  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(2);
  const [first, second] = wakesOf(codex);
  expect(second).toBe(first);
  expect(codex.turnStarts()).toEqual([ONE, first, QUIET, first]);
  expect(codex.recordedAt.has("turn-2")).toBe(false);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  await oneIdleFinish(room, agentId, session);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt that replaces an announced wake while a second command's end waits is not refused: it runs, then one wake tells that end", async () => {
  const { room, agentId, codex, session } = await announcedWake(
    "codex-commands-replace-announced-second-",
    TWO,
    {},
  );
  codex.ends(codex.commands[1]!, { status: "completed", exitCode: 0, output: "tested\n" });
  await new Promise((resolve) => setTimeout(resolve, 5));

  expect(await promptOutcome(room, agentId, QUIET)).toBe("ran");
  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(2);
  const [first, second] = wakesOf(codex);
  expect(codex.turnStarts()).toEqual([TWO, first, QUIET, second]);
  expect(first).toContain("run step 0");
  expect(first).not.toContain("run step 1");
  expect(second).toContain("run step 1");
  expect(second).not.toContain("run step 0");
  expect(codex.recordedAt.has("turn-2")).toBe(true);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  await oneIdleFinish(room, agentId, session);
}, 60_000);

test("agent.backgroundHold on Codex: a person's Stop of an announced wake whose notice Codex never recorded finishes it stopped at once; the given-back ends wake the agent once the interrupt's bound has passed", async () => {
  const { room, agentId, codex, session } = await announcedWake(
    "codex-commands-stop-announced-lost-",
    ONE,
    { wakeNoticeItem: "lostIfInterruptedFirst" },
  );

  const stoppedAt = Date.now();
  await room.client.cancelAgent(agentId);
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  await new Promise((resolve) => setTimeout(resolve, stoppedAt + 1_000 - Date.now()));
  expect(codex.wire).toContain("completed:turn-2");
  expect(wakesOf(codex)).toHaveLength(1);
  await expect.poll(() => wakesOf(codex).length, { timeout: 10_000, interval: 10 }).toBe(2);
  expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(1_900);
  const [first, second] = wakesOf(codex);
  expect(second).toBe(first);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes.map((entry) => entry.outcome)).toEqual([{ kind: "stopped" }, { kind: "idle" }]);
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(session.hasPendingBackgroundWork()).toBe(false);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt that replaces a person's turn while a command's end waits for that turn is not refused: it runs, then one wake tells the end", async () => {
  const room = await startRoom("codex-commands-replace-foreground-", { answersWakeId: true });
  const { agentId, codex } = await createAgent(room, ONE);
  const session = room.provider.sessions.at(-1)!;
  const slow = promptOutcome(room, agentId, SLOW);
  await expect
    .poll(() => codex.wire.includes("announced:turn-2"), { timeout: 10_000, interval: 1 })
    .toBe(true);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(wakesOf(codex)).toEqual([]);

  expect(await promptOutcome(room, agentId, QUIET)).toBe("ran");
  await slow;
  await expect.poll(() => wakesOf(codex).length, { timeout: 20_000 }).toBe(1);
  expect(codex.turnStarts()).toEqual([ONE, SLOW, QUIET, wakesOf(codex)[0]]);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  await oneIdleFinish(room, agentId, session);
}, 60_000);

test("agent.backgroundHold on Codex: a prompt that comes after a Stop, inside the interrupt's bound, ends the wait: the given-back ends wake the agent at that prompt's end, not when the bound passes", async () => {
  const { room, agentId, codex, session } = await announcedWake(
    "codex-commands-stop-then-prompt-",
    ONE,
    { wakeNoticeItem: "lostIfInterruptedFirst" },
  );

  const stoppedAt = Date.now();
  await room.client.cancelAgent(agentId);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(await promptOutcome(room, agentId, QUIET)).toBe("ran");
  await expect.poll(() => wakesOf(codex).length, { timeout: 10_000, interval: 10 }).toBe(2);
  expect(Date.now() - stoppedAt).toBeLessThan(1_500);
  const [first, second] = wakesOf(codex);
  expect(second).toBe(first);
  expect(codex.turnStarts()).toEqual([ONE, first, QUIET, first]);
  expect(startsOverOpenTurns(codex.wire)).toEqual([]);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes.map((entry) => entry.outcome)).toEqual([{ kind: "stopped" }, { kind: "idle" }]);
  expect(session.hasPendingBackgroundWork()).toBe(false);
}, 60_000);

/** The session's own timers from here on, each with whether it is still set: neither run nor cleared. */
function sessionTimers() {
  const timers = new Map<unknown, boolean>();
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const caller =
      (new Error().stack ?? "")
        .split("\n")
        .slice(1)
        .find((frame) => !/node_modules|codex-background-commands\.e2e/.test(frame)) ?? "";
    let handle: unknown = null;
    const fire = (...fired: unknown[]) => {
      timers.set(handle, false);
      callback(...fired);
    };
    handle = set(caller.includes("codex-app-server-agent") ? fire : callback, delay, ...args);
    if (caller.includes("codex-app-server-agent")) timers.set(handle, true);
    return handle;
  }) as typeof setTimeout);
  vi.spyOn(globalThis, "clearTimeout").mockImplementation(((handle?: unknown) => {
    if (timers.has(handle)) timers.set(handle, false);
    clear(handle as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout);
  onTestFinished(() => vi.restoreAllMocks());
  return () => [...timers.values()].filter(Boolean).length;
}

test.each(["close", "exit"] as const)(
  "agent.backgroundHold on Codex: the session's %s while a Stop's interrupt waits for a start leaves no timer of the session's set",
  async (end) => {
    const { room, agentId, codex, session } = await announcedWake(
      `codex-commands-stop-then-${end}-`,
      ONE,
      { wakeNoticeItem: "lostIfInterruptedFirst" },
    );
    const setTimers = sessionTimers();
    await room.client.cancelAgent(agentId);
    await waitForHooks(room, agentId, "agent.finish.after", 1);
    await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("completed:turn-2");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(setTimers()).toBeGreaterThan(0);

    if (end === "close") await session.close();
    else codex.server.disconnect();
    await expect.poll(setTimers, { timeout: 1_000, interval: 10 }).toBe(0);
    expect(wakesOf(codex)).toHaveLength(1);
  },
  60_000,
);

test("agent.backgroundHold on Codex: without the option, a person's Stop of a turn leaves no timer of the session's set, and no wake follows", async () => {
  const room = await startRoom("codex-commands-stop-without-option-", { answersWakeId: true });
  const { agentId, codex } = await createAgent(room, QUIET, null);
  const slow = promptOutcome(room, agentId, SLOW);
  await expect
    .poll(() => codex.wire.includes("announced:turn-2"), { timeout: 10_000, interval: 1 })
    .toBe(true);
  const setTimers = sessionTimers();

  await room.client.cancelAgent(agentId);
  await slow;
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("completed:turn-2");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(setTimers()).toBe(0);
  expect(codex.turnStarts()).toEqual([QUIET, SLOW]);
}, 60_000);

/** A held Codex agent whose first turn, on a prompt that starts nothing, is open on the wire. */
async function agentAtWork(room: Room) {
  const agent = await room.client.createAgent({
    config: { provider: "codex", cwd: room.workspace, providerOptions: HELD },
    initialPrompt: SLOW,
  });
  await expect.poll(() => room.provider.codex.at(-1)?.open, { timeout: 10_000 }).toBe("turn-1");
  return { agentId: agent.id, codex: room.provider.codex.at(-1)!, turnId: "turn-1" };
}

/** Whether the agent was woken: the notices of the wake turns Codex was asked to start, once a moment has passed for a late one. */
async function settledWakes(codex: FakeCodex, waitMs = 500): Promise<string[]> {
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  return wakesOf(codex);
}

test("agent.backgroundHold on Codex: a command whose call yielded and that ends in its turn's last model step, before the turn's end, is owed as one still running then: its end wakes one turn, and one finish follows it", async () => {
  const room = await startRoom("codex-commands-final-step-");
  const { agentId, codex, turnId } = await agentAtWork(room);
  const build = codex.startsCommandIn(turnId, "build", "4501");
  // The step that started it ends: its call yielded with the command still running.
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId });
  codex.ends(build, { status: "completed", exitCode: 0, output: "built\nall done\n" });
  codex.server.says({ threadId: THREAD, itemId: "reply-final", text: "The build runs on." });
  // The last step, which never read the command's end, ends; then the turn.
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId });
  codex.done();

  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const entries = await recorded(room.log, agentId);
  const ends = entries.filter((entry) => entry.hook === "agent.turn.after");
  expect(ends).toHaveLength(2);
  const wake = ends[1]!.event.result!;
  expect(wake.prompts).toEqual([]);
  const notice = wake.items
    .map((entry) => entry.item)
    .find((item) => item.type === "tool_call" && item.name === "task_notification");
  expect(notice?.detail?.text).toContain(build.command);
  expect(notice?.detail?.text).toContain("Exit code: 0");
  expect(notice?.detail?.text).toContain("all done");
  const finishAt = entries.findIndex((entry) => entry.hook === "agent.finish.after");
  expect(finishAt).toBeGreaterThan(entries.indexOf(ends[1]!));
  expect(await settledFinishes(room, agentId)).toHaveLength(1);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: a command whose call yielded and that ends with two model steps after it in its turn was read by its model: it owes nothing, and no wake turn starts", async () => {
  const room = await startRoom("codex-commands-read-in-turn-");
  const { agentId, codex, turnId } = await agentAtWork(room);
  const build = codex.startsCommandIn(turnId, "build", "4501");
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId });
  codex.ends(build, { status: "completed", exitCode: 0, output: "built\n" });
  // A step that polls the ended command, then the step that answers.
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId });
  codex.server.says({ threadId: THREAD, itemId: "reply-read", text: "It built." });
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId });
  codex.done();

  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(await settledWakes(codex)).toEqual([]);
  expect(await hooks(room.log, agentId, "agent.finish.after")).toHaveLength(1);
}, 60_000);

test("agent.backgroundHold on Codex: a command that ends before its turn's end, after its model wrote while it ran, is owed as one still running then: its end wakes one turn", async () => {
  const room = await startRoom("codex-commands-wrote-while-running-");
  const { agentId, codex, turnId } = await agentAtWork(room);
  const build = codex.startsCommandIn(turnId, "build", "4501");
  codex.server.says({ threadId: THREAD, itemId: "reply-started", text: "The build runs." });
  codex.ends(build, { status: "completed", exitCode: 0, output: "built\n" });
  codex.done();

  await waitForHooks(room, agentId, "agent.finish.after", 1);
  const wakes = await settledWakes(codex);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(build.command);
  expect(await hooks(room.log, agentId, "agent.turn.after")).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on Codex: a command its model wrote to after it ended in its turn, by its item id or by its process id, owes nothing, and no wake turn starts", async () => {
  const room = await startRoom("codex-commands-polled-in-turn-");
  const { agentId, codex, turnId } = await agentAtWork(room);
  const build = codex.startsCommandIn(turnId, "build", "4501");
  const tests = codex.startsCommandIn(turnId, "tests", "4502");
  codex.server.says({ threadId: THREAD, itemId: "reply-started", text: "Both run." });
  codex.ends(build, { status: "completed", exitCode: 0, output: "built\n" });
  codex.ends(tests, { status: "completed", exitCode: 0, output: "tested\n" });
  codex.server.typesIntoTerminal({
    threadId: THREAD,
    turnId,
    itemId: build.itemId,
    processId: "9901",
    text: "",
  });
  codex.server.typesIntoTerminal({
    threadId: THREAD,
    turnId,
    itemId: "poll-tests",
    processId: tests.processId,
    text: "",
  });
  codex.server.says({ threadId: THREAD, itemId: "reply-read", text: "Both passed." });
  codex.done();

  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(await settledWakes(codex)).toEqual([]);
}, 60_000);

test("agent.backgroundHold on Codex: a command an earlier turn left running that ends in a later turn is owed at that turn's end, however many model steps follow it there", async () => {
  const room = await startRoom("codex-commands-outlived-read-later-");
  const { agentId, codex } = await createAgent(room, ONE);
  await room.client.sendMessage(agentId, SLOW);
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await expect.poll(() => codex.open, { timeout: 10_000 }).toBe("turn-2");

  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId: "turn-2" });
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId: "turn-2" });
  codex.server.says({ threadId: THREAD, itemId: "reply-slow", text: "Thought it over." });
  codex.done();

  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const wakes = wakesOf(codex);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(codex.commands[0]!.command);
}, 60_000);

test("agent.backgroundHold on Codex: of two commands whose calls yielded and that ended before a person's Stop interrupted their turn, the one Codex gave a process id owes nothing, and the other's end wakes the agent once the interrupt's bound has passed", async () => {
  const room = await startRoom("codex-commands-stop-after-step-");
  const { agentId, codex, turnId } = await agentAtWork(room);
  const build = codex.startsCommandIn(turnId, "build", "4501");
  const server = codex.startsCommandIn(turnId, "server", "");
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId });
  codex.ends(build, { status: "completed", exitCode: 0, output: "built\n" });
  codex.ends(server, { status: "completed", exitCode: 0, output: "served\n" });

  await room.client.cancelAgent(agentId);
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  const wakes = await settledWakes(codex);
  expect(wakes).toHaveLength(1);
  expect(wakes[0]).toContain(server.command);
  expect(wakes[0]).not.toContain(build.command);
}, 60_000);

test("agent.backgroundHold on Codex: a given-up wake whose command yielded and ended before Codex ended the wake on its own, refusing its interrupt, is owed that command once the prompt's turn ends; a late step of the wake marks none of that turn's commands", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-cut-wake-step-ends-", {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
    wakeStartsCommand: { processId: "4480", endsInStep: true, andTurnEnds: true },
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, SLOW);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 20_000 }).toHaveLength(3);
  await expect.poll(() => codex.open, { timeout: 10_000 }).toBe("turn-3");
  const check = codex.startsCommandIn("turn-3", "check", "4490");

  release();
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("interrupt-refused:turn-2");
  codex.ends(check, { status: "completed", exitCode: 0, output: "ok\n" });
  codex.completes("turn-3");

  await expect.poll(() => wakesOf(codex), { timeout: 10_000 }).toHaveLength(2);
  const wakes = await settledWakes(codex);
  expect(wakes).toHaveLength(2);
  expect(wakes[1]).toContain("run the wake step");
  expect(wakes[1]).not.toContain(check.command);
  await expect.poll(() => room.lifecycle(agentId), { timeout: 10_000 }).toBe("idle");
}, 60_000);

test("agent.backgroundHold on Codex: a given-up wake whose command yielded and ended before Codex accepted the wake's interrupt owes that command to no one, as any interrupted turn's", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-cut-wake-step-interrupted-", {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
    wakeStartsCommand: { processId: "4480", endsInStep: true },
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, SLOW);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 20_000 }).toHaveLength(3);
  await expect.poll(() => codex.open, { timeout: 10_000 }).toBe("turn-3");

  release();
  await expect
    .poll(() => codex.wire.slice(codex.wire.indexOf("announced:turn-2")), { timeout: 10_000 })
    .toEqual(["announced:turn-2", "interrupt:turn-2", "completed:turn-2"]);
  codex.completes("turn-3");

  await expect.poll(() => room.lifecycle(agentId), { timeout: 10_000 }).toBe("idle");
  expect(await settledWakes(codex, 2_500)).toHaveLength(1);
}, 60_000);

test("agent.backgroundHold on Codex: a given-up wake's late model step reads none of the ends of the turn that cut it: a command of that turn that yielded and ended, with one step of its own after, is owed at that turn's end", async () => {
  const { holdWake, release } = heldWake();
  const room = await startRoom("codex-commands-cut-wake-late-step-", {
    holdWake,
    answersWakeId: true,
    laterWakesPlay: true,
    wakeStartsCommand: { processId: "4480", endsInStep: true, andTurnEnds: true },
  });
  const { agentId, codex } = await createAgent(room, ONE);
  promptBesideTheWake(room, agentId, SLOW);
  codex.ends(codex.commands[0]!, { status: "completed", exitCode: 0, output: "built\n" });
  await expect.poll(() => codex.turnStarts(), { timeout: 20_000 }).toHaveLength(3);
  await expect.poll(() => codex.open, { timeout: 10_000 }).toBe("turn-3");
  const check = codex.startsCommandIn("turn-3", "check", "4490");
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId: "turn-3" });
  codex.ends(check, { status: "completed", exitCode: 0, output: "ok\n" });

  release();
  await expect.poll(() => codex.wire, { timeout: 10_000 }).toContain("interrupt-refused:turn-2");
  codex.server.updatesTokenUsage({ threadId: THREAD, turnId: "turn-3" });
  codex.completes("turn-3");

  await expect.poll(() => wakesOf(codex), { timeout: 10_000 }).toHaveLength(2);
  expect(wakesOf(codex)[1]).toContain(check.command);
  await expect.poll(() => room.lifecycle(agentId), { timeout: 10_000 }).toBe("idle");
}, 60_000);
