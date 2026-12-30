import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { buildProviderRegistry } from "../provider-registry.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";

const STUB = fileURLToPath(new URL("./test-utils/fake-acp-session-agent.mjs", import.meta.url));
const OPTIONS = { systemPromptMeta: "stub.role" };

let dir: string;
let log: string;

beforeEach(async () => {
  dir = await createTempDir("acp-session-options-", { cleanup: "manual" });
  log = path.join(dir, "requests.jsonl");
});

afterEach(async () => {
  await removeTempDir(dir);
});

function stubCommand(scenario: Record<string, unknown> = {}): [string, ...string[]] {
  return [process.execPath, STUB, JSON.stringify({ log, loadSession: true, ...scenario })];
}

function configuredClient(scenario: Record<string, unknown> = {}) {
  const logger = createTestLogger();
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      stub: { extends: "acp", label: "Stub", command: stubCommand(scenario), options: OPTIONS },
    },
  });
  return registry.stub.createClient(logger);
}

async function openings(): Promise<Array<{ method: string; params: { _meta?: unknown } }>> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line))
    .filter((request) => request.method !== "session/prompt");
}

test("acp.systemPromptMeta: the daemon's appended prompt follows the agent's own at the named path, a blank line between", async () => {
  const session = await configuredClient().createSession({
    provider: "stub",
    cwd: dir,
    systemPrompt: "the role",
    daemonAppendSystemPrompt: "the daemon's addition",
  });
  await session.close();

  expect(await openings()).toEqual([
    {
      method: "session/new",
      params: expect.objectContaining({
        _meta: { stub: { role: "the role\n\nthe daemon's addition" } },
      }),
      sessionId: expect.any(String),
    },
  ]);
});

test("acp.systemPromptMeta: the daemon's appended prompt follows the agent's own on session/load and session/resume too", async () => {
  const prompts = {
    systemPrompt: "the role",
    daemonAppendSystemPrompt: "the daemon's addition",
  };
  const created = await configuredClient().createSession({
    provider: "stub",
    cwd: dir,
    ...prompts,
  });
  const handle = created.describePersistence()!;
  await created.close();
  for (const loadSession of [true, false]) {
    const resumed = await configuredClient({ loadSession }).resumeSession(handle, {
      provider: "stub",
      cwd: dir,
      ...prompts,
    });
    await resumed.close();
  }

  const reopened = (await openings()).filter((request) => request.method !== "session/new");
  expect(reopened).toEqual([
    expect.objectContaining({ method: "session/load" }),
    expect.objectContaining({ method: "session/resume" }),
  ]);
  for (const request of reopened) {
    expect(request.params._meta).toEqual({
      stub: { role: "the role\n\nthe daemon's addition" },
    });
  }
});

/** Opens an agent's session on a provider whose options are `options`. */
function createOn(options: Record<string, unknown>) {
  const logger = createTestLogger();
  const registry = buildProviderRegistry(logger, {
    providerOverrides: {
      stub: { extends: "acp", label: "Stub", command: stubCommand(), options },
    },
  });
  return registry.stub.createClient(logger).createSession({ provider: "stub", cwd: dir });
}

test("acp.systemPromptMeta: a provider whose systemPromptMeta is not a dotted path of keys opens no session", async () => {
  await expect(createOn({ systemPromptMeta: "stub..role" })).rejects.toThrow();
  expect(await openings()).toEqual([]);
});
