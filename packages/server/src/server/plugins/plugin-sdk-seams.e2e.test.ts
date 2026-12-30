import { mkdir, writeFile } from "node:fs/promises";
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
    workDir: path.join(fixture.root, "work"),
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

