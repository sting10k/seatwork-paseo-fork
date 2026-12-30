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

interface FakeAgent {
  loadSession?: boolean;
  /** What session/load answers. */
  loaded?: Record<string, unknown>;
  /** Text the agent streams before and right after its session/load response. */
  replayed?: string;
  afterLoad?: string;
}

/**
 * Connects a provider to an ACP agent that sets its model and mode back at every session/load, as
 * agents that rebuild a loaded session do.
 */
async function connectAgent(agent: FakeAgent, acpOptions: AcpOptions) {
  const requests: Array<{ method: string; meta: unknown }> = [];
  const selected = { model: "small", mode: "ask" };
  let notify: (text: string) => void = () => undefined;
  const connector = () => {
    let output!: ReadableStreamDefaultController<AcpStreamMessage>;
    const readable = new ReadableStream<AcpStreamMessage>({
      start(controller) {
        output = controller;
      },
    });
    const update = (text: string) =>
      output.enqueue({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: SESSION_ID, update: reply(text) },
      });
    const writable = new WritableStream<AcpStreamMessage>({
      write(message) {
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
        if (method === "session/new") {
          notify = update;
          respond({
            sessionId: SESSION_ID,
            modes: MODES,
            configOptions: modelOptions(["small", "large"]),
          });
        } else if (method === "session/load") {
          notify = update;
          Object.assign(selected, { model: "small", mode: "ask" });
          if (agent.replayed) update(agent.replayed);
          respond(agent.loaded ?? {});
          if (agent.afterLoad) update(agent.afterLoad);
        } else if (method === "session/set_config_option") {
          selected.model = params.value as string;
          respond({ configOptions: modelOptions(["small", "large"], selected.model) });
        } else if (method === "session/set_mode") {
          selected.mode = params.modeId as string;
          respond({});
        } else if (method === "session/prompt") {
          update("Answer");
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
    notify: (text: string) => notify(text),
    replies: () =>
      events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "assistant_message"
          ? [event.item.text]
          : [],
      ),
    config: () => events.findLast((event) => event.type === "session.config")?.config,
    /** Opens a session and answers how the open ended. */
    async open(
      input: Partial<OpenInput> & { systemPrompt?: string; model?: string; mode?: string },
    ) {
      const { systemPrompt, model, mode, ...rest } = input;
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "session",
        history: "skip",
        config: {
          cwd: process.cwd(),
          env: {},
          mcpServers: {},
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
  const agent = await connectAgent({ replayed: "Earlier" }, { systemPromptOnLoadOnly: true });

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
      { replayed: "Earlier" },
      { ...acpOptions, systemPromptOnLoadOnly: true },
    );

    expect(await agent.open({ systemPrompt: "Role", history: "replay" })).toBe("session.ready");
    agent.notify("Live");
    await expect.poll(agent.replies).toEqual(["Live"]);
  },
);

it("shows what the agent sends right behind its load response, after the session opened", async () => {
  const agent = await connectAgent(
    { afterLoad: "Live" },
    { systemPromptOnLoadOnly: true, loadReplayEndsAtResponse: () => true },
  );

  expect(await agent.open({ systemPrompt: "Role", model: "large" })).toBe("session.ready");
  await expect.poll(agent.replies).toEqual(["Live"]);
  const types = agent.events.map((event) => event.type);
  expect(types.indexOf("session.opened")).toBeLessThan(types.indexOf("timeline.item"));
});

it("runs a turn on a new session whose load may replay late", async () => {
  const agent = await connectAgent(
    { afterLoad: "Late replay" },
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
