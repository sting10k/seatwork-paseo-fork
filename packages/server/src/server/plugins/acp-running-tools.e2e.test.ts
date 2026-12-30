import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { experimental_createMCPClient } from "ai";
import { expect, onTestFinished, test, vi } from "vitest";
import { RUNNING_TOOLS_TURN_TIMES } from "../agent/providers/acp-running-tools.js";
import { readAllAgentTimelineItems } from "../agent/test-utils/read-timeline.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { ownerRequest } from "../test-utils/owner-request.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

const PLUGIN_ID = "acp-running-tools-seam";
const PROVIDER_ID = "stub-acp";
const STUB = fileURLToPath(
  new URL("../agent/providers/test-utils/fake-acp-session-agent.mjs", import.meta.url),
);
const HELD = { holdRunningTools: true };
const BUILD = "Start the build in the background";
const QUICK = "Run the check";
const RACE = "Start the build and wait for it";
const QUIET = "Say hello";
const LONG = "Write it all out";
const ASK = "Start the build, then ask before you go on";

/** What the stub does, by prompt text: see its head comment. */
const PROMPTS = {
  [BUILD]: {
    frames: ["tool:build:in_progress", "say:Started the build.", "usage"],
  },
  [QUICK]: {
    frames: ["tool:check:in_progress", "say:Ran it.", "tool:check:completed", "usage"],
  },
  [LONG]: {
    frames: ["tool:long:in_progress", "say:Out of room."],
    stopReason: "max_tokens",
  },
  [ASK]: {
    frames: ["tool:build:in_progress", "perm:go", "say:Going on.", "usage"],
  },
  [RACE]: {
    frames: ["tool:race:in_progress", "say:Started."],
    after: ["tool:race:completed", "say:It passed.", "usage"],
  },
};

/** The frames the trial's agent sent once its command ended: its reply, closed by a usage update. */
const BUILD_ENDS = [
  "tool:build:completed",
  "thought",
  "usage",
  "tool:look:in_progress",
  "tool:look:completed",
  "say:The build passed.",
  "usage",
];

interface Recorded {
  hook: string;
  event: {
    agent: { id: string };
    outcome?: { kind: string };
    result?: {
      prompts: Array<{ text: string }>;
      items: Array<{ item: { type: string } }>;
      finalText: string | null;
    } | null;
  };
}

const pluginSource = (log: string) => `import { appendFileSync } from "node:fs";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const any = z.any();

export default function contribute(server) {
  for (const hook of ["agent.turn.before", "agent.turn.after", "agent.finish.after"]) {
    server.addHook(hook, (event) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ hook, event }) + "\\n");
    });
  }
  server.handle(defineRpc({ name: "reload", input: any, output: any }), ({ agentId }) =>
    server.paseo.agents.ref(agentId).reload({ systemPrompt: "again" }),
  );
  server.handle(defineRpc({ name: "deliver", input: any, output: any }), ({ agentId, text }) =>
    server.paseo.agents.ref(agentId).deliver(text, { when: "idle" }),
  );
  return () => undefined;
}
`;

