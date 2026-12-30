import { expect, it, onTestFinished } from "vitest";
import { runAcpProvider, type AcpOptions, type AcpStreamMessage } from "./acp.js";
import type { ProviderEvent, ProviderInput } from "./provider.js";

type OpenInput = Extract<ProviderInput, { type: "session.open" }>;

const SESSION_ID = "native-session";
const MODES = {
  currentModeId: "ask",
  availableModes: [
    { id: "ask", name: "Ask" },
    { id: "edit", name: "Edit" },
  ],
};

function modelOptions(models: readonly string[], currentValue = models[0]) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: models.map((value) => ({ value, name: value })),
    },
  ];
}

function reply(text: string) {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

function modeUpdate(currentModeId: string) {
  return { sessionUpdate: "current_mode_update", currentModeId };
}

function optionUpdate(models: readonly string[]) {
  return { sessionUpdate: "config_option_update", configOptions: modelOptions(models) };
}

interface FakeAgent {
  loadSession?: boolean;
  /** What session/load answers. */
  loaded?: Record<string, unknown>;
  /** The mode a session/load leaves the session in. */
  loadedMode?: string;
  /** Updates the agent sends before its session/load answer, and right behind it. */
  duringLoad?: readonly unknown[];
  afterLoad?: readonly unknown[];
}

/**
 * Connects a provider to an ACP agent that sets its model and mode back at every session/load, as
 * agents that rebuild a loaded session do.
 */
async function connectAgent(agent: FakeAgent, acpOptions: AcpOptions) {
  const requests: Array<{ method: string; meta: unknown }> = [];
  const servers: Array<{ method: string; names: string[] }> = [];
  const permissionAnswers: unknown[] = [];
  const selected = { model: "small", mode: "ask" };
  let notify: (update: unknown) => void = () => undefined;
  let askPermission: () => void = () => undefined;
  const connector = () => {
    let output!: ReadableStreamDefaultController<AcpStreamMessage>;
    const readable = new ReadableStream<AcpStreamMessage>({
      start(controller) {
        output = controller;
      },
    });
    const update = (body: unknown) =>
      output.enqueue({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: SESSION_ID, update: body },
      });
    const permission = () =>
      output.enqueue({
        jsonrpc: "2.0",
        id: "permission",
        method: "session/request_permission",
        params: {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "tool", title: "Run a command", kind: "execute" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
    const writable = new WritableStream<AcpStreamMessage>({
      write(message) {
        if ("result" in message) permissionAnswers.push(message.result);
        if (!("method" in message) || !("id" in message)) return;
        const { id, method } = message;
        const params = message.params as Record<string, unknown>;
        const respond = (result: unknown) => output.enqueue({ jsonrpc: "2.0", id, result });
        if (method === "initialize") {
          respond({
            protocolVersion: params.protocolVersion,
            agentCapabilities: { loadSession: agent.loadSession ?? true },
          });
          return;
        }
        requests.push({ method, meta: params._meta });
        if (Array.isArray(params.mcpServers)) {
          servers.push({ method, names: params.mcpServers.map(({ name }) => name) });
        }
        if (method === "session/new") {
          notify = update;
          askPermission = permission;
          respond({
            sessionId: SESSION_ID,
            modes: MODES,
            configOptions: modelOptions(["small", "large"]),
          });
        } else if (method === "session/load") {
          notify = update;
          askPermission = permission;
          Object.assign(selected, { model: "small", mode: agent.loadedMode ?? "ask" });
          agent.duringLoad?.forEach(update);
          respond(agent.loaded ?? {});
          agent.afterLoad?.forEach(update);
        } else if (method === "session/set_config_option") {
          selected.model = params.value as string;
          respond({ configOptions: modelOptions(["small", "large"], selected.model) });
        } else if (method === "session/set_mode") {
          selected.mode = params.modeId as string;
          respond({});
        } else if (method === "session/prompt") {
          update(reply("Answer"));
          respond({ stopReason: "end_turn" });
        } else respond({});
      },
    });
    return { readable, writable };
  };
  const connection = await runAcpProvider({
    id: "load-only",
    label: "Load only",
    connector,
    acpOptions,
    transformers: [
      {
        sessionOpen: ({ systemPrompt }) => ({
          metadata: systemPrompt ? { vendor: { prompt: systemPrompt } } : undefined,
        }),
      },
    ],
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.configure", "session.persistence"],
  });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  onTestFinished(() => connection.close());

  return {
    connection,
    events,
    requests,
    selected,
    servers,
    permissionAnswers,
    notify: (update: unknown) => notify(update),
    askPermission: () => askPermission(),
    replies: () =>
      events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "assistant_message"
          ? [event.item.text]
          : [],
      ),
    config: () => events.findLast((event) => event.type === "session.config")?.config,
    /** Opens a session and answers how the open ended. */
    async open(
      input: Partial<OpenInput> & {
        systemPrompt?: string;
        model?: string;
        mode?: string;
        mcpServers?: OpenInput["config"]["mcpServers"];
      },
    ) {
      const { systemPrompt, model, mode, mcpServers = {}, ...rest } = input;
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "session",
        history: "skip",
        config: {
          cwd: process.cwd(),
          env: {},
          mcpServers,
          settings: {},
          persist: true,
          systemPrompt,
          model,
          mode,
        },
        ...rest,
      });
      const ended = () =>
        events.find((event) => event.type === "session.ready" || event.type === "request.failed");
      await expect.poll(ended, { timeout: 5_000 }).toBeDefined();
      return ended()!.type;
    },
  };
}

