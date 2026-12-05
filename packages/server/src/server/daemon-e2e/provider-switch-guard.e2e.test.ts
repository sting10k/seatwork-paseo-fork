import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { resolveDaemonVersion } from "../daemon-version.js";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonClient, type WebSocketLike } from "@getpaseo/client/internal/daemon-client";
import { WebSocket } from "ws";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { loadConfig } from "../config.js";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentProvider,
  AgentRunOptions,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent/agent-sdk-types.js";
import { renderProviderPromptText } from "../agent/provider-switch/index.js";

const CAPS = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: true,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
} as const;

class GuardTestSession implements AgentSession {
  readonly capabilities = CAPS;
  readonly receivedPrompts: string[] = [];
  readonly setModelCalls: Array<string | null> = [];
  interruptCalls = 0;
  closed = false;
  private listeners = new Set<(event: AgentStreamEvent) => void>();
  private turnCount = 0;
  private activeTurnId: string | null = null;
  private canceledTurns = new Set<string>();

  constructor(
    readonly id: string,
    readonly provider: AgentProvider,
    private readonly persistence: AgentPersistenceHandle,
    private readonly getTurnGate: () => Promise<void> | null,
    private readonly onTurnStarted?: () => void,
  ) {}

  subscribe(listener: (event: AgentStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    const rendered = renderProviderPromptText(prompt);
    this.receivedPrompts.push(rendered);
    this.turnCount += 1;
    const turnId = `${this.provider}-t${this.turnCount}`;
    const msgId = `${this.provider}-m${this.turnCount}`;
    this.activeTurnId = turnId;
    this.onTurnStarted?.();
    const replyNumber = this.turnCount;
    const gate = this.getTurnGate();
    const finish = () => {
      if (this.closed || this.canceledTurns.has(turnId)) return;
      this.activeTurnId = null;
      for (const listener of this.listeners) {
        if (options?.clientMessageId) {
          listener({
            type: "timeline",
            provider: this.provider,
            turnId,
            item: {
              type: "user_message",
              text: rendered,
              messageId: msgId,
              clientMessageId: options.clientMessageId,
            },
          });
        }
        listener({
          type: "timeline",
          provider: this.provider,
          turnId,
          item: {
            type: "assistant_message",
            text: `${this.provider} reply ${replyNumber}`,
          },
        });
        listener({ type: "turn_completed", provider: this.provider, turnId });
      }
    };
    if (gate) {
      void gate.then(finish);
    } else {
      queueMicrotask(finish);
    }
    return { turnId };
  }

  async run(prompt: AgentPromptInput, options?: AgentRunOptions): Promise<AgentRunResult> {
    await this.startTurn(prompt, options);
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async *stream(): AsyncGenerator<AgentStreamEvent> {}
  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async interrupt(): Promise<void> {
    this.interruptCalls += 1;
    const turnId = this.activeTurnId;
    if (!turnId || this.closed) return;
    this.canceledTurns.add(turnId);
    this.activeTurnId = null;
    for (const listener of this.listeners) {
      listener({ type: "turn_canceled", provider: this.provider, turnId, reason: "interrupted" });
    }
  }

  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode() {}
  async setModel(modelId: string | null) {
    this.setModelCalls.push(modelId);
    return modelId ? { model: modelId } : undefined;
  }
  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.persistence.sessionId };
  }
  describePersistence(): AgentPersistenceHandle {
    return this.persistence;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

class GuardTestClient implements AgentClient {
  readonly capabilities = CAPS;
  readonly sessions: GuardTestSession[] = [];
  turnGate: Promise<void> | null = null;
  onTurnStarted: (() => void) | null = null;

  constructor(readonly provider: AgentProvider) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }
  async fetchCatalog() {
    return { models: [], modes: [] };
  }
  async createSession(_config: AgentSessionConfig): Promise<AgentSession> {
    const id = `${this.provider}-s${this.sessions.length + 1}`;
    const session = new GuardTestSession(
      id,
      this.provider,
      { provider: this.provider, sessionId: id },
      () => this.turnGate,
      () => this.onTurnStarted?.(),
    );
    this.sessions.push(session);
    return session;
  }
  async resumeSession(handle: AgentPersistenceHandle): Promise<AgentSession> {
    const session = new GuardTestSession(
      handle.sessionId,
      this.provider,
      handle,
      () => this.turnGate,
      () => this.onTurnStarted?.(),
    );
    this.sessions.push(session);
    return session;
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function connectClient(port: number): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${port}/ws`,
    clientId: randomUUID(),
    webSocketFactory: (wsUrl) => new WebSocket(wsUrl) as unknown as WebSocketLike,
    reconnect: { enabled: false },
    capabilities: { [CLIENT_CAPS.timelineProviderSwitches]: true },
  });
  await client.connect();
  onTestFinished(async () => {
    await client.close().catch(() => undefined);
  });
  return client;
}

async function waitForIdle(
  daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>>["daemon"],
  agentId: string,
): Promise<void> {
  await expect
    .poll(() => {
      const live = daemon.agentManager.getAgent(agentId);
      return Boolean(
        live && live.lifecycle === "idle" && !daemon.agentManager.hasInFlightRun(agentId),
      );
    })
    .toBe(true);
}

async function waitForTimelineText(
  client: DaemonClient,
  agentId: string,
  expected: string,
): Promise<void> {
  await expect
    .poll(async () => {
      const tl = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 40 });
      return tl.entries
        .map((entry) =>
          "text" in entry.item && typeof entry.item.text === "string" ? entry.item.text : "",
        )
        .join("\n");
    })
    .toContain(expected);
}

describe("S12: provider allowProviderSwitch guard", () => {
  it("refuses switches out of or into a protected provider, preserves the live session and same-provider model control, and still allows ordinary-to-ordinary switching", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-guard-basic-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));

    const claude = new GuardTestClient("claude");
    const codex = new GuardTestClient("codex");
    const opencode = new GuardTestClient("opencode");
    const testDaemon = await createTestPaseoDaemon({
      agentClients: { claude, codex, opencode },
      providerOverrides: {
        claude: { allowProviderSwitch: false },
      },
    });
    onTestFinished(async () => {
      await testDaemon.close();
    });
    const client = await connectClient(testDaemon.port);

    // 1. Switch OUT of protected provider ("claude" -> "codex") is refused cleanly.
    const protectedAgent = await client.createAgent({
      provider: "claude",
      cwd,
      initialPrompt: "Turn 1 on protected provider",
    });
    await waitForIdle(testDaemon.daemon, protectedAgent.id);
    expect(claude.sessions).toHaveLength(1);
    const liveSession = claude.sessions[0]!;

    await expect(
      client.switchAgentProvider(protectedAgent.id, {
        provider: "codex",
        text: "Try switching out",
        messageId: "sw-out-1",
      }),
    ).rejects.toThrow(/provider/i);

    expect(codex.sessions).toHaveLength(0);
    expect(liveSession.closed).toBe(false);
    expect(testDaemon.daemon.agentManager.getAgent(protectedAgent.id)?.provider).toBe("claude");
    const queueAfterOut = await client.listAgentQueue(protectedAgent.id);
    expect(queueAfterOut.items).toHaveLength(0);

    // Same-provider model change and follow-up turn stay on the exact same live session.
    await client.setAgentModel(protectedAgent.id, "claude-alt-model");
    expect(liveSession.setModelCalls).toContain("claude-alt-model");
    await client.sendMessage(protectedAgent.id, "Follow-up after refusal");
    await waitForTimelineText(client, protectedAgent.id, "claude reply 2");
    expect(claude.sessions).toHaveLength(1);
    expect(liveSession.receivedPrompts).toContain("Follow-up after refusal");

    // 2. Switch INTO protected provider ("codex" -> "claude") is refused cleanly.
    const ordinaryAgent = await client.createAgent({
      provider: "codex",
      cwd,
      initialPrompt: "Turn 1 on ordinary provider",
    });
    await waitForIdle(testDaemon.daemon, ordinaryAgent.id);
    expect(codex.sessions).toHaveLength(1);
    const ordinarySession = codex.sessions[0]!;

    await expect(
      client.switchAgentProvider(ordinaryAgent.id, {
        provider: "claude",
        text: "Try switching into protected",
        messageId: "sw-in-1",
      }),
    ).rejects.toThrow(/provider/i);

    expect(claude.sessions).toHaveLength(1);
    expect(ordinarySession.closed).toBe(false);
    expect(testDaemon.daemon.agentManager.getAgent(ordinaryAgent.id)?.provider).toBe("codex");

    await client.sendMessage(ordinaryAgent.id, "Still on codex");
    await waitForTimelineText(client, ordinaryAgent.id, "codex reply 2");
    expect(codex.sessions).toHaveLength(1);

    // 3. Ordinary-to-ordinary switching ("codex" -> "opencode") still works.
    await client.switchAgentProvider(ordinaryAgent.id, {
      provider: "opencode",
      text: "Switch to opencode",
      messageId: "sw-ord-1",
    });
    await waitForTimelineText(client, ordinaryAgent.id, "opencode reply 1");
    expect(opencode.sessions).toHaveLength(1);
    expect(testDaemon.daemon.agentManager.getAgent(ordinaryAgent.id)?.provider).toBe("opencode");
  });

  it("refuses queued switches before queueing or interrupting a running turn, and does not release Stop-held items on direct switch refusal", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-guard-queue-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));

    const claude = new GuardTestClient("claude");
    const codex = new GuardTestClient("codex");
    const testDaemon = await createTestPaseoDaemon({
      agentClients: { claude, codex },
      providerOverrides: {
        claude: { allowProviderSwitch: false },
      },
    });
    onTestFinished(async () => {
      await testDaemon.close();
    });
    const client = await connectClient(testDaemon.port);

    const agent = await client.createAgent({
      provider: "claude",
      cwd,
      initialPrompt: "Initial idle turn",
    });
    await waitForIdle(testDaemon.daemon, agent.id);
    const liveSession = claude.sessions[0]!;

    // Hold turn 2 open while attempting a queued provider switch.
    const gate = deferred();
    claude.turnGate = gate.promise;
    const turn2Started = deferred();
    claude.onTurnStarted = () => turn2Started.resolve();
    await client.sendMessage(agent.id, "Long turn 2");
    await turn2Started.promise;

    await expect(
      client.switchAgentProvider(agent.id, {
        provider: "codex",
        text: "Queued switch should be refused",
        messageId: "sw-queued-refused",
        activeTurnBehavior: "queue",
      }),
    ).rejects.toThrow(/provider/i);

    expect(liveSession.interruptCalls).toBe(0);
    expect(codex.sessions).toHaveLength(0);
    expect((await client.listAgentQueue(agent.id)).items).toHaveLength(0);

    // Enqueue a normal message, Stop turn 2 so the message is Stop-held, then attempt a direct switch.
    await client.sendMessage(agent.id, "Held normal message", {
      messageId: "normal-held",
      activeTurnBehavior: "queue",
    });
    await client.cancelAgent(agent.id);
    await waitForIdle(testDaemon.daemon, agent.id);
    const heldBefore = await client.listAgentQueue(agent.id);
    expect(heldBefore.held).toBe(true);
    expect(heldBefore.items).toHaveLength(1);

    claude.turnGate = null;
    await expect(
      client.switchAgentProvider(agent.id, {
        provider: "codex",
        text: "Direct switch behind Stop-held item",
        messageId: "sw-behind-held",
      }),
    ).rejects.toThrow(/provider/i);

    // The Stop-held item stays held and was NOT unheld/dispatched.
    const heldAfter = await client.listAgentQueue(agent.id);
    expect(heldAfter.held).toBe(true);
    expect(heldAfter.items).toHaveLength(1);
    expect(heldAfter.items[0]?.id).toBe("normal-held");
    expect(codex.sessions).toHaveLength(0);
    expect(liveSession.receivedPrompts).not.toContain("Held normal message");
    gate.resolve();
  });

  it("refuses a pre-existing persisted queued switch on live config protection, promotion with interrupt, and daemon restart without interrupting or switching", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-guard-restart-"));
    const homeRoot = mkdtempSync(join(tmpdir(), "paseo-switch-guard-home-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    onTestFinished(() => rmSync(homeRoot, { recursive: true, force: true }));

    const claude1 = new GuardTestClient("claude");
    const codex1 = new GuardTestClient("codex");
    const daemon1 = await createTestPaseoDaemon({
      paseoHomeRoot: homeRoot,
      cleanup: false,
      agentClients: { claude: claude1, codex: codex1 },
    });
    let daemon1Closed = false;
    onTestFinished(async () => {
      if (!daemon1Closed) await daemon1.close();
    });
    const client1 = await connectClient(daemon1.port);

    const agent = await client1.createAgent({
      provider: "claude",
      cwd,
      initialPrompt: "Initial turn",
    });
    await waitForIdle(daemon1.daemon, agent.id);
    const session1 = claude1.sessions[0]!;

    // Hold turn 2 open and legitimately queue a provider switch BEFORE enabling protection.
    const gate = deferred();
    claude1.turnGate = gate.promise;
    const turn2Started = deferred();
    claude1.onTurnStarted = () => turn2Started.resolve();
    await client1.sendMessage(agent.id, "Running turn before protection");
    await turn2Started.promise;

    const queuedRes = await client1.switchAgentProvider(agent.id, {
      provider: "codex",
      text: "Persisted queued switch",
      messageId: "sw-persisted",
      activeTurnBehavior: "queue",
    });
    expect(queuedRes.deliveryStatus).toBe("queued");

    // Protect "claude" live via config patch (persisting to config.json).
    await client1.patchDaemonConfig({
      providers: {
        claude: { allowProviderSwitch: false },
      },
    });
    const persistedJson = JSON.parse(readFileSync(join(daemon1.paseoHome, "config.json"), "utf8"));
    expect(persistedJson.agents?.providers?.claude?.allowProviderSwitch).toBe(false);

    // Promote the already-queued switch with interrupt: must refuse BEFORE interrupting turn 2.
    await client1.promoteAgentQueueItem(agent.id, "sw-persisted", "interrupt");
    await expect.poll(async () => (await client1.listAgentQueue(agent.id)).held).toBe(true);
    expect(session1.interruptCalls).toBe(0);
    expect(codex1.sessions).toHaveLength(0);
    expect(daemon1.daemon.agentManager.getAgent(agent.id)?.provider).toBe("claude");

    // Let turn 2 finish cleanly on claude, then shut down daemon 1 with the queued switch still in paseo.db.
    claude1.turnGate = null;
    gate.resolve();
    await waitForTimelineText(client1, agent.id, "claude reply 2");
    await waitForIdle(daemon1.daemon, agent.id);
    await client1.close();
    await daemon1.close();
    daemon1Closed = true;

    // Restart daemon 2 on the same paseoHome via loadConfig(paseoHome): proves config.json
    // persists allowProviderSwitch: false across restart, loadConfig reloads it, and startup
    // dispatch refuses the persisted switch cleanly while normal messages still work.
    const reloadedConfig = loadConfig(daemon1.paseoHome);
    expect(reloadedConfig.providerOverrides?.claude?.allowProviderSwitch).toBe(false);
    const claude2 = new GuardTestClient("claude");
    const codex2 = new GuardTestClient("codex");
    const daemon2 = await createTestPaseoDaemon({
      paseoHomeRoot: homeRoot,
      cleanup: false,
      agentClients: { claude: claude2, codex: codex2 },
      providerOverrides: reloadedConfig.providerOverrides,
    });
    onTestFinished(async () => {
      await daemon2.close();
    });
    const client2 = await connectClient(daemon2.port);

    await expect
      .poll(async () => {
        const list = await client2.listAgentQueue(agent.id);
        let hasPersisted = false;
        for (const item of list.items) {
          if (item.id === "sw-persisted") hasPersisted = true;
        }
        return list.held && hasPersisted;
      })
      .toBe(true);
    expect(codex2.sessions).toHaveLength(0);
    expect(claude2.sessions).toHaveLength(0);
    expect(await client2.fetchAgent(agent.id)).toMatchObject({ agent: { provider: "claude" } });

    // Direct switch is still refused after restart, and normal same-provider prompt succeeds.
    await expect(
      client2.switchAgentProvider(agent.id, {
        provider: "codex",
        text: "After restart switch attempt",
        messageId: "sw-after-restart",
      }),
    ).rejects.toThrow(/provider/i);

    await client2.sendMessage(agent.id, "Normal prompt after restart");
    await waitForTimelineText(client2, agent.id, "claude reply 1");
    expect(codex2.sessions).toHaveLength(0);
    expect(daemon2.daemon.agentManager.getAgent(agent.id)?.provider).toBe("claude");
  });

  it("enforces allowProviderSwitch: false on derived built-in and custom ACP providers while leaving base providers switchable", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-guard-derived-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));

    const claude = new GuardTestClient("claude");
    const codex = new GuardTestClient("codex");
    const lockedProfile = new GuardTestClient("locked-codex");
    const lockedAcp = new GuardTestClient("locked-acp");
    const testDaemon = await createTestPaseoDaemon({
      agentClients: { claude, codex, "locked-codex": lockedProfile, "locked-acp": lockedAcp },
      providerOverrides: {
        "locked-codex": {
          extends: "codex",
          label: "Locked Codex",
          allowProviderSwitch: false,
        },
        "locked-acp": {
          extends: "acp",
          label: "Locked ACP",
          command: [process.execPath, "--version"],
          allowProviderSwitch: false,
        },
      },
    });
    onTestFinished(async () => {
      await testDaemon.close();
    });
    const client = await connectClient(testDaemon.port);

    // Base ordinary providers ("codex" <-> "claude") remain switchable, but cannot enter locked derived providers.
    const ordinary = await client.createAgent({
      provider: "codex",
      cwd,
      initialPrompt: "Ordinary start",
    });
    await waitForIdle(testDaemon.daemon, ordinary.id);
    await expect(
      client.switchAgentProvider(ordinary.id, {
        provider: "locked-codex",
        text: "Cannot enter locked derived provider",
        messageId: "sw-into-locked-derived",
      }),
    ).rejects.toThrow(/provider/i);
    await expect(
      client.switchAgentProvider(ordinary.id, {
        provider: "locked-acp",
        text: "Cannot enter locked ACP provider",
        messageId: "sw-into-locked-acp",
      }),
    ).rejects.toThrow(/provider/i);
    expect(lockedProfile.sessions).toHaveLength(0);
    expect(lockedAcp.sessions).toHaveLength(0);

    await client.switchAgentProvider(ordinary.id, {
      provider: "claude",
      text: "Switch to ordinary claude",
      messageId: "sw-base-to-base",
    });
    await waitForTimelineText(client, ordinary.id, "claude reply 1");
    expect(testDaemon.daemon.agentManager.getAgent(ordinary.id)?.provider).toBe("claude");

    // Agents on derived built-in and custom ACP protected providers cannot switch out.
    const locked = await client.createAgent({
      provider: "locked-codex",
      cwd,
      initialPrompt: "Locked start",
    });
    await waitForIdle(testDaemon.daemon, locked.id);
    expect(lockedProfile.sessions).toHaveLength(1);

    await expect(
      client.switchAgentProvider(locked.id, {
        provider: "codex",
        text: "Cannot exit locked derived provider",
        messageId: "sw-out-of-locked-derived",
      }),
    ).rejects.toThrow(/provider/i);
    expect(lockedProfile.sessions[0]!.closed).toBe(false);
    expect(testDaemon.daemon.agentManager.getAgent(locked.id)?.provider).toBe("locked-codex");

    const lockedAcpAgent = await client.createAgent({
      provider: "locked-acp",
      cwd,
      initialPrompt: "Locked ACP start",
    });
    await waitForIdle(testDaemon.daemon, lockedAcpAgent.id);
    expect(lockedAcp.sessions).toHaveLength(1);

    await expect(
      client.switchAgentProvider(lockedAcpAgent.id, {
        provider: "claude",
        text: "Cannot exit locked ACP provider",
        messageId: "sw-out-of-locked-acp",
      }),
    ).rejects.toThrow(/provider/i);
    expect(lockedAcp.sessions[0]!.closed).toBe(false);
    expect(testDaemon.daemon.agentManager.getAgent(lockedAcpAgent.id)?.provider).toBe("locked-acp");
  });

  it("runs plugin beforeReady startup tasks before accepting client provider switches", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "paseo-switch-guard-before-ready-cwd-"));
    const homeRoot = mkdtempSync(join(tmpdir(), "paseo-switch-guard-before-ready-home-"));
    const pluginDir = mkdtempSync(join(tmpdir(), "paseo-switch-guard-before-ready-plugin-"));
    onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
    onTestFinished(() => rmSync(homeRoot, { recursive: true, force: true }));
    onTestFinished(() => rmSync(pluginDir, { recursive: true, force: true }));

    // 1. Daemon #1 (pre-upgrade): claude has NO allowProviderSwitch yet.
    const claude1 = new GuardTestClient("claude");
    const codex1 = new GuardTestClient("codex");
    const daemon1 = await createTestPaseoDaemon({
      paseoHomeRoot: homeRoot,
      cleanup: false,
      agentClients: { claude: claude1, codex: codex1 },
    });
    let daemon1Closed = false;
    onTestFinished(async () => {
      if (!daemon1Closed) await daemon1.close();
    });
    const client1 = await connectClient(daemon1.port);
    const agent = await client1.createAgent({
      provider: "claude",
      cwd,
      initialPrompt: "Pre-upgrade turn 1",
    });
    await waitForIdle(daemon1.daemon, agent.id);
    await client1.close();
    await daemon1.close();
    daemon1Closed = true;

    // 2. Plugin uses beforeReady to patch claude.allowProviderSwitch = false after a brief async delay.
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({
        id: "guard-boot",
        requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
      }),
    );
    writeFileSync(
      join(pluginDir, "index.server.ts"),
      `import type { PluginServerContext } from "@getpaseo/plugin/server";
export default function contribute(server: PluginServerContext) {
  server.beforeReady(async () => {
    await new Promise((r) => setTimeout(r, 250));
    await server.paseo.config.patch({ providers: { claude: { allowProviderSwitch: false } } });
  });
  return () => undefined;
}
`,
    );

    // 3. Boot Daemon #2 with the plugin on the pre-upgrade paseoHome (where claude lacks allowProviderSwitch).
    const claude2 = new GuardTestClient("claude");
    const codex2 = new GuardTestClient("codex");
    const daemon2 = await createTestPaseoDaemon({
      paseoHomeRoot: homeRoot,
      cleanup: false,
      agentClients: { claude: claude2, codex: codex2 },
      pluginsEnabled: true,
      plugins: { "guard-boot": { source: "directory", path: pluginDir, enabled: true } },
    });
    onTestFinished(async () => {
      await daemon2.close();
    });

    // At t=0 right after daemon2 opens, claude must ALREADY refuse switching.
    const client2 = await connectClient(daemon2.port);
    await expect(
      client2.switchAgentProvider(agent.id, {
        provider: "codex",
        text: "Immediate t=0 switch attempt",
        messageId: "sw-t0",
      }),
    ).rejects.toThrow(/provider/i);

    expect(codex2.sessions).toHaveLength(0);
    expect(await client2.fetchAgent(agent.id)).toMatchObject({ agent: { provider: "claude" } });
    expect(loadConfig(daemon2.paseoHome).providerOverrides?.claude?.allowProviderSwitch).toBe(
      false,
    );
  });
});