async function readLines<T>(file: string): Promise<T[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

async function startRoom(
  prefix: string,
  options: { held?: boolean; loadSession?: boolean; replay?: string[] } = {},
) {
  const root = await createTempDir(prefix);
  const log = path.join(root, "hooks.jsonl");
  const requests = path.join(root, "requests.jsonl");
  const control = path.join(root, "control.jsonl");
  const plugin = path.join(root, "plugin");
  const workspace = path.join(root, "workspace");
  await mkdir(plugin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(control, "");
  await writeFile(
    path.join(plugin, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(path.join(plugin, "index.server.ts"), pluginSource(log));
  const scenario = {
    log: requests,
    loadSession: options.loadSession === true,
    prompts: PROMPTS,
    replay: options.replay ?? [],
    control,
    logCancels: true,
  };
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "work"),
    cleanup: false,
    providerOverrides: {
      [PROVIDER_ID]: {
        extends: "acp",
        label: "Stub ACP",
        command: [process.execPath, STUB, JSON.stringify(scenario)],
        ...(options.held === false ? {} : { options: HELD }),
      },
    },
    pluginsEnabled: true,
    plugins: {
      [PLUGIN_ID]: { source: "directory", path: plugin, enabled: true },
    },
  });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  onTestFinished(() => client.close());
  await expect
    .poll(async () => (await client.listPlugins()).map((entry) => entry.status), {
      timeout: 30_000,
    })
    .toEqual(["running"]);
  const lifecycle = (agentId: string) => daemon.daemon.agentManager.getAgent(agentId)?.lifecycle;
  /** Frames the agent sends with no prompt open, or its exit. */
  const agentSends = (command: { frames?: string[]; exit?: number }) =>
    appendFile(control, JSON.stringify(command) + "\n");
  const methods = async () =>
    (await readLines<{ method: string }>(requests)).map((request) => request.method);
  /** The prompts the stub was sent that contain `text`. */
  const prompted = async (text: string) =>
    (await readLines<{ method: string; params: { text: string } }>(requests)).filter(
      (request) => request.method === "session/prompt" && request.params.text.includes(text),
    ).length;
  const said = async (agentId: string) =>
    (await readAllAgentTimelineItems(daemon.daemon.agentManager, agentId))
      .flatMap((item) => (item.type === "assistant_message" ? [item.text] : []))
      .join("");
  return {
    log,
    workspace,
    client,
    manager: daemon.daemon.agentManager,
    lifecycle,
    agentSends,
    methods,
    prompted,
    said,
    daemon,
  };
}

type Room = Awaited<ReturnType<typeof startRoom>>;

async function hooks(room: Room, agentId: string, hook: string): Promise<Recorded["event"][]> {
  return (await readLines<Recorded>(room.log))
    .filter((entry) => entry.hook === hook && entry.event.agent.id === agentId)
    .map((entry) => entry.event);
}

async function waitForHooks(room: Room, agentId: string, hook: string, count: number) {
  await expect
    .poll(async () => (await hooks(room, agentId, hook)).length, {
      timeout: 20_000,
    })
    .toBe(count);
  return hooks(room, agentId, hook);
}

/** An agent on the stub whose first turn, on `prompt`, has ended. */
async function createAgent(room: Room, prompt: string) {
  const agent = await room.client.createAgent({
    config: { provider: PROVIDER_ID, cwd: room.workspace },
    initialPrompt: prompt,
  });
  await waitForHooks(room, agent.id, "agent.turn.after", 1);
  return agent.id;
}

test("agent.backgroundHold on ACP: a tool call its turn left running holds the agent; what the agent sends once it ends is one turn of its own, and one finish follows with its reply", async () => {
  const room = await startRoom("acp-running-tools-held-");
  const agentId = await createAgent(room, BUILD);
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);

  await room.agentSends({ frames: BUILD_ENDS });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const ends = await hooks(room, agentId, "agent.turn.after");
  expect(ends).toHaveLength(2);
  expect(ends[1]!.result!.prompts).toEqual([]);
  expect(ends[1]!.result!.finalText).toBe("The build passed.");
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on ACP: when the agent says nothing after its tool call ends, its turn closes after upstream's quiet time, and the finish follows", async () => {
  // First, so it runs last: the daemon closes on the clock its timers were set on.
  onTestFinished(() => void vi.useRealTimers());
  const room = await startRoom("acp-running-tools-quiet-");
  const agentId = await createAgent(room, BUILD);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
    shouldAdvanceTime: true,
  });

  await room.agentSends({ frames: ["tool:build:completed"] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await vi.advanceTimersByTimeAsync(RUNNING_TOOLS_TURN_TIMES.settleDelayMs * 4);
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);

  await vi.advanceTimersByTimeAsync(RUNNING_TOOLS_TURN_TIMES.quietLimitMs);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(await hooks(room, agentId, "agent.turn.after")).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on ACP: a person's Stop releases a held agent and sends the agent nothing; the call's end still opens one turn, reported as a finish of its own", async () => {
  const room = await startRoom("acp-running-tools-stop-");
  const agentId = await createAgent(room, BUILD);

  await room.client.cancelAgent(agentId);
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  expect(room.lifecycle(agentId)).toBe("idle");
  expect(await room.methods()).not.toContain("session/cancel");

  await room.agentSends({ frames: BUILD_ENDS });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  expect((await hooks(room, agentId, "agent.turn.after"))[1]!.result!.finalText).toBe(
    "The build passed.",
  );
}, 60_000);

