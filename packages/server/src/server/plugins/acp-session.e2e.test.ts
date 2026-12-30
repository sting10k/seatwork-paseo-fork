import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

const PLUGIN_ID = "acp-session-seam";
const PROVIDER_ID = "stub-acp";
const STUB = fileURLToPath(
  new URL("../agent/providers/test-utils/fake-acp-session-agent.mjs", import.meta.url),
);

const SESSION_OPTIONS = { systemPromptMeta: "stub.role.text" };

/** The `_meta` acp.systemPromptMeta sends for an agent whose system prompt is `prompt`. */
function metaFor(prompt: string) {
  return { stub: { role: { text: prompt } } };
}

/**
 * A plugin that reloads agents on request, tells the seams it sees, and asks acp.systemPromptOnLoad
 * for the agents titled "Seat".
 */
const pluginSource = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const any = z.any();

export default function contribute(server) {
  server.handle(defineRpc({ name: "reload", input: any, output: any }), ({ agentId, systemPrompt }) =>
    server.paseo.agents.ref(agentId).reload({ systemPrompt }).catch((error) => ({ refused: error.code })),
  );
  server.handle(defineRpc({ name: "seams", input: any, output: any }), () => server.seams);
  server.addHook("agent.create.before", ({ request }) =>
    request.config.title === "Seat"
      ? {
          ...request,
          config: {
            ...request.config,
            providerOptions: { ...request.config.providerOptions, systemPromptMetaOnLoadOnly: true },
          },
        }
      : request,
  );
  return () => undefined;
}
`;

interface StubRequest {
  method: string;
  params: { sessionId?: string; text?: string; _meta?: unknown };
  sessionId?: string;
}

interface Fixture {
  root: string;
  workspace: string;
  plugin: string;
  requests: string;
}

async function createFixture(): Promise<Fixture> {
  const root = await createTempDir("acp-session-seam-");
  const plugin = path.join(root, "plugin");
  const workspace = path.join(root, "workspace");
  await mkdir(plugin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(
    path.join(plugin, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(path.join(plugin, "index.server.ts"), pluginSource);
  return { root, workspace, plugin, requests: path.join(root, "requests.jsonl") };
}

async function startDaemon(
  fixture: Fixture,
  provider: { options?: Record<string, unknown>; loadSession: boolean },
  cleanup: boolean,
): Promise<{ daemon: TestPaseoDaemon; client: DaemonClient }> {
  const scenario = { log: fixture.requests, loadSession: provider.loadSession };
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(fixture.root, "daemon"),
    workDir: path.join(fixture.root, "work"),
    cleanup,
    providerOverrides: {
      [PROVIDER_ID]: {
        extends: "acp",
        label: "Stub ACP",
        command: [process.execPath, STUB, JSON.stringify(scenario)],
        ...(provider.options ? { options: provider.options } : {}),
      },
    },
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: fixture.plugin, enabled: true } },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  await expect
    .poll(async () => (await client.listPlugins()).map((plugin) => plugin.status), {
      timeout: 30_000,
    })
    .toEqual(["running"]);
  return { daemon, client };
}

async function stopDaemon(running: { daemon: TestPaseoDaemon; client: DaemonClient }) {
  await running.client.close();
  await running.daemon.daemon.stop();
  await running.daemon.daemon.agentStorage.flush();
}

async function readLines<T>(file: string): Promise<T[]> {
  const text = await readFile(file, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as T);
}

/** The requests that open a session: new, load and resume. */
async function openings(fixture: Fixture): Promise<StubRequest[]> {
  return (await readLines<StubRequest>(fixture.requests)).filter(
    (request) => request.method !== "session/prompt",
  );
}

/** The sessions the agent's prompts went to; any other session the stub opened was a probe's. */
async function promptedSessions(fixture: Fixture): Promise<Set<string>> {
  const requests = await readLines<StubRequest>(fixture.requests);
  return new Set(
    requests
      .filter((request) => request.method === "session/prompt")
      .map((request) => request.params.sessionId!),
  );
}

test("acp.systemPromptMeta: the system prompt reaches each session the agent opens, and agent.reload's reload reaches the next open", async () => {
  const fixture = await createFixture();
  const first = await startDaemon(fixture, { options: SESSION_OPTIONS, loadSession: true }, false);
  const agent = await first.client.createAgent({
    config: { provider: PROVIDER_ID, cwd: fixture.workspace, systemPrompt: "role one" },
  });
  await first.client.sendMessage(agent.id, "hello");
  expect((await first.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  const prompted = await promptedSessions(fixture);
  const created = (await openings(fixture)).filter(
    (request) => request.method === "session/new" && prompted.has(request.sessionId!),
  );
  expect(created.map((request) => request.params._meta)).toEqual([metaFor("role one")]);
  const sessionId = created[0]!.sessionId!;

  // An open, idle agent: the session is opened again with the new prompt.
  await expect(
    first.client.invokePluginRpc(PLUGIN_ID, "reload", {
      agentId: agent.id,
      systemPrompt: "role two",
    }),
  ).resolves.toEqual({ appliedTo: "live_session" });
  expect((await openings(fixture)).at(-1)).toEqual({
    method: "session/load",
    params: expect.objectContaining({
      sessionId,
      _meta: metaFor("role two"),
    }),
  });

  // A running agent: refused, its session left as it is.
  const before = (await openings(fixture)).length;
  await first.client.sendMessage(agent.id, "hold");
  await expect
    .poll(async () => (await first.client.fetchAgent(agent.id))?.agent.status, { timeout: 30_000 })
    .toBe("running");
  await expect(
    first.client.invokePluginRpc(PLUGIN_ID, "reload", {
      agentId: agent.id,
      systemPrompt: "mid-turn",
    }),
  ).resolves.toEqual({ refused: "agent_running" });
  await first.client.cancelAgent(agent.id);
  await first.client.waitForFinish(agent.id, 30_000);
  expect((await openings(fixture)).length).toBe(before);
  await stopDaemon(first);

  // An agent that is not open keeps the prompt for its next open, here an agent that resumes.
  const second = await startDaemon(fixture, { options: SESSION_OPTIONS, loadSession: false }, true);
  onTestFinished(async () => {
    await second.client.close();
    await second.daemon.close();
  });
  await expect(
    second.client.invokePluginRpc(PLUGIN_ID, "reload", {
      agentId: agent.id,
      systemPrompt: "role three",
    }),
  ).resolves.toEqual({ appliedTo: "stored_agent" });
  await second.client.sendMessage(agent.id, "after reopen");
  expect((await second.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  const reopened = (await openings(fixture)).filter(
    (request) => request.params.sessionId === sessionId,
  );
  expect(reopened.at(-1)).toEqual({
    method: "session/resume",
    params: expect.objectContaining({
      sessionId,
      _meta: metaFor("role three"),
    }),
  });

  // A probe's session is no agent's: it carries no prompt.
  const agentSessions = await promptedSessions(fixture);
  for (const request of await openings(fixture)) {
    const own = agentSessions.has(request.sessionId ?? request.params.sessionId!);
    expect(request.params._meta).toEqual(own ? expect.anything() : undefined);
  }
}, 90_000);

test("acp.systemPromptMeta unset: an ACP provider without systemPromptMeta sends no _meta, before and after a reload", async () => {
  const fixture = await createFixture();
  const running = await startDaemon(fixture, { loadSession: true }, true);
  onTestFinished(async () => {
    await running.client.close();
    await running.daemon.close();
  });
  const agent = await running.client.createAgent({
    config: { provider: PROVIDER_ID, cwd: fixture.workspace, systemPrompt: "role one" },
  });
  await running.client.sendMessage(agent.id, "hello");
  expect((await running.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  await expect(
    running.client.invokePluginRpc(PLUGIN_ID, "reload", {
      agentId: agent.id,
      systemPrompt: "role two",
    }),
  ).resolves.toEqual({ appliedTo: "live_session" });

  const opened = await openings(fixture);
  expect(opened.map((request) => request.method)).toEqual(
    expect.arrayContaining(["session/new", "session/load"]),
  );
  expect(opened.filter((request) => "_meta" in request.params)).toEqual([]);
}, 60_000);

test("acp.systemPromptMeta: a create on a provider with a bad option value is refused with an error that names the provider and the option", async () => {
  const fixture = await createFixture();
  const running = await startDaemon(
    fixture,
    { options: { systemPromptMeta: "stub..role" }, loadSession: true },
    true,
  );
  onTestFinished(async () => {
    await running.client.close();
    await running.daemon.close();
  });

  await expect(
    running.client.createAgent({ config: { provider: PROVIDER_ID, cwd: fixture.workspace } }),
  ).rejects.toThrow(`ACP provider "${PROVIDER_ID}": option "systemPromptMeta" is not valid: `);
  expect(await openings(fixture)).toEqual([]);
}, 60_000);

test("acp.systemPromptMeta: a create whose own options carry a bad value is refused with an error that names the provider and the option", async () => {
  const fixture = await createFixture();
  const running = await startDaemon(fixture, { options: SESSION_OPTIONS, loadSession: true }, true);
  onTestFinished(async () => {
    await running.client.close();
    await running.daemon.close();
  });

  await expect(
    running.client.createAgent({
      config: {
        provider: PROVIDER_ID,
        cwd: fixture.workspace,
        systemPrompt: "role one",
        providerOptions: { systemPromptMeta: "stub..role" },
      },
    }),
  ).rejects.toThrow(`ACP provider "${PROVIDER_ID}": option "systemPromptMeta" is not valid: `);
  // No agent's session opened: one would carry its prompt, which no probe gets.
  expect((await openings(fixture)).filter((request) => "_meta" in request.params)).toEqual([]);
}, 60_000);

test("acp.systemPromptOnLoad: a plugin that sees the seam asks for it in an agent's create, over the provider's options: that agent's prompt comes by session/load alone, at its create, at agent.reload's reload and after a restart", async () => {
  const fixture = await createFixture();
  const provider = { options: SESSION_OPTIONS, loadSession: true };
  const first = await startDaemon(fixture, provider, false);
  expect(await first.client.invokePluginRpc(PLUGIN_ID, "seams", {})).toContain(
    "acp.systemPromptOnLoad",
  );
  const agent = await first.client.createAgent({
    config: {
      provider: PROVIDER_ID,
      cwd: fixture.workspace,
      title: "Seat",
      systemPrompt: "role one",
    },
  });
  await first.client.sendMessage(agent.id, "hello");
  expect((await first.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  const [sessionId] = await promptedSessions(fixture);
  const own = async () =>
    (await openings(fixture))
      .filter((request) => (request.sessionId ?? request.params.sessionId) === sessionId)
      .map((request) => [request.method, request.params._meta]);
  const created = [
    ["session/new", undefined],
    ["session/load", metaFor("role one")],
  ];
  expect(await own()).toEqual(created);

  await expect(
    first.client.invokePluginRpc(PLUGIN_ID, "reload", {
      agentId: agent.id,
      systemPrompt: "role two",
    }),
  ).resolves.toEqual({ appliedTo: "live_session" });
  const reloaded = [...created, ["session/load", metaFor("role two")]];
  expect(await own()).toEqual(reloaded);
  await stopDaemon(first);

  const second = await startDaemon(fixture, provider, true);
  onTestFinished(async () => {
    await second.client.close();
    await second.daemon.close();
  });
  await second.client.sendMessage(agent.id, "after restart");
  expect((await second.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(await own()).toEqual([...reloaded, ["session/load", metaFor("role two")]]);
}, 90_000);
