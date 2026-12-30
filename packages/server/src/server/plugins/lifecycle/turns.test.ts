import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { MAX_AGENT_QUERY_LIMIT, parseStoredAgentRecord } from "../../agent/agent-storage.js";
import { createRestartRecovery } from "../../agent/restart-recovery/index.js";
import { SYSTEM_PLUGIN_CALLER } from "../../authorization/index.js";
import { TestAgentStorage } from "../../test-utils/agent-storage.js";
import type { PluginLifecycle } from "./index.js";
import { emitInterruptedTurns } from "./turns.js";

const STARTED = "2026-06-01T12:00:00.000Z";

/** Records a stopped daemon left behind, taken through startup recovery as the next daemon does before its plugins start. */
async function recoveredStorage(records: Array<Record<string, unknown> & { id: string }>) {
  const root = createTempDirSync("interrupted-turns-");
  onTestFinished(() => removeTempDirSync(root));
  const storage = new TestAgentStorage(join(root, "agents"), createTestLogger());
  for (const record of records) {
    await storage.upsert(
      parseStoredAgentRecord({
        provider: "codex",
        cwd: root,
        createdAt: STARTED,
        updatedAt: STARTED,
        ...record,
      }),
    );
  }
  await createRestartRecovery({
    storage,
    settings: () => ({ enabled: false, prompt: "" }),
    eligible: async () => false,
    dispatch: async () => {},
    report: () => {},
  }).prepareStartup();
  return storage;
}

function recordingLifecycle() {
  const emitted: Array<{ name: string; event: unknown; context: unknown }> = [];
  const lifecycle: PluginLifecycle = {
    wait: async () => {},
    before: async (_name, request) => request,
    emit: (name, event, context) => {
      emitted.push({ name, event, context });
    },
  };
  return { emitted, lifecycle };
}

const turn = (turnId: string) => ({ activeTurn: { turnId, startedAt: STARTED } });

test("turn.result: a turn a stopped daemon left open is ended once as cut by the restart, on an archived agent too, on the daemon's own account", async () => {
  const storage = await recoveredStorage([
    { id: "active", lastStatus: "running", ...turn("turn-1") },
    // An archive is kept before the runtime closes, already at rest though its turn still runs.
    { id: "archived", lastStatus: "idle", archivedAt: STARTED, ...turn("turn-2") },
    { id: "archived-at-rest", lastStatus: "idle", archivedAt: STARTED },
  ]);
  const { emitted, lifecycle } = recordingLifecycle();
  const emit = () =>
    emitInterruptedTurns({ lifecycle, agentStorage: storage, isLive: () => false });

  await emit();
  const cut = (id: string, turnId: string) => ({
    name: "agent.turn.after",
    event: expect.objectContaining({
      agent: expect.objectContaining({ id }),
      turnId,
      turn: expect.objectContaining({ id: `${turnId}@${STARTED}`, startedAt: STARTED }),
      outcome: expect.objectContaining({ kind: "canceled", cause: "daemon_restarted" }),
    }),
    context: SYSTEM_PLUGIN_CALLER,
  });
  expect(emitted).toEqual([cut("active", "turn-1"), cut("archived", "turn-2")]);

  await emit();
  expect(emitted).toHaveLength(2);
});

test("turn.result: archived agents past the storage's one read are ended too", async () => {
  const ids = Array.from({ length: MAX_AGENT_QUERY_LIMIT + 1 }, (_, index) => `archived-${index}`);
  const storage = await recoveredStorage(
    ids.map((id) => ({ id, lastStatus: "idle", archivedAt: STARTED, ...turn(`turn-${id}`) })),
  );
  const { emitted, lifecycle } = recordingLifecycle();
  await emitInterruptedTurns({ lifecycle, agentStorage: storage, isLive: () => false });
  expect(emitted).toHaveLength(ids.length);
});

test("turn.result: an archive, a rename or a new turn written while interrupted turns are ended is kept", async () => {
  const storage = await recoveredStorage([
    { id: "first", lastStatus: "running", ...turn("turn-1") },
    { id: "changed", lastStatus: "running", title: "Before", ...turn("turn-2") },
    { id: "reopened", lastStatus: "running", ...turn("turn-3") },
  ]);
  const { emitted, lifecycle } = recordingLifecycle();
  const changed = await storage.get("changed");
  const reopened = await storage.get("reopened");
  const writes: Array<Promise<void>> = [];
  await emitInterruptedTurns({
    lifecycle: {
      ...lifecycle,
      emit: (...hook) => {
        // What a plugin's or client's request does to the other agents meanwhile.
        if (emitted.length === 0) {
          writes.push(
            storage.upsert({ ...changed!, title: "After", archivedAt: STARTED }),
            storage.upsert({ ...reopened!, ...turn("turn-4") }),
          );
        }
        lifecycle.emit(...hook);
      },
    },
    agentStorage: storage,
    isLive: () => false,
  });
  await Promise.all(writes);

  expect(emitted).toHaveLength(3);
  const kept = await storage.get("changed");
  expect(kept).toMatchObject({ title: "After", archivedAt: STARTED });
  expect(kept?.activeTurn).toBeUndefined();
  expect(await storage.get("reopened")).toMatchObject(turn("turn-4"));
});