test("agent.backgroundHold on ACP: a call the history replays as running when the session is loaded again holds nothing", async () => {
  const room = await startRoom("acp-running-tools-replay-", {
    loadSession: true,
    replay: ["tool:old:in_progress"],
  });
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await expect(room.client.invokePluginRpc(PLUGIN_ID, "reload", { agentId })).resolves.toEqual({
    appliedTo: "live_session",
  });
  expect(await room.methods()).toContain("session/load");

  await room.client.sendMessage(agentId, QUIET);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on ACP: a call that ends within its turn, just before the turn's response, holds nothing", async () => {
  const room = await startRoom("acp-running-tools-ended-");
  const agentId = await createAgent(room, QUICK);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on ACP: a call that ends in the same write as its turn's response is read after it: the agent is held, and what follows is a turn of its own", async () => {
  const room = await startRoom("acp-running-tools-race-");
  const agentId = await createAgent(room, RACE);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const ends = await hooks(room, agentId, "agent.turn.after");
  expect(ends).toHaveLength(2);
  expect(ends[0]!.result!.finalText).toBe("Started.");
  expect(ends[1]!.result!.finalText).toBe("It passed.");
}, 60_000);

test("agent.backgroundHold on ACP: a turn that ends other than by end_turn holds nothing, though a call it opened is still running", async () => {
  const room = await startRoom("acp-running-tools-max-tokens-");
  const agentId = await createAgent(room, LONG);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on ACP: a turn a new prompt cuts while the agent is held drops none of the earlier turn's calls: the hold goes on past the next turn", async () => {
  const room = await startRoom("acp-running-tools-cut-");
  const agentId = await createAgent(room, BUILD);
  await room.client.sendMessage(agentId, "hold");
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  await room.client.sendMessage(agentId, QUIET);
  await waitForHooks(room, agentId, "agent.turn.after", 3);
  expect(await room.methods()).toContain("session/cancel");
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);

  await room.agentSends({ frames: BUILD_ENDS });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect((await hooks(room, agentId, "agent.turn.after"))[3]!.result!.finalText).toBe(
    "The build passed.",
  );
}, 60_000);

test("agent.backgroundHold on ACP: the agent's exit while it is held releases it in error", async () => {
  const room = await startRoom("acp-running-tools-exit-");
  const agentId = await createAgent(room, BUILD);
  expect(room.lifecycle(agentId)).toBe("running");

  await room.agentSends({ exit: 3 });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome?.kind).toBe("error");
}, 60_000);

test("agent.backgroundHold on ACP: a prompt during the agent's own turn ends that turn here at once, sends no cancel, and goes; the finish follows its turn", async () => {
  const room = await startRoom("acp-running-tools-prompt-");
  const agentId = await createAgent(room, BUILD);
  // A reply no usage update closes: the turn stays open for the quiet time.
  await room.agentSends({
    frames: ["tool:build:completed", "say:Looking at it."],
  });
  await waitForHooks(room, agentId, "agent.turn.before", 2);

  const sentAt = Date.now();
  await room.client.sendMessage(agentId, QUIET);
  await waitForHooks(room, agentId, "agent.turn.before", 3);
  // At once: the manager waits up to 2 s for an interrupt to end a run before it ends it by force.
  expect(Date.now() - sentAt).toBeLessThan(1_500);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const ends = await hooks(room, agentId, "agent.turn.after");
  expect(ends).toHaveLength(3);
  expect(ends[2]!.result!.prompts.map((prompt) => prompt.text)).toEqual([QUIET]);
  const methods = await room.methods();
  expect(methods).not.toContain("session/cancel");
  expect(methods.filter((method) => method === "session/prompt")).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on ACP: a tool call that fails ends the hold as one that completes does: its end opens one turn, and one finish follows", async () => {
  const room = await startRoom("acp-running-tools-failed-");
  const agentId = await createAgent(room, BUILD);

  await room.agentSends({ frames: ["tool:build:failed", "say:The build failed.", "usage"] });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect((await hooks(room, agentId, "agent.turn.after"))[1]!.result!.finalText).toBe(
    "The build failed.",
  );
}, 60_000);

test("agent.backgroundHold on ACP: a usage update the agent sends before its reply does not close its own turn: a reply after a pause is in that turn, and one finish follows it", async () => {
  // First, so it runs last: the daemon closes on the clock its timers were set on.
  onTestFinished(() => void vi.useRealTimers());
  const room = await startRoom("acp-running-tools-early-usage-");
  const agentId = await createAgent(room, BUILD);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
    shouldAdvanceTime: true,
  });

  // The trial's agent: the call's end, a thought and a usage update, then more work before it replies.
  await room.agentSends({ frames: ["tool:build:completed", "thought", "usage"] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await vi.advanceTimersByTimeAsync(RUNNING_TOOLS_TURN_TIMES.settleDelayMs * 4);
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);

  await room.agentSends({ frames: BUILD_ENDS.slice(3) });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const ends = await hooks(room, agentId, "agent.turn.after");
  expect(ends).toHaveLength(2);
  expect(ends[1]!.result!.finalText).toBe("The build passed.");
}, 60_000);

