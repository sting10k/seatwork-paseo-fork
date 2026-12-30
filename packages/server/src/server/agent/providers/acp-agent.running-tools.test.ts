import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import type { AgentStreamEvent } from "../agent-sdk-types.js";
import { ACPAgentSession } from "./acp-agent.js";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";

const STUB = fileURLToPath(new URL("./test-utils/fake-acp-session-agent.mjs", import.meta.url));

test("agent.backgroundHold on ACP: a hung turn retired after its cancel leaves no earlier turn's call counted against the dead process", async () => {
  const dir = await createTempDir("paseo-acp-held-retire-", { cleanup: "manual" });
  const log = path.join(dir, "requests.jsonl");
  const scenario = {
    log,
    ignoreCancels: true,
    prompts: { work: { frames: ["tool:build:in_progress"] } },
  };
  const session = new ACPAgentSession(
    { provider: "stub-acp", cwd: dir, providerOptions: { holdRunningTools: true } },
    {
      provider: "stub-acp",
      logger: createTestLogger(),
      defaultCommand: [process.execPath, STUB, JSON.stringify(scenario)],
      defaultModes: [],
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      interruptGraceMs: 100,
      interruptKillGraceMs: 100,
    },
  );
  const events: AgentStreamEvent[] = [];
  const pendingAtEnd: boolean[] = [];
  session.subscribe((event) => {
    events.push(event);
    if (event.type === "turn_canceled") pendingAtEnd.push(session.hasPendingBackgroundWork());
  });

  try {
    await session.initializeNewSession();
    await session.run("work");
    expect(session.hasPendingBackgroundWork()).toBe(true);

    const { turnId } = await session.startTurn("hold");
    await vi.waitFor(async () => expect(await readFile(log, "utf8")).toContain('"text":"hold"'));
    await session.interrupt();

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "turn_canceled",
        turnId,
        reason: "Interrupted after cancel timeout",
      }),
    );
    expect(pendingAtEnd).toEqual([false]);
    expect(session.hasPendingBackgroundWork()).toBe(false);
  } finally {
    await session.close();
    await removeTempDir(dir);
  }
});
