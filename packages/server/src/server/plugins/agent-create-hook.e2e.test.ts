import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { experimental_createMCPClient } from "ai";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, test } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentPromptInput } from "../agent/agent-sdk-types.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { readLocalCredential } from "../local-credential.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const roots: string[] = [];
const PLUGIN_ID = "seats";

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
}

async function writePlugin(directory: string, source: string): Promise<void> {
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(path.join(directory, "index.server.ts"), source);
}

/** A plugin that lets only a Lead create seats, reports the finish of "Quiet" ones itself, has "Blind" ones read their creator by id alone and keeps one env key a "Seat" seat opens with. */
async function writeSeatsPlugin(directory: string): Promise<void> {
  await writePlugin(
    directory,
    `import { type PluginServerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  const leads = new Set<string>();
  server.before("agent.create", ({ request }) => {
    const { agentId, parentAgentId, labels, notifyOnFinish } = request;
    console.log(JSON.stringify({ hook: "create", title: request.config.title, agentId, parentAgentId, labels, notifyOnFinish }));
    const title = request.config.title ?? "";
    if (title === "Lead") leads.add(agentId);
    if (parentAgentId && !leads.has(parentAgentId)) throw new Error("only a lead creates seats");
    if (title.startsWith("Quiet")) return { ...request, notifyOnFinish: false, finishReportedBy: "Seats" };
    if (title.startsWith("Blind")) return { ...request, promptSource: "id" };
    if (title === "Seat") return { ...request, env: { ...request.env, SEAT_ROLE: "lead" } };
    return request;
  });
  server.before("agent.session_open", ({ request }) => {
    const { agentId, reason, env, persistEnv } = request;
    console.log(JSON.stringify({ hook: "open", agentId, reason, env, persistEnv }));
    // a seat is known by the role its create gave it, and when reopened by the home Paseo kept
    if (!env?.SEAT_ROLE && !env?.SEAT_HOME) return request;
    return {
      ...request,
      env: { ...env, SEAT_HOME: "/seats/lead", SEAT_TOKEN: "seat-token-value" },
      persistEnv: ["SEAT_HOME"],
    };
  });
  return () => undefined;
}`,
  );
}

function promptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") return prompt;
  return prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

async function startDaemon(options: {
  pluginDirectory: string;
  paseoHomeRoot?: string;
  beforeTurnComplete?: () => Promise<void>;
}) {
  const prompts: string[] = [];
  const launches: string[] = [];
  const daemon = await createTestPaseoDaemon({
    ...(options.paseoHomeRoot ? { paseoHomeRoot: options.paseoHomeRoot, cleanup: false } : {}),
    pluginsEnabled: true,
    plugins: {
      [PLUGIN_ID]: {
        source: "directory",
        path: options.pluginDirectory,
        enabled: true,
      },
    },
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => prompts.push(promptText(prompt)),
      beforeCreateSession: async () => {
        launches.push("create");
      },
      beforeResumeSession: async () => {
        launches.push("resume");
      },
      ...(options.beforeTurnComplete ? { beforeTurnComplete: options.beforeTurnComplete } : {}),
    }),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: resolveDaemonVersion(import.meta.url),
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  return {
    daemon,
    client,
    prompts,
    launches,
    async hookLog(hook: string) {
      const logs = await client.getPluginLogs(PLUGIN_ID);
      return logs
        .filter((entry) => entry.message.startsWith(`{"hook":"${hook}"`))
        .map((entry) => JSON.parse(entry.message));
    },
    async close() {
      await client.close().catch(() => undefined);
      await daemon.close();
    },
  };
}

async function seatsPlugin(): Promise<string> {
  const directory = await temporaryDirectory("paseo-create-hook-plugin-");
  await writeSeatsPlugin(directory);
  return directory;
}

async function pluginOf(source: string): Promise<string> {
  const directory = await temporaryDirectory("paseo-create-hook-plugin-");
  await writePlugin(directory, source);
  return directory;
}

interface McpResult {
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  content?: unknown;
}