test("agent.backgroundHold on ACP: a call that ends just after a reply its usage update settled while the call ran starts the settle over: the reply after it is in that turn, and one finish follows it", async () => {
  // First, so it runs last: the daemon closes on the clock its timers were set on.
  onTestFinished(() => void vi.useRealTimers());
  const room = await startRoom("acp-running-tools-interim-reply-");
  const agentId = await createAgent(room, BUILD);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
    shouldAdvanceTime: true,
  });

  // An interim reply, settled while the build still ran, then the build's end inside the settle delay.
  await room.agentSends({ frames: ["say:Still building.", "usage", "tool:build:completed"] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await vi.advanceTimersByTimeAsync(RUNNING_TOOLS_TURN_TIMES.settleDelayMs * 4);
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);

  await room.agentSends({ frames: ["say:The build passed.", "usage"] });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  const ends = await hooks(room, agentId, "agent.turn.after");
  expect(ends).toHaveLength(2);
  expect(ends[1]!.result!.finalText).toBe("The build passed.");
}, 60_000);

test("agent.backgroundHold on ACP: a reply its usage update settled while a call still runs ends the agent's own turn after upstream's settle delay, and the agent stays held", async () => {
  // First, so it runs last: the daemon closes on the clock its timers were set on.
  onTestFinished(() => void vi.useRealTimers());
  const room = await startRoom("acp-running-tools-interim-settled-");
  const agentId = await createAgent(room, BUILD);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
    shouldAdvanceTime: true,
  });

  await room.agentSends({ frames: ["say:Still building.", "usage"] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await vi.advanceTimersByTimeAsync(RUNNING_TOOLS_TURN_TIMES.settleDelayMs * 4);
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 2);
  expect(ends[1]!.result!.finalText).toBe("Still building.");
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);
}, 60_000);

test("agent.backgroundHold on ACP: a usage update alone, sent while the agent is held, opens no turn", async () => {
  const room = await startRoom("acp-running-tools-bare-usage-");
  const agentId = await createAgent(room, BUILD);

  await room.agentSends({ frames: ["usage"] });
  // The stub reads its control file every 20 ms.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await hooks(room, agentId, "agent.turn.before")).toHaveLength(1);
  expect(room.lifecycle(agentId)).toBe("running");

  await room.agentSends({ frames: BUILD_ENDS });
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(await hooks(room, agentId, "agent.turn.before")).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on ACP: after a person's Stop, the idle runtime cleanup may not stop the agent's process while its call still runs, and may once it has ended", async () => {
  const room = await startRoom("acp-running-tools-runtime-");
  const agentId = await createAgent(room, BUILD);
  await room.client.cancelAgent(agentId);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  const canStop = () =>
    room.manager.getRuntimeCleanupCandidates().find((candidate) => candidate.agentId === agentId)!
      .canStopRuntime!();
  expect(await canStop()).toBe(false);

  await room.agentSends({ frames: BUILD_ENDS });
  await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(await canStop()).toBe(true);
}, 60_000);

test("agent.backgroundHold on ACP: a provider entry without the option holds nothing, as upstream", async () => {
  const room = await startRoom("acp-running-tools-off-", { held: false });
  const agentId = await createAgent(room, BUILD);
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });

  await room.agentSends({ frames: BUILD_ENDS });
  await expect.poll(() => room.said(agentId), { timeout: 10_000 }).toContain("The build passed.");
  expect(await hooks(room, agentId, "agent.turn.before")).toHaveLength(1);
  expect(await hooks(room, agentId, "agent.finish.after")).toHaveLength(1);
}, 60_000);

