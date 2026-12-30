import * as fs from "node:fs/promises";
import * as path from "node:path";
import pino from "pino";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { AgentSession } from "../../agent-sdk-types.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeProviderOptions } from "./options.js";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";

// Claude Code settings a provider passes as inline JSON in `extraArgs.settings` reach the CLI as
// `--settings`, merged with what Paseo adds, beside the provider's other CLI arguments.

const flagSettings = {
  attribution: { commit: "", pr: "", sessionUrl: false },
  enabledPlugins: { "plugin-authoring@builtin": false, "room@inline": true },
};

let root: string;
let capturePath: string;
let binaryPath: string;

beforeEach(async () => {
  root = await createTempDir("paseo-claude-settings-route-", { cleanup: "manual" });
  capturePath = path.join(root, "argv.json");
  binaryPath = path.join(root, "capture.mjs");
  // A CLI fixture records the real SDK's arguments without making a model request.
  await fs.writeFile(
    binaryPath,
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify(process.argv.slice(2)));`,
  );
});

afterEach(async () => {
  await removeTempDir(root);
});

function providerOptions(): ClaudeProviderOptions {
  return {
    extraArgs: {
      settings: JSON.stringify(flagSettings),
      "plugin-dir": path.join(root, "plugins"),
      "setting-sources": "project,local",
    },
  };
}

/** The value after `flag` in the arguments the CLI was started with. */
async function argument(flag: string): Promise<string | undefined> {
  const argv: string[] = JSON.parse(await fs.readFile(capturePath, "utf8"));
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

/** Runs one turn until the fixture CLI has exited and the turn has ended, then closes the session. */
async function runTurn(session: AgentSession): Promise<void> {
  const ended = new Promise<void>((resolve) => {
    session.subscribe((event) => {
      if (event.type === "turn_completed" || event.type === "turn_failed") resolve();
    });
  });
  try {
    // A start that waits for the fixture's answer is refused, as the fixture exits without one.
    await session.startTurn("hello").catch((error: unknown) => {
      expect(error).toMatchObject({ message: "Query closed before response received" });
    });
    await ended;
  } finally {
    await session.close();
  }
}

function client(): ClaudeAgentClient {
  return new ClaudeAgentClient({
    logger: pino({ level: "silent" }),
    resolveBinary: async () => binaryPath,
  });
}

test.each([
  {
    name: "a model Paseo adds no settings for",
    model: "claude-haiku-4-5",
    options: {},
    added: {},
  },
  {
    name: "a fast-mode model, fast mode off",
    model: "claude-opus-5-5",
    options: {},
    added: { fastMode: false },
  },
  {
    name: "a fast-mode model, fast mode on",
    model: "claude-opus-5-5",
    options: { fast_mode: true },
    added: { fastMode: true },
  },
])("a new session on $name gets the settings with what Paseo adds", async (input) => {
  const session = await client().createSession({
    provider: "claude",
    cwd: root,
    model: input.model,
    providerOptions: { ...providerOptions(), ...input.options },
  });
  await runTurn(session);

  expect(JSON.parse((await argument("--settings"))!)).toEqual({ ...flagSettings, ...input.added });
  expect(await argument("--plugin-dir")).toBe(path.join(root, "plugins"));
});

test("a resumed session gets the settings", async () => {
  const session = await client().resumeSession(
    { provider: "claude", sessionId: "persisted-session", metadata: { cwd: root } },
    { cwd: root, model: "claude-haiku-4-5", providerOptions: providerOptions() },
  );
  await runTurn(session);

  expect(JSON.parse((await argument("--settings"))!)).toEqual(flagSettings);
  expect(await argument("--plugin-dir")).toBe(path.join(root, "plugins"));
});