/** The agent endpoint as `callerAgentId`, reached with the daemon's local credential. */
async function agentTools(daemon: { port: number; paseoHome: string }, callerAgentId: string) {
  const url = new URL("/mcp/agents", `http://127.0.0.1:${daemon.port}`);
  url.searchParams.set("callerAgentId", callerAgentId);
  const headers = { Authorization: `Bearer ${readLocalCredential(daemon.paseoHome)}` };
  const raw = await experimental_createMCPClient({
    transport: new StreamableHTTPClientTransport(url, { requestInit: { headers } }),
  });
  const callTool: (input: { name: string; args: Record<string, unknown> }) => Promise<McpResult> =
    Reflect.get(raw, "callTool").bind(raw);
  return {
    createAgent: (title: string, args: Record<string, unknown> = {}) =>
      callTool({
        name: "create_agent",
        args: {
          title,
          provider: "claude/claude-test-model",
          initialPrompt: `Work as ${title}`,
          settings: { modeId: "bypassPermissions" },
          ...args,
        },
      }),
    listTools: () => raw.tools(),
    close: () => raw.close(),
  };
}

test("an agent-created seat's create hook reads its id, parent and labels, and can take over its finish notice", async () => {
  const room = await startDaemon({ pluginDirectory: await seatsPlugin() });
  try {
    const parent = await room.client.createAgent({
      provider: "claude",
      cwd: room.daemon.staticDir,
      title: "Lead",
      modeId: "bypassPermissions",
    });
    const tools = await agentTools(room.daemon, parent.id);
    try {
      const quiet = await tools.createAgent("Quiet peer", {
        labels: { spec: "review" },
      });
      const quietId = String(quiet.structuredContent?.agentId);
      // The creator learns who reports the quiet peer's finish and is not sent to poll for it.
      expect(quiet.structuredContent?.guidance).toEqual(expect.stringContaining("Seats"));
      expect(quiet.structuredContent?.guidance).not.toMatch(/get_agent_status|get_agent_activity/);

      await expect
        .poll(() => room.hookLog("create"), { timeout: 10_000 })
        .toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              title: "Quiet peer",
              agentId: quietId,
              parentAgentId: parent.id,
              labels: expect.objectContaining({
                spec: "review",
                [PARENT_AGENT_ID_LABEL]: parent.id,
              }),
              notifyOnFinish: true,
            }),
          ]),
        );
      // The quiet peer finishes first: a notice of it would come no later than the loud peer's.
      await expect
        .poll(() => room.daemon.daemon.agentManager.getAgent(quietId)?.lifecycle)
        .toBe("idle");
      const loud = await tools.createAgent("Loud peer");
      const loudId = String(loud.structuredContent?.agentId);
      const notices = () =>
        room.prompts.filter((prompt) => prompt.includes('kind="agent-notification"'));
      await expect
        .poll(notices, { timeout: 15_000 })
        .toEqual(expect.arrayContaining([expect.stringContaining(loudId)]));
      expect(notices().filter((prompt) => prompt.includes(quietId))).toEqual([]);
    } finally {
      await tools.close();
    }
  } finally {
    await room.close();
  }
}, 60_000);

test("a create hook may have an agent-created seat's first prompt name its creator by id alone, without its title", async () => {
  const room = await startDaemon({ pluginDirectory: await seatsPlugin() });
  try {
    const parent = await room.client.createAgent({
      provider: "claude",
      cwd: room.daemon.staticDir,
      title: "Lead",
      modeId: "bypassPermissions",
    });
    const tools = await agentTools(room.daemon, parent.id);
    try {
      expect((await tools.createAgent("Blind peer")).isError).toBeFalsy();
      expect((await tools.createAgent("Named peer")).isError).toBeFalsy();
    } finally {
      await tools.close();
    }
    const first = (title: string) =>
      room.prompts.find((prompt) => prompt.includes(`Work as ${title}`));
    await expect
      .poll(() => Boolean(first("Blind peer") && first("Named peer")), {
        timeout: 15_000,
      })
      .toBe(true);
    // The sender is named in the marker that ends the prompt.
    const marker = (prompt: string | undefined) => prompt?.split("\n").at(-1) ?? "";
    expect(marker(first("Named peer"))).toContain('source-agent-title="Lead"');
    expect(marker(first("Blind peer"))).toContain(`source-agent-id="${parent.id}"`);
    expect(first("Blind peer")).not.toContain("Lead");
  } finally {
    await room.close();
  }
}, 60_000);