test("agent.backgroundHold on ACP: what the agent sends of its own accord with no prompt open and nothing held, as a timer's wake, is one turn of its own from its first frame, and one finish follows its reply", async () => {
  const room = await startRoom("acp-running-tools-own-wake-");
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);

  await room.agentSends({
    frames: [
      "thought",
      "usage",
      "tool:timer:in_progress",
      "tool:timer:completed",
      "say:Timer handled.",
      "usage",
    ],
  });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  const ends = await hooks(room, agentId, "agent.turn.after");
  expect(ends).toHaveLength(2);
  expect(ends[1]!.result!.prompts).toEqual([]);
  expect(ends[1]!.result!.finalText).toBe("Timer handled.");
  expect(ends[1]!.result!.items[0]!.item.type).toBe("reasoning");
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on ACP: a plan the agent sends of its own accord with nothing held opens a turn of its own, which closes after upstream's quiet time when nothing follows", async () => {
  // First, so it runs last: the daemon closes on the clock its timers were set on.
  onTestFinished(() => void vi.useRealTimers());
  const room = await startRoom("acp-running-tools-own-plan-");
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout"],
    shouldAdvanceTime: true,
  });

  await room.agentSends({ frames: ["plan"] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  expect(room.lifecycle(agentId)).toBe("running");
  await vi.advanceTimersByTimeAsync(RUNNING_TOOLS_TURN_TIMES.quietLimitMs);
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
}, 60_000);

test("agent.backgroundHold on ACP: a permission request the agent sends of its own accord with nothing held opens a turn of its own, which waits for the answer; one finish follows its reply", async () => {
  const room = await startRoom("acp-running-tools-own-permission-");
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);

  await room.agentSends({ frames: ["perm:fix", "say:Fixed it.", "usage"] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  const pending = () => [...(room.manager.getAgent(agentId)?.pendingPermissions.keys() ?? [])];
  await expect.poll(pending, { timeout: 10_000 }).toHaveLength(1);
  await new Promise((resolve) => setTimeout(resolve, RUNNING_TOOLS_TURN_TIMES.settleDelayMs * 2));
  expect(room.lifecycle(agentId)).toBe("running");

  await room.manager.respondToPermission(agentId, pending()[0]!, { behavior: "allow" });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  expect((await hooks(room, agentId, "agent.turn.after"))[1]!.result!.finalText).toBe("Fixed it.");
}, 60_000);

test("agent.backgroundHold on ACP: a turn of the agent's own, opened with nothing held, that leaves its tool call running holds the agent; the call's end opens one more turn, and one finish follows it", async () => {
  const room = await startRoom("acp-running-tools-own-holds-");
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);

  await room.agentSends({ frames: ["tool:bg2:in_progress", "say:Started bg2.", "usage"] });
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 2);
  expect(ends[1]!.result!.items.map(({ item }) => item.type)).toContain("tool_call");
  await new Promise((resolve) => setTimeout(resolve, RUNNING_TOOLS_TURN_TIMES.settleDelayMs));
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toHaveLength(1);

  await room.agentSends({ frames: ["tool:bg2:completed", "say:bg2 done.", "usage"] });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  const later = await hooks(room, agentId, "agent.turn.after");
  expect(later).toHaveLength(3);
  expect(later[2]!.result!.finalText).toBe("bg2 done.");
}, 60_000);

test("agent.backgroundHold on ACP: a session title and a usage update the agent sends while held open no turn", async () => {
  const room = await startRoom("acp-running-tools-passive-held-");
  const agentId = await createAgent(room, BUILD);

  await room.agentSends({ frames: ["info", "usage"] });
  // The stub reads its control file every 20 ms.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await hooks(room, agentId, "agent.turn.before")).toHaveLength(1);
  expect(room.lifecycle(agentId)).toBe("running");

  await room.agentSends({ frames: BUILD_ENDS });
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(await hooks(room, agentId, "agent.turn.before")).toHaveLength(2);
}, 60_000);

test("agent.backgroundHold on ACP: a session title and a usage update the agent sends with nothing held open no turn; a reply after them opens one", async () => {
  const room = await startRoom("acp-running-tools-passive-idle-");
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);

  await room.agentSends({ frames: ["info", "usage"] });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await hooks(room, agentId, "agent.turn.before")).toHaveLength(1);
  expect(await hooks(room, agentId, "agent.finish.after")).toHaveLength(1);
  expect(room.lifecycle(agentId)).toBe("idle");

  await room.agentSends({ frames: ["say:Still here.", "usage"] });
  const finishes = await waitForHooks(room, agentId, "agent.finish.after", 2);
  expect(finishes[1]!.outcome).toEqual({ kind: "idle" });
  expect((await hooks(room, agentId, "agent.turn.after"))[1]!.result!.finalText).toBe(
    "Still here.",
  );
}, 60_000);