it.each([
  { answer: "nothing", loaded: {}, models: ["small", "large"] },
  {
    answer: "an empty state",
    loaded: { modes: null, configOptions: [] },
    models: ["small", "large"],
  },
  {
    answer: "a state of its own",
    loaded: { modes: MODES, configOptions: modelOptions(["small", "large", "loaded"]) },
    models: ["small", "large", "loaded"],
  },
])(
  "gives a new session its metadata by session/load alone and its configuration after it, when the load answers $answer",
  async ({ loaded, models }) => {
    const agent = await connectAgent({ loaded }, { systemPromptOnLoadOnly: true });

    // No model is configured: setting one would answer with options and hide those of the open.
    expect(await agent.open({ systemPrompt: "Role", mode: "edit" })).toBe("session.ready");
    expect(agent.requests.slice(0, 2)).toEqual([
      { method: "session/new", meta: undefined },
      { method: "session/load", meta: { vendor: { prompt: "Role" } } },
    ]);
    expect(agent.selected.mode).toBe("edit");
    expect(agent.config()).toMatchObject({
      mode: "edit",
      modes: [{ id: "ask" }, { id: "edit" }],
      models: models.map((id) => ({ id })),
    });
  },
);

it("sets the configured model on the session the load left", async () => {
  const agent = await connectAgent({}, { systemPromptOnLoadOnly: true });

  expect(await agent.open({ systemPrompt: "Role", model: "large" })).toBe("session.ready");
  expect(agent.selected.model).toBe("large");
  expect(agent.config()).toMatchObject({ model: "large" });
});

it("names the session's MCP servers in both requests that open a new session", async () => {
  const agent = await connectAgent({}, { systemPromptOnLoadOnly: true });

  const mcpServers = { tools: { type: "stdio" as const, command: "tools" } };
  expect(await agent.open({ systemPrompt: "Role", mcpServers })).toBe("session.ready");
  expect(agent.servers).toEqual([
    { method: "session/new", names: ["tools"] },
    { method: "session/load", names: ["tools"] },
  ]);
});

it("refuses an agent that cannot load sessions before it creates one", async () => {
  const agent = await connectAgent({ loadSession: false }, { systemPromptOnLoadOnly: true });

  expect(await agent.open({ systemPrompt: "Role" })).toBe("request.failed");
  expect(agent.requests.filter(({ method }) => method === "session/new")).toEqual([]);
});

it.each([
  {
    name: "without metadata",
    loadSession: true,
    acpOptions: { systemPromptOnLoadOnly: true },
    systemPrompt: undefined,
    meta: undefined,
  },
  {
    name: "without metadata, on an agent that cannot load",
    loadSession: false,
    acpOptions: { systemPromptOnLoadOnly: true },
    systemPrompt: undefined,
    meta: undefined,
  },
  {
    name: "with metadata, the option off",
    loadSession: true,
    acpOptions: {},
    systemPrompt: "Role",
    meta: { vendor: { prompt: "Role" } },
  },
])(
  "opens a new session by session/new alone $name",
  async ({ loadSession, acpOptions, systemPrompt, meta }) => {
    const agent = await connectAgent({ loadSession }, acpOptions);

    expect(await agent.open({ systemPrompt })).toBe("session.ready");
    expect(agent.requests).toEqual([{ method: "session/new", meta }]);
  },
);

it("reopens a session by one session/load with the new metadata, its history replayed", async () => {
  const agent = await connectAgent(
    { duringLoad: [reply("Earlier")] },
    { systemPromptOnLoadOnly: true },
  );

  const persistence = { version: 1, data: { sessionId: SESSION_ID } };
  expect(await agent.open({ systemPrompt: "New role", persistence, history: "replay" })).toBe(
    "session.ready",
  );
  expect(agent.requests).toEqual([
    { method: "session/load", meta: { vendor: { prompt: "New role" } } },
  ]);
  expect(agent.replies()).toEqual(["Earlier"]);
});