test("a create hook refuses a seat by who creates it, before the seat exists or runs its first prompt", async () => {
  const room = await startDaemon({ pluginDirectory: await seatsPlugin() });
  try {
    const parent = await room.client.createAgent({
      provider: "claude",
      cwd: room.daemon.staticDir,
      title: "Peer",
      modeId: "bypassPermissions",
    });
    const tools = await agentTools(room.daemon, parent.id);
    try {
      const refused = await tools.createAgent("Stray seat");
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("only a lead creates seats");
    } finally {
      await tools.close();
    }
    const agents = await room.client.fetchAgents();
    expect(agents.entries.map((entry) => entry.agent.title)).not.toContain("Stray seat");
    expect(room.prompts).not.toContain("Work as Stray seat");
  } finally {
    await room.close();
  }
}, 60_000);

test("env a session_open hook names in persistEnv comes back to the next session_open after a restart; the rest is never written", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-session-open-home-");
  const pluginDirectory = await seatsPlugin();
  const first = await startDaemon({ pluginDirectory, paseoHomeRoot });
  let agentId: string;
  try {
    const agent = await first.client.createAgent({
      provider: "claude",
      cwd: first.daemon.staticDir,
      title: "Seat",
      modeId: "bypassPermissions",
    });
    agentId = agent.id;
    await expect(first.hookLog("open")).resolves.toEqual([
      expect.objectContaining({
        agentId,
        reason: "create",
        env: { SEAT_ROLE: "lead" },
      }),
    ]);
  } finally {
    await first.close();
  }

  const records = path.join(paseoHomeRoot, ".paseo", "agents");
  const written = await Promise.all(
    (await readdir(records, { recursive: true }))
      .filter((file) => file.endsWith(".json"))
      .map((file) => readFile(path.join(records, file), "utf8")),
  );
  expect(written.join("\n")).not.toContain("seat-token-value");

  const second = await startDaemon({ pluginDirectory, paseoHomeRoot });
  try {
    await second.client.sendMessage(agentId, "Resume");
    await expect.poll(() => second.prompts, { timeout: 15_000 }).toEqual(["Resume"]);
    await expect(second.hookLog("open")).resolves.toEqual([
      expect.objectContaining({
        agentId,
        reason: "resume",
        env: { SEAT_ROLE: "lead", SEAT_HOME: "/seats/lead" },
        persistEnv: ["SEAT_HOME"],
      }),
    ]);
  } finally {
    await second.close();
  }
}, 90_000);

/** Adds a key to the env only when an agent is created and keeps it; later opens leave `persistEnv` out and pass on the env they are handed. */
const CREATE_ONLY_SOURCE = `export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    const { reason, env, persistEnv } = request;
    console.log(JSON.stringify({ hook: "open", reason, env, persistEnv }));
    if (reason === "create") {
      return { ...request, env: { ...env, SEAT_HOME: "/seats/lead" }, persistEnv: ["SEAT_HOME"] };
    }
    const { persistEnv: _handed, ...rest } = request;
    return rest;
  });
  return () => undefined;
}`;

test("a plugin restarted after an agent's create is handed the env the create kept, while the agent is busy and while it is idle, and the session stays open", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const room = await startDaemon({
    pluginDirectory: await pluginOf(CREATE_ONLY_SOURCE),
    beforeTurnComplete: () => blocked,
  });
  const manager = room.daemon.daemon.agentManager;
  const refreshes = async () =>
    (await room.hookLog("open")).filter((entry) => entry.reason === "refresh");
  const kept = { env: { SEAT_HOME: "/seats/lead" }, persistEnv: ["SEAT_HOME"] };
  try {
    const agent = await room.client.createAgent({
      provider: "claude",
      cwd: room.daemon.staticDir,
      title: "Seat",
      modeId: "bypassPermissions",
    });
    await room.client.sendMessage(agent.id, "Busy");
    await expect.poll(() => manager.hasInFlightRun(agent.id)).toBe(true);
    await room.client.reloadPlugin(PLUGIN_ID);
    // The busy agent's next call to its tools refreshes the restarted plugin.
    const tools = await agentTools(room.daemon, agent.id);
    try {
      await tools.listTools();
    } finally {
      await tools.close();
    }
    await expect(refreshes()).resolves.toEqual([expect.objectContaining(kept)]);
    release();
    await expect.poll(() => manager.hasInFlightRun(agent.id)).toBe(false);

    await room.client.reloadPlugin(PLUGIN_ID);
    await room.client.sendMessage(agent.id, "Idle");
    await expect.poll(() => room.prompts, { timeout: 15_000 }).toEqual(["Busy", "Idle"]);
    await expect(refreshes()).resolves.toEqual([
      expect.objectContaining(kept),
      expect.objectContaining(kept),
    ]);
    expect(room.launches).toEqual(["create"]);
  } finally {
    release();
    await room.close();
  }
}, 60_000);