test("agent.backgroundHold on ACP: what the history replays when the session is loaded again is no turn of the agent's own", async () => {
  const room = await startRoom("acp-running-tools-replay-own-", {
    loadSession: true,
    replay: ["thought", "say:Done before.", "usage"],
  });
  const agentId = await createAgent(room, QUIET);
  await waitForHooks(room, agentId, "agent.finish.after", 1);
  await expect(room.client.invokePluginRpc(PLUGIN_ID, "reload", { agentId })).resolves.toEqual({
    appliedTo: "live_session",
  });
  expect(await room.methods()).toContain("session/load");

  await new Promise((resolve) => setTimeout(resolve, RUNNING_TOOLS_TURN_TIMES.settleDelayMs * 2));
  expect(await hooks(room, agentId, "agent.turn.after")).toHaveLength(1);
  expect(await hooks(room, agentId, "agent.finish.after")).toHaveLength(1);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

/** Longer than an agent's message waits to be sent, so one that could go would have gone. */
const DELIVERY_WINDOW_MS = 5_000;

/** Another agent, at rest, that sends messages or is watched. */
async function createSender(room: Room) {
  const sender = await room.client.createAgent({
    config: { provider: PROVIDER_ID, cwd: room.workspace },
  });
  return sender.id;
}

/** The agent subscribes, through its own tool, to hear when `targetId` finishes. */
async function subscribeTo(room: Room, agentId: string, targetId: string) {
  const url = new URL("/_internal/mcp/agents", `http://127.0.0.1:${room.daemon.port}`);
  url.searchParams.set("callerAgentId", agentId);
  const mcp = await experimental_createMCPClient({
    transport: new StreamableHTTPClientTransport(url, {
      requestInit: ownerRequest(room.daemon.ownerEndpoint!),
    }),
  });
  onTestFinished(() => mcp.close());
  const callTool: (input: { name: string; args: Record<string, unknown> }) => Promise<unknown> =
    Reflect.get(mcp, "callTool").bind(mcp);
  expect(await callTool({ name: "subscribe_agent", args: { agentId: targetId } })).toMatchObject({
    structuredContent: { subscription: { agentId: targetId } },
  });
}

/** An agent in a turn that started the build and runs on until `answer` lets it end. */
async function createAskingAgent(room: Room) {
  const { id: agentId } = await room.client.createAgent({
    config: { provider: PROVIDER_ID, cwd: room.workspace },
    initialPrompt: ASK,
  });
  const pending = () => [...(room.manager.getAgent(agentId)?.pendingPermissions.keys() ?? [])];
  await expect.poll(pending, { timeout: 20_000 }).toHaveLength(1);
  return {
    agentId,
    answer: () => room.manager.respondToPermission(agentId, pending()[0]!, { behavior: "allow" }),
  };
}

test("agent.backgroundHold on ACP: another agent's steer to a held agent starts its turn at once and cuts nothing; the hold goes on past it, and one finish follows the work", async () => {
  const room = await startRoom("acp-running-tools-steer-held-");
  const agentId = await createAgent(room, BUILD);
  const sender = await createSender(room);

  await expect(
    room.client.sendMessage(agentId, "Use the other API", {
      sourceAgentId: sender,
      activeTurnBehavior: "steer",
    }),
  ).resolves.toMatchObject({ activeTurnBehavior: "steer" });
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 2);
  expect(ends[1]!.result!.prompts[0]!.text).toContain("Use the other API");
  expect(await room.methods()).not.toContain("session/cancel");
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);

  await room.agentSends({ frames: BUILD_ENDS });
  const [finish] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(finish!.outcome).toEqual({ kind: "idle" });
  expect(await hooks(room, agentId, "agent.turn.after")).toHaveLength(3);
}, 60_000);

test("agent.backgroundHold on ACP: the finish notice of an agent it watches starts a held agent's turn while its work still runs", async () => {
  const room = await startRoom("acp-running-tools-notice-held-");
  const child = await createSender(room);
  const agentId = await createAgent(room, BUILD);
  await subscribeTo(room, agentId, child);

  await room.client.sendMessage(child, QUIET);
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 2);
  expect(ends[1]!.result!.prompts[0]!.text).toContain(child);
  expect(await room.methods()).not.toContain("session/cancel");
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);
}, 60_000);

