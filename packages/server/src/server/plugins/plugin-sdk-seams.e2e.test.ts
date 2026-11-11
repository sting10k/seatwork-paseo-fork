import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import type { AgentPromptInput, AgentSessionConfig } from "../agent/agent-sdk-types.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { PLUGIN_SEAMS } from "./seams.js";

const PLUGIN_ID = "sdk-seams";

// Every call goes through the client handed to contribute, not a handler's.
const PLUGIN_SOURCE = `import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { windowFromReportedDuration } from "@getpaseo/plugin/server/usage";
import { z } from "zod";

const any = z.any();
const rpc = (name) => defineRpc({ name, input: any, output: any });

export default function contribute(server: PluginServerContext) {
  const paseo = server.paseo;
  const early = paseo
    ? paseo.agents.list({ page: { limit: 10 } }).then(
        (result) => ({ listed: result.entries.length }),
        (error) => ({ error: String(error) }),
      )
    : Promise.resolve({ error: "no client at contribute" });
  server.handle(rpc("facts"), async () => ({ seams: server.seams ?? null, early: await early }));
  server.handle(rpc("update"), async ({ agentId, name, labels }) => {
    await paseo.agents.ref(agentId).update({ name, labels });
    return null;
  });
  server.handle(rpc("reload"), ({ agentId, systemPrompt }) =>
    paseo.agents.ref(agentId).reload({ systemPrompt }).catch((error) => ({ refused: error.code })),
  );
  server.handle(rpc("delete_agent"), async ({ agentId }) => {
    await paseo.agents.ref(agentId).delete();
    return null;
  });
  server.handle(rpc("remove_project"), ({ projectId }) => paseo.projects.remove(projectId));
  // Two usage sources that count their fetches; a report's used share is its source's count.
  const fetches = { alpha: 0, beta: 0 };
  for (const name of ["alpha", "beta"]) {
    server.registerUsageSource({
      id: "usage-" + name,
      label: "Usage " + name,
      input: z.object({}).strict(),
      discover: async () => [{ key: "account", input: {} }],
      fetch: async () => {
        fetches[name] += 1;
        return {
          status: "available",
          windows: [
            windowFromReportedDuration({
              durationSeconds: 604800,
              unknown: { id: "unknown", label: "Limit", shortLabel: "" },
              utilizationPct: fetches[name],
            }),
          ],
        };
      },
    });
  }
  server.handle(rpc("usage_reports"), async (options) => {
    const streamed = [];
    try {
      const result = await paseo.providers.listUsageReports(options, (report) =>
        streamed.push(report.id),
      );
      return { ids: result.reports.map((report) => report.id).sort(), streamed: streamed.sort() };
    } catch (error) {
      return { error: String(error) };
    }
  });
  server.handle(rpc("usage_fetches"), async () => ({ ...fetches }));
  return () => undefined;
}
`;

interface SeamsFixture {
  root: string;
  workspace: string;
  pluginDirectory: string;
}