/** Adds two keys to the env at every open and keeps the ones named. */
function keptKeysSource(kept: string[]): string {
  return `export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    const { reason, env } = request;
    console.log(JSON.stringify({ hook: "open", reason, env }));
    return { ...request, env: { ...env, SEAT_HOME: "/seats/lead", SEAT_ROLE: "lead" }, persistEnv: ${JSON.stringify(
      kept,
    )} };
  });
  return () => undefined;
}`;
}

test("a plugin restarted to keep one more env key reopens the idle session at its next prompt, and the key comes back after a daemon restart", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-session-open-home-");
  const pluginDirectory = await pluginOf(keptKeysSource(["SEAT_HOME"]));
  const first = await startDaemon({ pluginDirectory, paseoHomeRoot });
  let agentId: string;
  try {
    const agent = await first.client.createAgent({
      provider: "claude",
      cwd: first.daemon.staticDir,
      title: "Seat",
      modeId: "bypassPermissions",
    });
    agentId = agent.id;
    await writePlugin(pluginDirectory, keptKeysSource(["SEAT_HOME", "SEAT_ROLE"]));
    await first.client.reloadPlugin(PLUGIN_ID);
    await first.client.sendMessage(agentId, "After reload");
    await expect.poll(() => first.prompts, { timeout: 15_000 }).toEqual(["After reload"]);
    expect(first.launches).toEqual(["create", "resume"]);
  } finally {
    await first.close();
  }

  const second = await startDaemon({ pluginDirectory, paseoHomeRoot });
  try {
    await second.client.sendMessage(agentId, "Resume");
    await expect.poll(() => second.prompts, { timeout: 15_000 }).toEqual(["Resume"]);
    await expect(second.hookLog("open")).resolves.toEqual([
      expect.objectContaining({
        reason: "resume",
        env: { SEAT_HOME: "/seats/lead", SEAT_ROLE: "lead" },
      }),
    ]);
  } finally {
    await second.close();
  }
}, 90_000);

/** Drops the key the create kept, and keeps none. */
const CLEARING_SOURCE = `export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => {
    const { reason, env, persistEnv } = request;
    console.log(JSON.stringify({ hook: "open", reason, env, persistEnv }));
    const { SEAT_HOME: _dropped, ...rest } = env;
    return { ...request, env: rest, persistEnv: [] };
  });
  return () => undefined;
}`;

test("a plugin restarted after an earlier one cleared the kept env is handed none of it, and the idle session stays open", async () => {
  const pluginDirectory = await pluginOf(CREATE_ONLY_SOURCE);
  const room = await startDaemon({ pluginDirectory });
  const refreshes = async () =>
    (await room.hookLog("open")).filter((entry) => entry.reason === "refresh");
  try {
    const agent = await room.client.createAgent({
      provider: "claude",
      cwd: room.daemon.staticDir,
      title: "Seat",
      modeId: "bypassPermissions",
    });
    await writePlugin(pluginDirectory, CLEARING_SOURCE);
    await room.client.reloadPlugin(PLUGIN_ID);
    await room.client.sendMessage(agent.id, "Cleared");
    await expect.poll(() => room.prompts, { timeout: 15_000 }).toEqual(["Cleared"]);
    expect(room.launches).toEqual(["create", "resume"]);

    await writePlugin(pluginDirectory, CREATE_ONLY_SOURCE);
    await room.client.reloadPlugin(PLUGIN_ID);
    await room.client.sendMessage(agent.id, "After");
    await expect.poll(() => room.prompts, { timeout: 15_000 }).toEqual(["Cleared", "After"]);
    // The third refresh is the restarted plugin's rerun, after the clear's own rerun and reopen.
    expect((await refreshes())[2]).toEqual({ hook: "open", reason: "refresh", env: {} });
    expect(room.launches).toEqual(["create", "resume"]);
  } finally {
    await room.close();
  }
}, 60_000);