it.each([
  { name: "no replay options", acpOptions: {} },
  {
    name: "an agent whose replay ends at its response",
    acpOptions: { loadReplayQuietPeriodMs: 50, loadReplayEndsAtResponse: () => true },
  },
])(
  "drops what the load of a new session replays and shows what the agent sends once open, with $name",
  async ({ acpOptions }) => {
    const agent = await connectAgent(
      { duringLoad: [reply("Earlier")] },
      { ...acpOptions, systemPromptOnLoadOnly: true },
    );

    expect(await agent.open({ systemPrompt: "Role", history: "replay" })).toBe("session.ready");
    agent.notify(reply("Live"));
    await expect.poll(agent.replies).toEqual(["Live"]);
  },
);

it("shows what the agent sends right behind its load response, after the session opened", async () => {
  const agent = await connectAgent(
    { afterLoad: [reply("Live")] },
    { systemPromptOnLoadOnly: true, loadReplayEndsAtResponse: () => true },
  );

  expect(await agent.open({ systemPrompt: "Role", model: "large" })).toBe("session.ready");
  await expect.poll(agent.replies).toEqual(["Live"]);
  const types = agent.events.map((event) => event.type);
  expect(types.indexOf("session.opened")).toBeLessThan(types.indexOf("timeline.item"));
});

it("runs a turn on a new session whose load may replay late", async () => {
  const agent = await connectAgent(
    { afterLoad: [reply("Late replay")] },
    { systemPromptOnLoadOnly: true, loadReplayQuietPeriodMs: 50 },
  );

  expect(await agent.open({ systemPrompt: "Role" })).toBe("session.ready");
  await agent.connection.send({
    type: "session.prompt",
    sessionId: "session",
    prompt: {
      clientMessageId: "message",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "Hello" }] },
    },
  });
  await expect
    .poll(() => agent.events.findLast((event) => event.type === "session.turn"))
    .toMatchObject({ state: "completed" });
  expect(agent.replies()).toEqual(["Answer"]);
});

const FULL_ACCESS: AcpOptions = {
  systemPromptOnLoadOnly: true,
  autoAcceptMode: { mode: { id: "full-access", label: "Full access" }, nativeMode: "ask" },
};
const ORDERED = { loadReplayEndsAtResponse: () => true };
const OWN_STATE = { modes: MODES, configOptions: modelOptions(["small", "large"]) };
const PERSISTENCE = { version: 1, data: { sessionId: SESSION_ID } };

it.each([
  { behind: "its options", model: "large", afterLoad: [optionUpdate(["small", "large"])] },
  { behind: "its mode", model: "large", loadedMode: "edit", afterLoad: [modeUpdate("edit")] },
  // With no model to set first, full access is decided at once on the mode known by then.
  {
    behind: "its mode, and no model is configured,",
    model: undefined,
    loadedMode: "edit",
    afterLoad: [modeUpdate("edit")],
  },
  {
    behind: "a reply, its options and its mode",
    model: "large",
    loadedMode: "edit",
    afterLoad: [reply("Live"), optionUpdate(["small", "large"]), modeUpdate("edit")],
  },
])(
  "keeps the configuration and full access when the agent sends $behind right behind its load answer",
  async ({ model, loadedMode, afterLoad }) => {
    for (const opened of [
      { session: "new", loaded: {}, persistence: undefined },
      { session: "new, the answer older", loaded: OWN_STATE, persistence: undefined },
      { session: "reopened", loaded: OWN_STATE, persistence: PERSISTENCE },
    ]) {
      const { session, loaded, persistence } = opened;
      const agent = await connectAgent(
        { loaded, loadedMode, afterLoad },
        { ...FULL_ACCESS, ...ORDERED },
      );

      expect(
        await agent.open({
          systemPrompt: "Role",
          model,
          mode: "full-access",
          persistence,
        }),
        session,
      ).toBe("session.ready");
      agent.askPermission();
      await expect.poll(() => agent.permissionAnswers.length, { message: session }).toBe(1);
      expect(agent.permissionAnswers, session).toEqual([
        { outcome: { outcome: "selected", optionId: "allow" } },
      ]);
      const expected = { model: model ?? "small" };
      expect(agent.config(), session).toMatchObject({ ...expected, mode: "full-access" });
      expect(agent.selected, session).toEqual({ ...expected, mode: "ask" });
    }
  },
);

it.each([
  { name: "no replay options", acpOptions: {} },
  { name: "an agent whose replay ends at its response", acpOptions: ORDERED },
])(
  "keeps the state sent during the load of a new session when the answer leaves it out, with $name",
  async ({ acpOptions }) => {
    const agent = await connectAgent(
      { duringLoad: [modeUpdate("edit"), optionUpdate(["small", "large", "pushed"])] },
      { ...acpOptions, systemPromptOnLoadOnly: true },
    );

    expect(await agent.open({ systemPrompt: "Role" })).toBe("session.ready");
    expect(agent.config()).toMatchObject({
      mode: "edit",
      models: [{ id: "small" }, { id: "large" }, { id: "pushed" }],
    });
  },
);