async function createFixture(): Promise<SeamsFixture> {
  const root = await createTempDir("paseo-sdk-seams-");
  const pluginDirectory = path.join(root, "plugin");
  const workspace = path.join(root, "workspace");
  await mkdir(pluginDirectory, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(
    path.join(pluginDirectory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(path.join(pluginDirectory, "index.server.ts"), PLUGIN_SOURCE);
  return { root, workspace, pluginDirectory };
}

async function startDaemon(
  fixture: SeamsFixture,
  options: {
    cleanup: boolean;
    onStartTurn?: (prompt: AgentPromptInput, config: AgentSessionConfig) => void;
    beforeTurnComplete?: (prompt: AgentPromptInput) => Promise<void>;
  },
): Promise<{ daemon: TestPaseoDaemon; client: DaemonClient }> {
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(fixture.root, "daemon"),
    staticDir: path.join(fixture.root, "static"),
    cleanup: options.cleanup,
    agentClients: createTestAgentClients({
      onStartTurn: options.onStartTurn,
      beforeTurnComplete: options.beforeTurnComplete,
    }),
    pluginsEnabled: true,
    plugins: {
      [PLUGIN_ID]: {
        source: "directory",
        path: fixture.pluginDirectory,
        enabled: true,
      },
    },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  await expect
    .poll(
      async () => {
        const [plugin] = await client.listPlugins();
        return { status: plugin?.status, error: plugin?.error };
      },
      { timeout: 10_000 },
    )
    .toEqual({ status: "running", error: undefined });
  return { daemon, client };
}

async function stopDaemon(running: { daemon: TestPaseoDaemon; client: DaemonClient }) {
  await running.client.close();
  await running.daemon.daemon.stop();
  await running.daemon.daemon.agentStorage.flush();
}

function invoke(client: DaemonClient, method: string, input: unknown): Promise<unknown> {
  return client.invokePluginRpc(PLUGIN_ID, method, input);
}

function promptText(prompt: AgentPromptInput): string {
  return typeof prompt === "string" ? prompt : JSON.stringify(prompt);
}

test("a plugin reads the daemon's seams and a connected Paseo client at contribute", async () => {
  const fixture = await createFixture();
  const { daemon, client } = await startDaemon(fixture, { cleanup: true });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });

  const facts = (await invoke(client, "facts", {})) as {
    seams: string[];
    early: unknown;
  };
  expect(facts.seams).toEqual(PLUGIN_SEAMS);
  expect(facts.early).toEqual({ listed: expect.any(Number) });
}, 60_000);

test("S4: a plugin updates agents and removes projects", async () => {
  const fixture = await createFixture();
  const { daemon, client } = await startDaemon(fixture, { cleanup: true });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });

  const agent = await client.createAgent({
    config: { provider: "claude", model: "haiku", cwd: fixture.workspace },
    title: "Before",
  });

  await invoke(client, "update", {
    agentId: agent.id,
    name: "Lead, east wing",
    labels: { "room.note": "first, second, third" },
  });
  const updated = await client.fetchAgent(agent.id);
  expect(updated?.agent.title).toBe("Lead, east wing");
  expect(updated?.agent.labels["room.note"]).toBe("first, second, third");

  const other = path.join(fixture.root, "other-project");
  await mkdir(other, { recursive: true });
  const opened = await client.openProject(other);
  const projectId = opened.workspace!.projectId;
  await invoke(client, "remove_project", { projectId });
  const projects = await client.listProjects();
  expect(projects.projects.map((project) => project.projectId)).not.toContain(projectId);
}, 60_000);

test("S4: a plugin lists usage reports by report id, fetched again only when forced, and is refused for an unknown agent", async () => {
  const fixture = await createFixture();
  const { daemon, client } = await startDaemon(fixture, { cleanup: true });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  const alpha = "usage-alpha:account";
  const beta = "usage-beta:account";

  expect(await invoke(client, "usage_reports", {})).toEqual({
    ids: [alpha, beta],
    streamed: [alpha, beta],
  });
  expect(await invoke(client, "usage_fetches", {})).toEqual({
    alpha: 1,
    beta: 1,
  });

  expect(await invoke(client, "usage_reports", { reportIds: [alpha] })).toEqual({
    ids: [alpha],
    streamed: [alpha],
  });
  expect(await invoke(client, "usage_fetches", {})).toEqual({
    alpha: 1,
    beta: 1,
  });

  expect(
    await invoke(client, "usage_reports", {
      reportIds: [alpha],
      forceRefresh: true,
    }),
  ).toEqual({ ids: [alpha], streamed: [alpha] });
  expect(await invoke(client, "usage_fetches", {})).toEqual({
    alpha: 2,
    beta: 1,
  });

  expect(await invoke(client, "usage_reports", { agentId: "missing-agent" })).toEqual({
    error: expect.stringContaining("Unknown agent"),
  });
}, 60_000);

/** The files under the daemon's home whose name carries this id. */
async function filesNaming(root: string, id: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true });
  return entries.filter((entry) => path.basename(entry).includes(id));
}

