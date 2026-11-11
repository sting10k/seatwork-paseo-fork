import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";

// What a Codex agent's first model call offers, from a real Codex app-server against a stub
// Responses endpoint and a throwaway CODEX_HOME: no model spend. Both models are code mode.
const CODE_MODE_MODELS = ["gpt-5.6-luna", "gpt-6.1-sol"];
const GOAL_TOOLS = new Set(["create_goal", "get_goal", "update_goal"]);

function isCodexInstalled(): boolean {
  try {
    return execFileSync("which", ["codex"], { encoding: "utf8" }).trim().length > 0;
  } catch {
    return false;
  }
}

function pluginSource(alwaysLoad: boolean, callLog: string): string {
  return `
import { appendFileSync } from "node:fs";
import { z } from "zod";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
const tool = defineAgentTool({
  name: "plugin_note", description: "Records a note", alwaysLoad: ${alwaysLoad}, preapproved: true,
  input: z.object({ text: z.string() }),
  async execute() {
    appendFileSync(${JSON.stringify(callLog)}, "plugin_note\\n");
    return { text: "noted" };
  },
});
export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, tool],
  }));
  return () => {};
}
`;
}

interface OfferedTools {
  /** Tools the call lists itself, a namespace's as `<namespace>.<tool>` (code mode's own is `functions`). */
  direct: string[];
  /** Tools code mode's `exec` lists in its description. */
  nested: string[];
}

interface ModelRequest {
  tools?: unknown[];
  input?: { type?: string; tools?: unknown[] }[];
}

// Codex lists tools on the request itself or, as it does here, in an `additional_tools` input item.
function listedTools(body: ModelRequest): unknown[] {
  const items = Array.isArray(body.input) ? body.input : [];
  return [
    ...(body.tools ?? []),
    ...items
      .filter((item) => item?.type === "additional_tools")
      .flatMap((item) => item.tools ?? []),
  ];
}

interface Listed {
  type?: string;
  name?: string;
  description?: string;
  tools?: Listed[];
}

function offeredTools(body: ModelRequest): OfferedTools {
  const direct: string[] = [];
  const nested: string[] = [];
  for (const tool of listedTools(body) as Listed[]) {
    const tools = tool.type === "namespace" ? (tool.tools ?? []) : [tool];
    for (const inner of tools) {
      const name = inner.name ?? inner.type ?? "";
      direct.push(tool.type === "namespace" ? `${tool.name}.${name}` : name);
      if (name === "exec" && inner.description) {
        for (const match of inner.description.matchAll(/^### `([^`]+)`/gm)) nested.push(match[1]!);
      }
    }
  }
  return { direct, nested };
}

// Keeps the first request that offers tools. It is answered with a call to the plugin's tool where
// that request lists it directly; every other request with "done".
async function startStubModel(): Promise<{
  server: Server;
  first: () => OfferedTools | null;
}> {
  let first: OfferedTools | null = null;
  let n = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      n += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as ModelRequest;
      const events: object[] = [{ type: "response.created", response: { id: `r${n}` } }];
      if (!first && listedTools(body).length > 0) {
        first = offeredTools(body);
        if (first.direct.includes("mcp__paseo.plugin_note")) {
          const call = {
            type: "function_call",
            call_id: "call-1",
            name: "plugin_note",
            namespace: "mcp__paseo",
            arguments: JSON.stringify({ text: "hello" }),
          };
          events.push({ type: "response.output_item.done", item: call });
        }
      }
      const message = {
        type: "message",
        role: "assistant",
        id: `m${n}`,
        content: [{ type: "output_text", text: "done" }],
      };
      if (events.length === 1) events.push({ type: "response.output_item.done", item: message });
      events.push({
        type: "response.completed",
        response: {
          id: `r${n}`,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
      });
      res.setHeader("content-type", "text/event-stream");
      res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, first: () => first };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  vi.unstubAllEnvs();
});

async function firstCallOffers(input: {
  model: string;
  providerOptions?: ProviderOptions;
  plugin?: { alwaysLoad: boolean };
}): Promise<OfferedTools & { calls: string[] }> {
  const directory = await createTempDir("paseo-codex-offered-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(directory));
  const codexHome = path.join(directory, "codex-home");
  const callLog = path.join(directory, "calls.log");
  const stub = await startStubModel();
  cleanups.push(async () => void stub.server.close());
  const port = (stub.server.address() as { port: number }).port;
  await mkdir(codexHome);
  await writeFile(
    path.join(codexHome, "config.toml"),
    `model_provider = "mock"\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
  );
  vi.stubEnv("CODEX_HOME", codexHome);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.14.0-beta.1",
    agentClients: {
      codex: new CodexAppServerAgentClient(pino({ level: "silent" })),
    },
    mcpEnabled: true,
  });
  cleanups.push(() => daemon.close());
  if (input.plugin) {
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.14.0-beta.1",
    });
    await client.connect();
    cleanups.push(() => client.close());
    await client.patchDaemonConfig({ pluginsEnabled: true });
    const pluginDirectory = path.join(directory, "offered-test");
    await mkdir(pluginDirectory);
    await writeFile(
      path.join(pluginDirectory, "paseo-plugin.json"),
      JSON.stringify({
        id: "offered-test",
        requirements: { paseo: ">=0.14.0-beta.1" },
      }),
    );
    await writeFile(
      path.join(pluginDirectory, "index.server.ts"),
      pluginSource(input.plugin.alwaysLoad, callLog),
    );
    await client.installDirectoryPlugin(pluginDirectory);
  }
  const manager = daemon.daemon.agentManager;
  const agent = await manager.createAgent(
    {
      provider: "codex",
      cwd: directory,
      modeId: "auto",
      model: input.model,
      ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    },
    undefined,
    {},
  );
  await manager.runAgent(agent.id, "say hi");
  await manager.closeAgent(agent.id);
  const offered = stub.first();
  if (!offered) throw new Error("Codex made no model call that offers tools");
  const calls = existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [];
  return { ...offered, calls };
}

const all = (offered: OfferedTools) => [...offered.direct, ...offered.nested];

test.runIf(isCodexInstalled()).each(CODE_MODE_MODELS)(
  "a Codex provider whose options keep goals off offers no goal tool on %s",
  async (model) => {
    const offered = await firstCallOffers({
      model,
      providerOptions: { features: { goals: false } },
    });
    expect(offered.direct).toContain("functions.exec");
    expect(all(offered).filter((name) => GOAL_TOOLS.has(name))).toEqual([]);
  },
  90_000,
);

test.runIf(isCodexInstalled()).each(CODE_MODE_MODELS)(
  "a plugin tool marked alwaysLoad is offered up front on Codex's %s, outside code mode's deferred tools, and its call reaches the plugin",
  async (model) => {
    const offered = await firstCallOffers({
      model,
      plugin: { alwaysLoad: true },
    });
    expect(offered.direct).toContain("functions.exec");
    expect(offered.direct).toContain("mcp__paseo.plugin_note");
    expect(offered.calls).toEqual(["plugin_note"]);
  },
  90_000,
);

test.runIf(isCodexInstalled())(
  "a plugin tool not marked alwaysLoad stays among code mode's deferred tools on Codex",
  async () => {
    const offered = await firstCallOffers({
      model: CODE_MODE_MODELS[1]!,
      plugin: { alwaysLoad: false },
    });
    expect(offered.direct).toContain("functions.exec");
    expect(all(offered).filter((name) => name.includes("plugin_note"))).toEqual([]);
  },
  90_000,
);
