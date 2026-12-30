import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { buildProviderRegistry } from "../provider-registry.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";

const STUB = fileURLToPath(new URL("./test-utils/fake-acp-session-agent.mjs", import.meta.url));
const OPTIONS = { systemPromptMeta: "stub.role" };

let dir: string;
let log: string;

beforeEach(async () => {
  dir = await createTempDir("acp-session-options-", { cleanup: "manual" });
  log = path.join(dir, "requests.jsonl");
});

afterEach(async () => {
  await removeTempDir(dir);
});

function stubCommand(scenario: Record<string, unknown> = {}): [string, ...string[]] {
  return [process.execPath, STUB, JSON.stringify({ log, loadSession: true, ...scenario })];
}

function configuredClient(scenario: Record<string, unknown> = {}) {
  const logger = createTestLogger();
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      stub: { extends: "acp", label: "Stub", command: stubCommand(scenario), options: OPTIONS },
    },
  });
  return registry.stub.createClient(logger);
}

async function openings(): Promise<Array<{ method: string; params: { _meta?: unknown } }>> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
    .filter((request) => request.method !== "session/prompt");
}

test("acp.systemPromptMeta: the daemon's appended prompt follows the agent's own at the named path, a blank line between", async () => {
  const session = await configuredClient().createSession({
    provider: "stub",
    cwd: dir,
    systemPrompt: "the role",
    daemonAppendSystemPrompt: "the daemon's addition",
  });
  await session.close();

  expect(await openings()).toEqual([
    {
      method: "session/new",
      params: expect.objectContaining({
        _meta: { stub: { role: "the role\n\nthe daemon's addition" } },
      }),
      sessionId: expect.any(String),
    },
  ]);
});

test("acp.systemPromptMeta: the daemon's appended prompt follows the agent's own on session/load and session/resume too", async () => {
  const prompts = {
    systemPrompt: "the role",
    daemonAppendSystemPrompt: "the daemon's addition",
  };
  const created = await configuredClient().createSession({
    provider: "stub",
    cwd: dir,
    ...prompts,
  });
  const handle = created.describePersistence()!;
  await created.close();
  for (const loadSession of [true, false]) {
    const resumed = await configuredClient({ loadSession }).resumeSession(handle, {
      provider: "stub",
      cwd: dir,
      ...prompts,
    });
    await resumed.close();
  }

  const reopened = (await openings()).filter((request) => request.method !== "session/new");
  expect(reopened).toEqual([
    expect.objectContaining({ method: "session/load" }),
    expect.objectContaining({ method: "session/resume" }),
  ]);
  for (const request of reopened) {
    expect(request.params._meta).toEqual({
      stub: { role: "the role\n\nthe daemon's addition" },
    });
  }
});

/** Opens an agent's session on a provider whose options are `options`. */
function createOn(options: Record<string, unknown>) {
  const logger = createTestLogger();
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      stub: { extends: "acp", label: "Stub", command: stubCommand(), options },
    },
  });
  return registry.stub.createClient(logger).createSession({ provider: "stub", cwd: dir });
}

test("acp.systemPromptMeta: a provider whose systemPromptMeta is not a dotted path of keys opens no session", async () => {
  await expect(createOn({ systemPromptMeta: "stub..role" })).rejects.toThrow();
  expect(await openings()).toEqual([]);
});

const ON_LOAD = { ...OPTIONS, systemPromptMetaOnLoadOnly: true };
const ROLE_META = { stub: { role: "the role" } };

const MODES = {
  currentModeId: "ask",
  availableModes: [
    { id: "ask", name: "Ask" },
    { id: "auto", name: "Auto" },
  ],
};
const MODELS = {
  currentModelId: "small",
  availableModels: [
    { modelId: "small", name: "Small" },
    { modelId: "large", name: "Large" },
  ],
};
const CONFIG_OPTIONS = [
  {
    id: "effort",
    name: "Effort",
    category: "thought_level",
    type: "select",
    currentValue: "low",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];
/** The stub's state on a session just opened or loaded: its own defaults. */
const DEFAULTS = { modes: MODES, models: MODELS, configOptions: CONFIG_OPTIONS };
/** What the agent under test asks for, none of it the stub's default. */
const CONFIGURED = { modeId: "auto", model: "large", thinkingOptionId: "high" };

function clientOn(options: Record<string, unknown>, scenario: Record<string, unknown> = {}) {
  const logger = createTestLogger();
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      stub: { extends: "acp", label: "Stub", command: stubCommand(scenario), options },
    },
  });
  return registry.stub.createClient(logger);
}

/** What each request the stub got says, in order. */
async function sent() {
  const requests = (await openings()) as Array<{
    method: string;
    params: { _meta?: unknown; modeId?: string; modelId?: string; value?: string };
  }>;
  return requests.map(({ method, params }) => {
    const said = params._meta ?? params.modeId ?? params.modelId ?? params.value;
    return said === undefined ? [method] : [method, said];
  });
}

const APPLIED = [
  ["session/set_mode", "auto"],
  ["session/set_model", "large"],
  ["session/set_config_option", "high"],
];

