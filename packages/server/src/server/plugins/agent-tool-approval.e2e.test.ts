import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { expect, onTestFinished, test, vi } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { CodexAppServerAgentClient } from "../agent/providers/codex-app-server-agent.js";
import type { AgentPermissionRequest } from "../agent/agent-sdk-types.js";

// A real Codex app-server against a stub Responses endpoint and a throwaway CODEX_HOME: no model spend.
function isCodexInstalled(): boolean {
  try {
    return execFileSync("which", ["codex"], { encoding: "utf8" }).trim().length > 0;
  } catch {
    return false;
  }
}

function pluginSource(callLog: string): string {
  return `
import { appendFileSync } from "node:fs";
import { z } from "zod";
import { defineAgentTool } from "@getpaseo/plugin/server";
const tool = (name, preapproved) => defineAgentTool({
  name, description: "Records a note", preapproved,
  input: z.object({ text: z.string() }),
  async execute(input) {
    appendFileSync(${JSON.stringify(callLog)}, name + "\\n");
    return { text: "noted" };
  },
});
export default function contribute(server) {
  server.addHook("agent.open.before", async ({ request }) => ({
    ...request,
    tools: [...request.tools, tool("plugin_note", true), tool("plugin_ask", undefined)],
  }));
  return () => {};
}
`;
}

const sse = (events: object[]) =>
  events
    .map(
      (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
const completed = (id: string) => ({
  type: "response.completed",
  response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
});

// The first request that lists `toolName` is answered with a call to it; every other with "done".
async function startStubModel(toolName: string): Promise<Server> {
  let called = false;
  let n = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      n += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as { tools?: unknown[] };
      const listing = (body.tools ?? []).find((tool) => JSON.stringify(tool).includes(toolName)) as
        | { type?: string; name: string; tools?: { name: string }[] }
        | undefined;
      res.setHeader("content-type", "text/event-stream");
      if (listing && !called) {
        called = true;
        const namespace = listing.type === "namespace" ? listing : null;
        const name = namespace
          ? namespace.tools!.find((tool) => tool.name.includes(toolName))!.name
          : listing.name;
        const item = {
          type: "function_call",
          call_id: "call-1",
          name,
          arguments: JSON.stringify({ text: "hello" }),
          ...(namespace ? { namespace: namespace.name } : {}),
        };
        res.end(
          sse([
            { type: "response.created", response: { id: "r1" } },
            { type: "response.output_item.done", item },
            completed("r1"),
          ]),
        );
        return;
      }
      const message = {
        type: "message",
        role: "assistant",
        id: `m${n}`,
        content: [{ type: "output_text", text: "done" }],
      };
      res.end(
        sse([
          { type: "response.created", response: { id: `r${n}` } },
          { type: "response.output_item.done", item: message },
          completed(`r${n}`),
        ]),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

// On Windows the Codex tree can still hold the folder after the daemon's close; rm retries with linear backoff, about 3 s of waits in all.
function removeThrowawayHome(directory: string) {
  return rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function runCodexTurnCalling(toolName: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-tool-approval-"));
  // After the assertions, so that a hold on the folder past the retries fails as its own error.
  onTestFinished(() => removeThrowawayHome(directory));
  const codexHome = path.join(directory, "codex-home");
  const callLog = path.join(directory, "calls.log");
  const model = await startStubModel(toolName);
  const port = (model.address() as { port: number }).port;
  await mkdir(codexHome);
  await writeFile(
    path.join(codexHome, "config.toml"),
    `model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`,
  );
  vi.stubEnv("CODEX_HOME", codexHome);
  const daemon = await createTestPaseoDaemon({
    daemonVersion: "0.14.0-beta.1",
    agentClients: { codex: new CodexAppServerAgentClient(pino({ level: "silent" })) },
    mcpEnabled: true,
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.14.0-beta.1",
  });
  try {
    await client.connect();
    await client.patchDaemonConfig({ pluginsEnabled: true });
    const pluginDirectory = path.join(directory, "approval-test");
    await mkdir(pluginDirectory);
    await writeFile(
      path.join(pluginDirectory, "paseo-plugin.json"),
      JSON.stringify({ id: "approval-test", requirements: { paseo: ">=0.14.0-beta.1" } }),
    );
    await writeFile(path.join(pluginDirectory, "index.server.ts"), pluginSource(callLog));
    await client.installDirectoryPlugin(pluginDirectory);

    const manager = daemon.daemon.agentManager;
    // The setup of a toolless Codex seat: Paseo's auto mode on a read-only sandbox.
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: directory,
        modeId: "auto",
        model: "mock-model",
        providerOptions: { sandbox_mode: "read-only", web_search: "disabled" },
      },
      undefined,
      {},
    );
    const asked: AgentPermissionRequest[] = [];
    const unsubscribe = manager.subscribe(
      (event) => {
        if (event.type !== "agent_stream" || event.event.type !== "permission_requested") return;
        asked.push(event.event.request);
        void manager.respondToPermission(agent.id, event.event.request.id, {
          behavior: "deny",
          message: "no",
        });
      },
      { agentId: agent.id, replayState: false },
    );
    await manager.runAgent(agent.id, "take a note");
    unsubscribe();
    await manager.closeAgent(agent.id);
    return {
      asked,
      calls: existsSync(callLog) ? readFileSync(callLog, "utf8").trim().split("\n") : [],
    };
  } finally {
    await client.close();
    await daemon.close();
    vi.unstubAllEnvs();
    model.close();
  }
}

test.runIf(isCodexInstalled())(
  "a plugin tool marked preapproved runs on Codex without an approval request",
  async () => {
    const { asked, calls } = await runCodexTurnCalling("plugin_note");
    expect(asked).toEqual([]);
    expect(calls).toEqual(["plugin_note"]);
  },
  90_000,
);

test.runIf(isCodexInstalled())(
  "a plugin tool not marked is still asked about on Codex",
  async () => {
    const { asked, calls } = await runCodexTurnCalling("plugin_ask");
    expect(asked.map((request) => request.title)).toEqual(["MCP approval: paseo"]);
    expect(calls).toEqual([]);
  },
  90_000,
);