test("S4: a plugin deletes an archived agent and a running one, records and all, as paseo delete does", async () => {
  const fixture = await createFixture();
  let releaseHeld: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const { daemon, client } = await startDaemon(fixture, {
    cleanup: true,
    beforeTurnComplete: async (prompt) => {
      if (promptText(prompt).includes("hold")) await held;
    },
  });
  onTestFinished(async () => {
    releaseHeld();
    await client.close();
    await daemon.close();
  });
  const create = async (title: string) =>
    (
      await client.createAgent({
        config: { provider: "claude", model: "haiku", cwd: fixture.workspace },
        title,
      })
    ).id;
  const listed = async () =>
    (await client.fetchAgentHistory({ page: { limit: 200 } })).entries.map(
      (entry) => entry.agent.id,
    );

  const archived = await create("Archived seat");
  await client.sendMessage(archived, "hello");
  expect((await client.waitForFinish(archived, 30_000)).status).toBe("idle");
  await client.archiveAgent(archived);
  const running = await create("Running seat");
  await client.sendMessage(running, "hold this turn");
  await expect
    .poll(async () => (await client.fetchAgent(running))?.agent.status, {
      timeout: 10_000,
    })
    .toBe("running");
  await daemon.daemon.agentStorage.flush();
  for (const agentId of [archived, running]) {
    expect(await listed()).toContain(agentId);
    expect(await filesNaming(daemon.paseoHome, agentId)).not.toEqual([]);
  }

  for (const agentId of [archived, running]) {
    await invoke(client, "delete_agent", { agentId });
    expect(await listed()).not.toContain(agentId);
    expect(await client.fetchAgent(agentId)).toBeNull();
  }
  await daemon.daemon.agentStorage.flush();
  for (const agentId of [archived, running]) {
    expect(await filesNaming(daemon.paseoHome, agentId)).toEqual([]);
  }
}, 60_000);

test("S2: a plugin reloads an idle agent's system prompt, is refused mid-turn, and the prompt outlives a restart", async () => {
  const fixture = await createFixture();
  const prompts: Array<{ text: string; systemPrompt: string | undefined }> = [];
  let releaseHeld: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const onStartTurn = (prompt: AgentPromptInput, config: AgentSessionConfig) => {
    prompts.push({ text: promptText(prompt), systemPrompt: config.systemPrompt });
  };
  const beforeTurnComplete = async (prompt: AgentPromptInput) => {
    if (promptText(prompt).includes("hold")) await held;
  };
  const first = await startDaemon(fixture, { cleanup: false, onStartTurn, beforeTurnComplete });

  const agent = await first.client.createAgent({
    config: {
      provider: "claude",
      model: "haiku",
      cwd: fixture.workspace,
      systemPrompt: "old prompt",
    },
  });
  await first.client.sendMessage(agent.id, "hello");
  expect((await first.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "hello", systemPrompt: "old prompt" });

  await expect(
    invoke(first.client, "reload", { agentId: agent.id, systemPrompt: "new prompt" }),
  ).resolves.toEqual({ appliedTo: "live_session" });
  await first.client.sendMessage(agent.id, "after reload");
  expect((await first.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "after reload", systemPrompt: "new prompt" });
  const timeline = await first.client.fetchAgentTimeline(agent.id, { projection: "projected" });
  expect(timeline.entries.map((entry) => entry.item)).toContainEqual(
    expect.objectContaining({ type: "user_message", text: "hello" }),
  );

  await first.client.sendMessage(agent.id, "hold this turn");
  await expect
    .poll(async () => (await first.client.fetchAgent(agent.id))?.agent.status, { timeout: 10_000 })
    .toBe("running");
  await expect(
    invoke(first.client, "reload", { agentId: agent.id, systemPrompt: "mid-turn prompt" }),
  ).resolves.toEqual({ refused: "agent_running" });
  expect((await first.client.fetchAgent(agent.id))?.agent.status).toBe("running");
  releaseHeld();
  const afterHold = await first.client.waitForFinish(agent.id, 30_000);
  expect(afterHold.status).toBe("idle");
  expect(afterHold.final?.lastError ?? null).toBeNull();
  expect(prompts.at(-1)).toEqual({ text: "hold this turn", systemPrompt: "new prompt" });

  await stopDaemon(first);

  // The reloaded prompt is what the agent resumes with after a restart.
  const second = await startDaemon(fixture, { cleanup: false, onStartTurn, beforeTurnComplete });
  await second.client.sendMessage(agent.id, "after restart");
  expect((await second.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "after restart", systemPrompt: "new prompt" });
  await stopDaemon(second);

  // An agent that is not open keeps the prompt for its next open.
  const third = await startDaemon(fixture, { cleanup: true, onStartTurn, beforeTurnComplete });
  onTestFinished(async () => {
    await third.client.close();
    await third.daemon.close();
  });
  await expect(
    invoke(third.client, "reload", { agentId: agent.id, systemPrompt: "closed prompt" }),
  ).resolves.toEqual({ appliedTo: "stored_agent" });
  await third.client.sendMessage(agent.id, "after reopen");
  expect((await third.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "after reopen", systemPrompt: "closed prompt" });
}, 90_000);