test.each([
  ["absent", OPTIONS],
  ["false", { ...OPTIONS, systemPromptMetaOnLoadOnly: false }],
])(
  "acp.systemPromptOnLoad %s: a new session gets its system prompt in session/new and is not loaded",
  async (_, options) => {
    const session = await clientOn(options, { opened: DEFAULTS }).createSession({
      provider: "stub",
      cwd: dir,
      systemPrompt: "the role",
      ...CONFIGURED,
    });
    await session.close();
    expect(await sent()).toEqual([["session/new", ROLE_META], ...APPLIED]);
  },
);

test.each([
  ["reports its state again", DEFAULTS],
  ["leaves its state out", {}],
  ["gives null for its state", { modes: null, models: null, configOptions: null }],
])(
  "acp.systemPromptOnLoad: a new session gets its system prompt from a session/load alone, then the configured mode, model and effort, when the load's answer %s",
  async (_, loaded) => {
    const session = await clientOn(ON_LOAD, { opened: DEFAULTS, loaded }).createSession({
      provider: "stub",
      cwd: dir,
      systemPrompt: "the role",
      ...CONFIGURED,
    });
    const opened = await openings();
    expect(await sent()).toEqual([["session/new"], ["session/load", ROLE_META], ...APPLIED]);
    expect(opened[1]!.params).toMatchObject({
      sessionId: (opened[0] as { sessionId?: string }).sessionId,
      cwd: dir,
      mcpServers: [],
    });
    expect(await session.getRuntimeInfo()).toMatchObject({ model: "large", modeId: "auto" });
    await session.close();
  },
);

test("acp.systemPromptOnLoad: a reopened session is loaded once with its system prompt, and gets the configured model again", async () => {
  const scenario = { opened: DEFAULTS, loaded: DEFAULTS };
  const config = { provider: "stub", cwd: dir, systemPrompt: "the role", ...CONFIGURED };
  const created = await clientOn(ON_LOAD, scenario).createSession(config);
  const handle = created.describePersistence()!;
  await created.close();
  const before = (await openings()).length;

  const resumed = await clientOn(ON_LOAD, scenario).resumeSession(handle, {
    ...config,
    systemPrompt: "the next role",
  });
  await resumed.close();
  expect((await sent()).slice(before)).toEqual([
    ["session/load", { stub: { role: "the next role" } }],
    ...APPLIED,
  ]);
});

test("acp.systemPromptOnLoad: what the load of a new session replays is no message of the agent's, and leaves the session free to stop", async () => {
  const session = await clientOn(ON_LOAD, {
    replay: ["say:An old reply.", "user:An old prompt."],
  }).createSession({ provider: "stub", cwd: dir, systemPrompt: "the role" });
  expect(await session.canStopRuntime!()).toBe(true);

  const texts: string[] = [];
  const ended = new Promise<void>((resolve) => {
    session.subscribe((event) => {
      if (event.type === "timeline" && "text" in event.item) texts.push(event.item.text);
      if (event.type === "turn_completed") resolve();
    });
  });
  await session.startTurn("hello");
  await ended;
  await session.close();
  expect(texts).toEqual(["hello", "Done."]);
});

test("acp.systemPromptOnLoad: the load's answer stands over what the agent said before session/new answered", async () => {
  const session = await clientOn(ON_LOAD, {
    early: ["mode:auto"],
    opened: DEFAULTS,
    loaded: DEFAULTS,
  }).createSession({ provider: "stub", cwd: dir, systemPrompt: "the role", modeId: "auto" });
  await session.close();
  expect(await sent()).toEqual([
    ["session/new"],
    ["session/load", ROLE_META],
    ["session/set_mode", "auto"],
  ]);
});

test("acp.systemPromptOnLoad: an agent that cannot load sessions is refused before a session opens, and its process ends", async () => {
  const pidFile = path.join(dir, "pid");
  await expect(
    clientOn(ON_LOAD, { loadSession: false, pidFile }).createSession({
      provider: "stub",
      cwd: dir,
      systemPrompt: "the role",
    }),
  ).rejects.toThrow("loadSession");
  expect(await openings()).toEqual([]);
  const pid = Number(await readFile(pidFile, "utf8"));
  expect(pid).toBeGreaterThan(0);
  await expect.poll(() => isRunning(pid), { timeout: 5_000 }).toBe(false);
});

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.each([
  ["no system prompt", ON_LOAD, undefined],
  ["no systemPromptMeta", { systemPromptMetaOnLoadOnly: true }, "the role"],
])(
  "acp.systemPromptOnLoad: a new session with %s is not loaded, on an agent that cannot load too",
  async (_, options, systemPrompt) => {
    const session = await clientOn(options, { loadSession: false }).createSession({
      provider: "stub",
      cwd: dir,
      systemPrompt,
    });
    await session.close();
    expect(await sent()).toEqual([["session/new"]]);
  },
);

test("acp.systemPromptOnLoad: a provider whose systemPromptMetaOnLoadOnly is not a boolean opens no session, and the error names both", async () => {
  await expect(createOn({ ...OPTIONS, systemPromptMetaOnLoadOnly: "yes" })).rejects.toThrow(
    'ACP provider "stub": option "systemPromptMetaOnLoadOnly" is not valid: ',
  );
  expect(await openings()).toEqual([]);
});