test("agent.backgroundHold on ACP: a steer that comes during a prompt's turn does not cut it, and starts a turn once that one ends held", async () => {
  const room = await startRoom("acp-running-tools-steer-turn-");
  const { agentId, answer } = await createAskingAgent(room);
  const sender = await createSender(room);
  await expect(
    room.client.sendMessage(agentId, "Use the other API", {
      sourceAgentId: sender,
      activeTurnBehavior: "steer",
    }),
  ).resolves.toMatchObject({ activeTurnBehavior: "queue" });
  await new Promise((resolve) => setTimeout(resolve, DELIVERY_WINDOW_MS));
  expect(await room.prompted("Use the other API")).toBe(0);

  await answer();
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 2);
  expect(ends[0]!.result!.finalText).toBe("Going on.");
  expect(ends[1]!.result!.prompts[0]!.text).toContain("Use the other API");
  expect(await room.methods()).not.toContain("session/cancel");
  expect(room.lifecycle(agentId)).toBe("running");
  expect(await hooks(room, agentId, "agent.finish.after")).toEqual([]);
}, 60_000);

test("agent.backgroundHold on ACP: a steer that comes during the agent's own turn waits for that turn's end, and starts one while the agent is still held", async () => {
  const room = await startRoom("acp-running-tools-steer-own-");
  const agentId = await createAgent(room, BUILD);
  const sender = await createSender(room);
  await room.agentSends({ frames: ["say:Still building."] });
  await waitForHooks(room, agentId, "agent.turn.before", 2);
  await room.client.sendMessage(agentId, "Use the other API", {
    sourceAgentId: sender,
    activeTurnBehavior: "steer",
  });
  await new Promise((resolve) => setTimeout(resolve, DELIVERY_WINDOW_MS));
  expect(await room.prompted("Use the other API")).toBe(0);

  await room.agentSends({ frames: ["usage"] });
  const ends = await waitForHooks(room, agentId, "agent.turn.after", 3);
  expect(ends[1]!.result!.finalText).toBe("Still building.");
  expect(ends[2]!.result!.prompts[0]!.text).toContain("Use the other API");
  expect(room.lifecycle(agentId)).toBe("running");
}, 60_000);

test("agent.backgroundHold on ACP: a person's Stop holds the steer that waited for the turn it stops, though the turn's work still runs", async () => {
  const room = await startRoom("acp-running-tools-steer-stop-");
  const { agentId } = await createAskingAgent(room);
  const sender = await createSender(room);
  await room.client.sendMessage(agentId, "Use the other API", {
    sourceAgentId: sender,
    activeTurnBehavior: "steer",
  });

  await room.client.cancelAgent(agentId);
  const [stopped] = await waitForHooks(room, agentId, "agent.finish.after", 1);
  expect(stopped!.outcome).toEqual({ kind: "stopped" });
  await new Promise((resolve) => setTimeout(resolve, DELIVERY_WINDOW_MS));
  expect(await room.prompted("Use the other API")).toBe(0);
  expect(room.lifecycle(agentId)).toBe("idle");
}, 60_000);

test("agent.backgroundHold on ACP: a person's queued prompt and a plugin's idle delivery wait for the whole hold, past the turn a steer starts", async () => {
  const room = await startRoom("acp-running-tools-queue-held-");
  const agentId = await createAgent(room, BUILD);
  const sender = await createSender(room);
  await room.client.sendMessage(agentId, "When you are done", { activeTurnBehavior: "queue" });
  await room.client.invokePluginRpc(PLUGIN_ID, "deliver", { agentId, text: "Room mail" });
  await room.client.sendMessage(agentId, "Use the other API", {
    sourceAgentId: sender,
    activeTurnBehavior: "steer",
  });
  await waitForHooks(room, agentId, "agent.turn.after", 2);
  await new Promise((resolve) => setTimeout(resolve, DELIVERY_WINDOW_MS));
  expect(await room.prompted("Use the other API")).toBe(1);
  expect(await room.prompted("When you are done")).toBe(0);
  expect(await room.prompted("Room mail")).toBe(0);
  expect(room.lifecycle(agentId)).toBe("running");

  await room.agentSends({ frames: BUILD_ENDS });
  await expect.poll(() => room.prompted("When you are done"), { timeout: 20_000 }).toBe(1);
  await expect.poll(() => room.prompted("Room mail"), { timeout: 20_000 }).toBe(1);
}, 60_000);
