import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { BuiltinPluginLoader } from "./builtin/index.js";

const PLUGIN_ID = "acp-system-prompt";
const PROVIDER_ID = "agy-custom";

const PLUGIN_SOURCE = `import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const any = z.any();

export default function contribute(server) {
  server.handle(defineRpc({ name: "seams", input: any, output: any }), () => server.seams);
  server.handle(defineRpc({ name: "reload", input: any, output: any }), ({ agentId, systemPrompt }) =>
    server.paseo.agents.ref(agentId).reload({ systemPrompt }),
  );
  return () => undefined;
}
`;

// Keeps a session's prompts as agy 1.6.4 was seen to: the one session/new carried stays for good,
// and each session/load's replaces the last load's. It answers a prompt with those it holds. Its
// sessions are files, because a reload starts a new process.
const FAKE_AGY = `
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
if (process.argv.includes("--version")) {
  console.log("1.6.4");
  process.exit(0);
}
const file = (sessionId) => join(__dirname, sessionId + ".json");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const configOptions = [{
  id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default",
  options: [{ value: "default", name: "Default" }],
}];
const commands = (sessionId) =>
  update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] });
let opened = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const append = params?._meta?.antigravity?.systemPrompt?.append;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: 1,
      agentInfo: { name: "Antigravity ACP Server", version: "1.6.4" },
      agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } },
    } });
  } else if (method === "session/new") {
    const sessionId = "native-" + process.pid + "-" + ++opened;
    appendFileSync(join(__dirname, "requests.jsonl"), JSON.stringify({ method, sessionId, meta: params._meta }) + "\\n");
    writeFileSync(file(sessionId), JSON.stringify({ created: append }));
    send({ id, result: { sessionId, configOptions } });
    commands(sessionId);
  } else if (method === "session/load") {
    const { sessionId } = params;
    appendFileSync(join(__dirname, "requests.jsonl"), JSON.stringify({ method, sessionId, meta: params._meta }) + "\\n");
    const { created } = JSON.parse(readFileSync(file(sessionId), "utf8"));
    writeFileSync(file(sessionId), JSON.stringify({ created, loaded: append }));
    send({ id, result: { configOptions } });
    commands(sessionId);
  } else if (method === "session/prompt") {
    const { created, loaded } = JSON.parse(readFileSync(file(params.sessionId), "utf8"));
    const text = [created, loaded].filter(Boolean).join(" + ");
    update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    send({ id, result: { stopReason: "end_turn" } });
  } else if (method === "session/set_config_option") send({ id, result: { configOptions } });
  else if (id !== undefined) send({ id, result: {} });
});
`;

interface AgyRequest {
  method: string;
  sessionId: string;
  meta?: unknown;
}

function metaFor(prompt: string) {
  return { antigravity: { systemPrompt: { append: prompt } } };
}

async function startDaemon() {
  const root = await createTempDir("plugin-acp-system-prompt-");
  const plugin = path.join(root, "plugin");
  const workspace = path.join(root, "workspace");
  const agy = path.join(root, "agy.cjs");
  await mkdir(plugin, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(
    path.join(plugin, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(path.join(plugin, "index.server.ts"), PLUGIN_SOURCE);
  await writeFile(agy, FAKE_AGY);
  const command = [process.execPath, agy, "acp"];
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "work"),
    builtinPlugins: new BuiltinPluginLoader(undefined, ["antigravity-provider"]),
    providerOverrides: {
      // The base provider runs the fake too, so no test starts an agy installed on this machine.
      antigravity: { command },
      [PROVIDER_ID]: { extends: "antigravity", label: "Custom agy", command },
    },
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: plugin, enabled: true } },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  await expect
    .poll(
      async () => (await client.listPlugins()).find((entry) => entry.id === PLUGIN_ID)?.status,
      { timeout: 30_000 },
    )
    .toBe("running");
  const requests = async (): Promise<AgyRequest[]> =>
    (await readFile(path.join(root, "requests.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as AgyRequest);
  return { client, workspace, requests };
}

test("a plugin reads exactly the seams this build carries", async () => {
  const { client } = await startDaemon();

  expect(await client.invokePluginRpc(PLUGIN_ID, "seams", {})).toEqual([
    "turn.result",
    "agent.reload",
    "agent.deliver",
    "agent.hooks",
    "agent.backgroundHold",
    "tools.eager",
    "acp.pluginSystemPromptOnLoad",
  ]);
}, 60_000);

test("acp.pluginSystemPromptOnLoad: an agent on a provider that extends antigravity holds one system prompt, and a reload replaces it", async () => {
  const { client, workspace, requests } = await startDaemon();
  const agent = await client.createAgent({
    config: { provider: PROVIDER_ID, cwd: workspace, systemPrompt: "role one" },
  });
  const lastReply = async (prompt: string) => {
    await client.sendMessage(agent.id, prompt);
    expect((await client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
    const { entries } = await client.fetchAgentTimeline(agent.id, { projection: "projected" });
    return entries.map(({ item }) => item).findLast((item) => item.type === "assistant_message");
  };

  expect(await lastReply("before the reload")).toMatchObject({ text: "role one" });
  // A session without a load is a catalog probe's, which carries no prompt.
  const loaded = (await requests()).find(({ method }) => method === "session/load");
  const own = async () =>
    (await requests())
      .filter(({ sessionId }) => sessionId === loaded?.sessionId)
      .map(({ method, meta }) => ({ method, meta }));
  const created = [
    { method: "session/new", meta: undefined },
    { method: "session/load", meta: metaFor("role one") },
  ];
  expect(await own()).toEqual(created);

  await expect(
    client.invokePluginRpc(PLUGIN_ID, "reload", { agentId: agent.id, systemPrompt: "role two" }),
  ).resolves.toEqual({ appliedTo: "live_session" });
  expect(await own()).toEqual([...created, { method: "session/load", meta: metaFor("role two") }]);
  expect(await lastReply("after the reload")).toMatchObject({ text: "role two" });
}, 90_000);
