import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import { AgentTurnStartCanceledError, type AgentPromptInput } from "../agent/agent-sdk-types.js";
import { CodexAppServerAgentSession } from "../agent/providers/codex-app-server-agent.js";
import { createFakeCodexAppServer } from "../agent/providers/codex/test-utils/fake-app-server.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { PLUGIN_DELIVERY_LIMITS } from "../agent/plugin-delivery/index.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

const PLUGIN_ID = "delivery";
/** A plugin's text as an agent must read it: markup, quotes and a shell command, unescaped. */
const MAIL = `<mail id="41" from='Lead'>\nRun \`npm test && git push\` once A & B agree; 2 < 3.\n</mail>`;
/** The characters one delivery may hold, and the waiting texts one turn carries, as a plugin relies on them. */
const DELIVERY_TEXT_CHARS = 64_000;

async function temporaryDirectory(prefix: string): Promise<string> {
  return createTempDir(prefix);
}

async function writeDeliveryPlugin(directory: string): Promise<void> {
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { defineRpc } from "@getpaseo/plugin";
import { type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const deliver = defineRpc({
  name: "deliver",
  input: z.object({
    agentId: z.string(),
    text: z.string(),
    when: z.enum(["idle", "now"]),
    messageId: z.string().optional(),
  }),
  output: z.unknown(),
});

export default function contribute(server: PluginServerContext) {
  server.handle(deliver, async ({ agentId, text, ...options }, { paseo }) => {
    try {
      return await paseo.agents.ref(agentId).deliver(text, options);
    } catch (error) {
      return { refused: error instanceof Error && "code" in error ? error.code : String(error) };
    }
  });
  return () => undefined;
}`,
  );
}

function promptText(prompt: AgentPromptInput): string {
  if (typeof prompt === "string") return prompt;
  return prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** A daemon whose fake provider records every prompt that starts a turn; "HOLD" turns wait for release, and a "SLOW" turn starts only at its release, or never when it is interrupted first; `slowStartBegins` resolves when the first "SLOW" start begins. */
async function startRoom(
  options: {
    paseoHomeRoot?: string;
    plugins?: NonNullable<Parameters<typeof createTestPaseoDaemon>[0]>["plugins"];
    steers?: string[];
    refusesInterrupt?: () => boolean;
  } = {},
) {
  const prompts: string[] = [];
  let release = () => {};
  let held: Promise<void> = Promise.resolve();
  let releaseSlowStart!: () => void;
  const slowStart = new Promise<void>((resolve) => {
    releaseSlowStart = resolve;
  });
  const slowStarting: string[] = [];
  let slowStartBegan!: () => void;
  const slowStartBegins = new Promise<void>((resolve) => {
    slowStartBegan = resolve;
  });
  let cutSlowStart: ((error: AgentTurnStartCanceledError) => void) | null = null;
  const daemon = await createTestPaseoDaemon({
    ...(options.paseoHomeRoot ? { paseoHomeRoot: options.paseoHomeRoot, cleanup: false } : {}),
    ...(options.plugins ? { pluginsEnabled: true, plugins: options.plugins } : {}),
    agentClients: createTestAgentClients({
      beforeStartTurn: async (prompt) => {
        if (!promptText(prompt).includes("SLOW")) return;
        slowStarting.push(promptText(prompt));
        slowStartBegan();
        await new Promise<void>((resolve, reject) => {
          cutSlowStart = reject;
          void slowStart.then(resolve);
        });
      },
      onStartTurn: (prompt) => {
        const text = promptText(prompt);
        if (text.includes("HOLD")) {
          held = new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        prompts.push(text);
      },
      beforeTurnComplete: (prompt) =>
        promptText(prompt).includes("HOLD") ? held : Promise.resolve(),
      onInterrupt: () => {
        if (options.refusesInterrupt?.()) throw new Error("The stop did not settle");
        cutSlowStart?.(new AgentTurnStartCanceledError());
        cutSlowStart = null;
        if (options.steers || options.refusesInterrupt) release();
      },
      ...(options.steers
        ? {
            steerActiveTurn: async (prompt: AgentPromptInput) => {
              options.steers!.push(promptText(prompt));
              return { status: "accepted" as const };
            },
          }
        : {}),
    }),
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: resolveDaemonVersion(import.meta.url),
  });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  return {
    daemon,
    client,
    prompts,
    slowStarting,
    slowStartBegins,
    releaseSlowStart,
    releaseHeldTurn() {
      release();
    },
    deliver(input: { agentId: string; text: string; when: "idle" | "now"; messageId?: string }) {
      return client.invokePluginRpc(PLUGIN_ID, "deliver", input);
    },
    async close() {
      await client.close().catch(() => undefined);
      await daemon.close();
    },
  };
}

async function installPlugin(client: DaemonClient): Promise<void> {
  const directory = await temporaryDirectory("paseo-delivery-plugin-");
  await writeDeliveryPlugin(directory);
  await client.patchDaemonConfig({ pluginsEnabled: true });
  await expect(client.installDirectoryPlugin(directory)).resolves.toMatchObject({
    id: PLUGIN_ID,
    status: "running",
  });
}

async function createIdleAgent(
  daemon: TestPaseoDaemon,
  client: DaemonClient,
  modeId = "bypassPermissions",
): Promise<string> {
  const agent = await client.createAgent({
    provider: "claude",
    cwd: daemon.workDir,
    title: "Delivery target",
    modeId,
  });
  return agent.id;
}

function lifecycleOf(daemon: TestPaseoDaemon, agentId: string): string | undefined {
  return daemon.daemon.agentManager.getAgent(agentId)?.lifecycle;
}

test("an idle delivery waits out a running turn without steering, then starts its own turn from the plugin", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");

    await expect(room.deliver({ agentId, text: MAIL, when: "idle" })).resolves.toEqual({
      messageId: expect.any(String),
      status: "queued",
    });
    // A steer would reach the provider as a prompt inside the running turn.
    expect(room.prompts).toEqual(["HOLD this turn"]);

    room.releaseHeldTurn();
    await expect.poll(() => room.prompts.length, { timeout: 10_000 }).toBe(2);
    expect(room.prompts[1]).toBe(MAIL);

    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    await expect(room.deliver({ agentId, text: "At rest", when: "idle" })).resolves.toMatchObject({
      status: "dispatched",
    });
    expect(room.prompts[2]).toBe("At rest");
    // The app shows a delivery as the user message an upstream plugin send makes.
    const timeline = await room.client.fetchAgentTimeline(agentId, { projection: "projected" });
    expect(timeline.entries.map((entry) => entry.item)).toContainEqual(
      expect.objectContaining({ type: "user_message", text: MAIL }),
    );
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("a now delivery interrupts a turn that waits on a permission", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client, "default");
    await room.client.sendMessage(agentId, "Run rm -f permission.txt");
    await expect
      .poll(() => room.daemon.daemon.agentManager.getAgent(agentId)?.pendingPermissions.size, {
        timeout: 10_000,
      })
      .toBe(1);

    await expect(room.deliver({ agentId, text: MAIL, when: "now" })).resolves.toMatchObject({
      status: "dispatched",
    });
    expect(room.prompts).toEqual(["Run rm -f permission.txt", MAIL]);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("a now delivery cuts a running turn whose provider takes steers, and starts its own turn", async () => {
  const steers: string[] = [];
  const room = await startRoom({ steers });
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");

    await expect(room.deliver({ agentId, text: MAIL, when: "now" })).resolves.toMatchObject({
      status: "dispatched",
    });
    expect(room.prompts).toEqual(["HOLD this turn", MAIL]);
    expect(steers).toEqual([]);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("a now delivery reaches the agent bare and before an outside agent's waiting message, which follows in a turn of its own", async () => {
  const steers: string[] = [];
  const room = await startRoom({ steers });
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    const sender = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");
    await expect(
      room.client.sendMessage(agentId, "A note from another agent", {
        sourceAgentId: sender,
        activeTurnBehavior: "queue",
      }),
    ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });

    await expect(room.deliver({ agentId, text: MAIL, when: "now" })).resolves.toMatchObject({
      status: "dispatched",
    });
    await expect.poll(() => room.prompts.length, { timeout: 10_000 }).toBe(3);
    expect(room.prompts[1]).toBe(MAIL);
    expect(room.prompts[2]).toContain("A note from another agent");
    expect(room.prompts[2]).not.toContain("npm test");
    expect(steers).toEqual([]);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("a now delivery whose own turn is cut before it starts is refused, and its repeat under the same id reaches the agent once", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    const stop = { agentId, text: "SLOW STOP", when: "now", messageId: "stop-8" } as const;

    const cut = room.deliver(stop);
    await room.slowStartBegins;
    expect(room.slowStarting).toEqual(["SLOW STOP"]);
    await room.client.cancelAgent(agentId);
    // An error that is no refusal: the plugin may send it again.
    await expect(cut).resolves.toEqual({ refused: null });
    room.releaseSlowStart();
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    expect(room.prompts).toEqual([]);

    await expect(room.deliver(stop)).resolves.toEqual({
      messageId: "stop-8",
      status: "dispatched",
    });
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    await expect(room.deliver(stop)).resolves.toEqual({
      messageId: "stop-8",
      status: "dispatched",
    });
    expect(room.prompts).toEqual(["SLOW STOP"]);
  } finally {
    room.releaseSlowStart();
    await room.close();
  }
}, 60_000);

test("a now delivery whose interrupt the provider does not settle is refused and leaves the turn running, and its repeat under the same id cuts that turn once", async () => {
  let refuses = true;
  const room = await startRoom({ refusesInterrupt: () => refuses });
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => room.prompts, { timeout: 10_000 }).toEqual(["HOLD this turn"]);
    const stop = { agentId, text: "STOP", when: "now", messageId: "stop-9" } as const;

    await expect(room.deliver(stop)).resolves.toEqual({ refused: null });
    expect(room.prompts).toEqual(["HOLD this turn"]);
    expect(lifecycleOf(room.daemon, agentId)).toBe("running");

    refuses = false;
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await expect(room.deliver(stop)).resolves.toEqual({
        messageId: "stop-9",
        status: "dispatched",
      });
    }
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    expect(room.prompts).toEqual(["HOLD this turn", "STOP"]);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("an idle delivery whose own turn is cut before it starts stays waiting, and reaches the agent after a restart", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-home-");
  const first = await startRoom({ paseoHomeRoot });
  const mail = { text: "SLOW mail", when: "idle", messageId: "mail-9" } as const;
  let agentId: string;
  try {
    await installPlugin(first.client);
    agentId = await createIdleAgent(first.daemon, first.client);
    await first.client.sendMessage(agentId, "HOLD this turn");
    await expect
      .poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 })
      .toBe("running");
    await expect(first.deliver({ agentId, ...mail })).resolves.toMatchObject({ status: "queued" });

    first.releaseHeldTurn();
    await first.slowStartBegins;
    expect(first.slowStarting).toEqual(["SLOW mail"]);
    await first.client.cancelAgent(agentId);
    await expect.poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    expect(first.prompts).toEqual(["HOLD this turn"]);
    await expect(first.deliver({ agentId, ...mail })).resolves.toEqual({
      messageId: "mail-9",
      status: "queued",
    });
  } finally {
    first.releaseSlowStart();
    await first.close();
  }

  const second = await startRoom({ paseoHomeRoot });
  try {
    second.releaseSlowStart();
    await expect.poll(() => second.prompts, { timeout: 15_000 }).toEqual(["SLOW mail"]);
  } finally {
    await second.close();
  }
}, 90_000);

test("an idle delivery reaches the agent bare while an outside agent's message waits held by a person's Stop", async () => {
  const room = await startRoom({ steers: [] });
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    const sender = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");
    await expect(
      room.client.sendMessage(agentId, "A note from another agent", {
        sourceAgentId: sender,
        activeTurnBehavior: "queue",
      }),
    ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    await room.client.cancelAgent(agentId);
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");

    await expect(room.deliver({ agentId, text: MAIL, when: "idle" })).resolves.toMatchObject({
      status: "dispatched",
    });
    expect(room.prompts).toEqual(["HOLD this turn", MAIL]);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("an archived agent's waiting delivery never reaches a turn", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");
    await expect(room.deliver({ agentId, text: "Archived", when: "idle" })).resolves.toMatchObject({
      status: "queued",
    });
    await room.client.archiveAgent(agentId);
    room.releaseHeldTurn();
    await expect(room.deliver({ agentId, text: "Too late", when: "idle" })).resolves.toEqual({
      refused: "agent_archived",
    });
    // Any message unarchives an agent; the delivery was dropped with the archive, so the next
    // delivery's turn carries no text that waited from before it.
    await room.client.sendMessage(agentId, "Back again");
    await expect.poll(() => room.prompts.length, { timeout: 10_000 }).toBe(2);
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    await expect(room.deliver({ agentId, text: "After", when: "idle" })).resolves.toMatchObject({
      status: "dispatched",
    });
    expect(room.prompts.slice(0, 2)).toEqual(["HOLD this turn", "Back again"]);
    expect(room.prompts.slice(2)).toEqual(["After"]);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("a delivery to an agent the daemon does not know, or to an internal one, is refused and starts no turn", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    await expect(
      room.deliver({ agentId: "no-such-agent", text: "Lost", when: "now" }),
    ).resolves.toEqual({ refused: "agent_not_found" });
    // Paseo's own helpers, such as its branch-name generator, run as internal agents.
    const internal = await room.daemon.daemon.agentManager.createAgent(
      { provider: "claude", cwd: room.daemon.workDir, internal: true },
      undefined,
      { workspaceId: undefined },
    );
    await expect(
      room.deliver({ agentId: internal.id, text: "Hidden", when: "now" }),
    ).resolves.toEqual({ refused: "agent_internal" });
    expect(room.prompts).toEqual([]);
  } finally {
    await room.close();
  }
}, 60_000);

test("an agent's waiting queue is bounded", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");
    for (let index = 0; index < PLUGIN_DELIVERY_LIMITS.perAgent; index += 1) {
      await expect(
        room.deliver({ agentId, text: `Mail ${index}`, when: "idle" }),
      ).resolves.toMatchObject({ status: "queued" });
    }
    await expect(room.deliver({ agentId, text: "One more", when: "idle" })).resolves.toEqual({
      refused: "queue_full",
    });
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 120_000);

test("a delivery of exactly 64,000 characters reaches the agent whole, and one character more is refused", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    const whole = "a".repeat(DELIVERY_TEXT_CHARS);

    await expect(room.deliver({ agentId, text: whole, when: "idle" })).resolves.toMatchObject({
      status: "dispatched",
    });
    await expect.poll(() => room.prompts.length, { timeout: 10_000 }).toBe(1);
    expect(room.prompts[0]).toBe(whole);
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("idle");

    for (const when of ["idle", "now"] as const) {
      await expect(
        room.deliver({ agentId, text: "a".repeat(DELIVERY_TEXT_CHARS + 1), when }),
      ).resolves.toEqual({ refused: "text_too_long" });
    }
    expect(room.prompts).toHaveLength(1);
  } finally {
    await room.close();
  }
}, 60_000);

test("waiting texts of 64,000 characters in all go in one turn, and the next text waits for the turn after", async () => {
  const room = await startRoom();
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");

    const quarters = ["b", "c", "d", "e"].map((letter) => letter.repeat(DELIVERY_TEXT_CHARS / 4));
    for (const text of [...quarters, "f"]) {
      await expect(room.deliver({ agentId, text, when: "idle" })).resolves.toMatchObject({
        status: "queued",
      });
    }

    room.releaseHeldTurn();
    await expect.poll(() => room.prompts.length, { timeout: 10_000 }).toBe(3);
    expect(room.prompts[1]).toBe(quarters.join("\n\n"));
    expect(room.prompts[2]).toBe("f");
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("an idle delivery queued before a daemon restart reaches the agent after it", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-home-");
  const first = await startRoom({ paseoHomeRoot });
  let agentId: string;
  try {
    await installPlugin(first.client);
    agentId = await createIdleAgent(first.daemon, first.client);
    await first.client.sendMessage(agentId, "HOLD this turn");
    await expect
      .poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 })
      .toBe("running");
    await expect(first.deliver({ agentId, text: "Survives", when: "idle" })).resolves.toMatchObject(
      {
        status: "queued",
      },
    );
  } finally {
    await first.close();
    first.releaseHeldTurn();
  }
  // The first daemon stopped with the delivery still waiting: it reached no turn there.
  expect(first.prompts).toEqual(["HOLD this turn"]);
  const second = await startRoom({ paseoHomeRoot });
  try {
    await expect.poll(() => second.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(second.prompts).toEqual(["Survives"]);
  } finally {
    await second.close();
  }
}, 90_000);

test("an agent archived while the daemon starts keeps another agent's waiting delivery, and its own is dropped", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-startup-archive-");
  const first = await startRoom({ paseoHomeRoot });
  let kept: string;
  let retired: string;
  try {
    await installPlugin(first.client);
    kept = await createIdleAgent(first.daemon, first.client);
    retired = await createIdleAgent(first.daemon, first.client);
    for (const agentId of [kept, retired]) {
      await first.client.sendMessage(agentId, "HOLD this turn");
      await expect
        .poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 })
        .toBe("running");
      await expect(
        first.deliver({ agentId, text: `Waits for ${agentId}`, when: "idle" }),
      ).resolves.toMatchObject({ status: "queued" });
    }
  } finally {
    await first.close();
    first.releaseHeldTurn();
  }

  // A plugin archives the agent as it starts, before the daemon restores its deliveries.
  const archiver = await temporaryDirectory("paseo-startup-archiver-");
  await writeFile(
    path.join(archiver, "paseo-plugin.json"),
    JSON.stringify({ id: "startup-archiver", requirements: { paseo: ">=0.8.0" } }),
  );
  await writeFile(
    path.join(archiver, "index.server.ts"),
    `export default async function contribute(server) {
  await server.paseo.agents.ref("${retired}").archive();
  return () => undefined;
}`,
  );
  const second = await startRoom({
    paseoHomeRoot,
    plugins: { "startup-archiver": { source: "directory", path: archiver, enabled: true } },
  });
  try {
    expect((await second.daemon.daemon.agentStorage.get(retired))?.archivedAt).toBeTruthy();
    await expect.poll(() => second.prompts, { timeout: 15_000 }).toEqual([`Waits for ${kept}`]);
    await expect
      .poll(() => readFile(path.join(paseoHomeRoot, ".paseo", "plugin-deliveries.json"), "utf8"), {
        timeout: 15_000,
      })
      .not.toContain(retired);
  } finally {
    await second.close();
  }
}, 90_000);

test("Codex loads a skill from chat but reads the same mention literally in restored and immediate plugin mail", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-skill-");
  const text = "Quote /marker-skill in the notes.";
  const first = await startRoom({ paseoHomeRoot });
  let agentId: string;
  try {
    await installPlugin(first.client);
    const agent = await first.client.createAgent({ provider: "codex", cwd: paseoHomeRoot });
    agentId = agent.id;
    await first.client.sendMessage(agentId, "HOLD");
    await expect.poll(() => first.prompts, { timeout: 10_000 }).toContain("HOLD");
    await expect(first.deliver({ agentId, text, when: "idle" })).resolves.toMatchObject({
      status: "queued",
    });
  } finally {
    await first.close();
    first.releaseHeldTurn();
  }

  const skill = {
    name: "marker-skill",
    description: "Fixture skill",
    path: path.join(paseoHomeRoot, "SKILL.md"),
  };
  const app = createFakeCodexAppServer({
    "skills/list": () => ({ data: [{ cwd: paseoHomeRoot, skills: [skill], errors: [] }] }),
  });
  const codex = createTestAgentClient("codex");
  codex.resumeSession = async (handle, overrides) =>
    new CodexAppServerAgentSession(
      { provider: "codex", cwd: paseoHomeRoot, ...overrides },
      handle,
      createTestLogger(),
      async () => app.child,
    );
  const second = await createTestPaseoDaemon({
    paseoHomeRoot,
    cleanup: false,
    agentClients: { ...createTestAgentClients(), codex },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${second.port}/ws` });
  const starts = () => app.requests().filter((request) => request.method === "turn/start");
  const literal = [{ type: "text", text, text_elements: [] }];
  const finishTurn = (turnId: string) => {
    const params = starts().at(-1)?.params as { threadId: string };
    app.startsTurn({ threadId: params.threadId, turnId });
    app.completeTurn({ threadId: params.threadId, turnId });
  };
  try {
    await client.connect();
    await expect.poll(() => starts().length, { timeout: 15_000 }).toBe(1);
    expect(starts()[0]?.params).toMatchObject({ input: literal });
    finishTurn("restored-mail");
    await expect.poll(() => lifecycleOf(second, agentId), { timeout: 10_000 }).toBe("idle");
    await client.sendMessage(agentId, text);
    await expect.poll(() => starts().length, { timeout: 10_000 }).toBe(2);
    expect(starts()[1]?.params).toMatchObject({
      input: [
        { type: "skill", name: skill.name, path: skill.path },
        { type: "text", text: "Quote $marker-skill in the notes." },
      ],
    });
    finishTurn("human");
    await expect.poll(() => lifecycleOf(second, agentId), { timeout: 10_000 }).toBe("idle");
    await installPlugin(client);
    await client.invokePluginRpc(PLUGIN_ID, "deliver", { agentId, text, when: "now" });
    await expect.poll(() => starts().length, { timeout: 10_000 }).toBe(3);
    expect(starts()[2]?.params).toMatchObject({ input: literal });
  } finally {
    await client.close();
    await second.close();
  }
}, 90_000);

test("an idle delivery starts its turn while a command of the agent's own runs on, and waits out a turn Codex starts by itself", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-work-");
  const app = createFakeCodexAppServer({
    "thread/backgroundTerminals/list": () => ({
      data: [{ itemId: "exec-1", processId: "123", command: "npm test" }],
      nextCursor: null,
    }),
  });
  const codex = createTestAgentClient("codex");
  codex.createSession = async (config) => {
    const session = new CodexAppServerAgentSession(
      config,
      null,
      createTestLogger(),
      async () => app.child,
    );
    await session.connect();
    return session;
  };
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot,
    agentClients: { ...createTestAgentClients(), codex },
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  const deliver = (agentId: string, text: string) =>
    client.invokePluginRpc(PLUGIN_ID, "deliver", { agentId, text, when: "idle" });
  const inputs = () =>
    app
      .requests()
      .filter(({ method }) => method === "turn/start")
      .map(({ params }) => (params as { input: Array<{ text: string }> }).input[0]?.text);
  try {
    await client.connect();
    await installPlugin(client);
    const { id } = await client.createAgent({ provider: "codex", cwd: paseoHomeRoot });
    await client.sendMessage(id, "Start the tests and leave them running");
    await expect.poll(inputs, { timeout: 10_000 }).toHaveLength(1);
    app.startsTurn({ threadId: "thread-1", turnId: "fake-turn-1" });
    app.completeTurn({ threadId: "thread-1" });
    await expect
      .poll(() => daemon.daemon.agentManager.listAgentBackgroundWork(id), { timeout: 10_000 })
      .toMatchObject([{ command: "npm test" }]);
    expect(lifecycleOf(daemon, id)).toBe("idle");

    await expect(deliver(id, "Read the diff too")).resolves.toMatchObject({ status: "dispatched" });
    expect(inputs()).toEqual(["Start the tests and leave them running", "Read the diff too"]);
    app.startsTurn({ threadId: "thread-1", turnId: "fake-turn-2" });
    app.completeTurn({ threadId: "thread-1" });
    await expect.poll(() => lifecycleOf(daemon, id), { timeout: 10_000 }).toBe("idle");

    app.startsTurn({ threadId: "thread-1", turnId: "its-own-turn" });
    await expect.poll(() => lifecycleOf(daemon, id), { timeout: 10_000 }).toBe("running");
    await expect(deliver(id, "Then report")).resolves.toMatchObject({ status: "queued" });
    expect(inputs()).toHaveLength(2);
    app.completeTurn({ threadId: "thread-1" });
    await expect.poll(inputs, { timeout: 10_000 }).toHaveLength(3);
    expect(inputs()[2]).toBe("Then report");
  } finally {
    await client.close();
    await daemon.close();
  }
}, 60_000);

test("a delivery already dispatched is never dispatched again when the plugin repeats its id, before or after a restart", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-home-");
  const first = await startRoom({ paseoHomeRoot });
  let agentId: string;
  try {
    await installPlugin(first.client);
    agentId = await createIdleAgent(first.daemon, first.client);
    const mail = { agentId, text: "Mail 41", when: "idle", messageId: "mail-41" } as const;
    const stop = { agentId, text: "STOP", when: "now", messageId: "stop-7" } as const;
    await expect(first.deliver(mail)).resolves.toEqual({
      messageId: "mail-41",
      status: "dispatched",
    });
    await expect.poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    await expect(first.deliver(mail)).resolves.toEqual({
      messageId: "mail-41",
      status: "dispatched",
    });
    await expect(first.deliver(stop)).resolves.toEqual({
      messageId: "stop-7",
      status: "dispatched",
    });
    await expect.poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    await expect(first.deliver(stop)).resolves.toEqual({
      messageId: "stop-7",
      status: "dispatched",
    });
    expect(first.prompts).toEqual(["Mail 41", "STOP"]);
  } finally {
    await first.close();
  }

  const second = await startRoom({ paseoHomeRoot });
  try {
    await installPlugin(second.client);
    const repeat = (text: string, when: "idle" | "now", messageId: string) =>
      second.deliver({ agentId, text, when, messageId });
    await expect(repeat("Mail 41", "idle", "mail-41")).resolves.toEqual({
      messageId: "mail-41",
      status: "dispatched",
    });
    await expect(repeat("STOP", "now", "stop-7")).resolves.toEqual({
      messageId: "stop-7",
      status: "dispatched",
    });
    // A fresh delivery's turn carries every text still waiting: a repeat put back in the queue shows here.
    await repeat("Mail 42", "idle", "mail-42");
    await expect.poll(() => second.prompts.length, { timeout: 15_000 }).toBe(1);
    await expect.poll(() => lifecycleOf(second.daemon, agentId), { timeout: 10_000 }).toBe("idle");
    expect(second.prompts).toEqual(["Mail 42"]);
  } finally {
    await second.close();
  }
}, 90_000);

test("an idle delivery and an upstream queued message both deliver in separate turns once a running turn ends", async () => {
  const room = await startRoom({ steers: [] });
  try {
    await installPlugin(room.client);
    const agentId = await createIdleAgent(room.daemon, room.client);
    const sender = await createIdleAgent(room.daemon, room.client);
    await room.client.sendMessage(agentId, "HOLD this turn");
    await expect.poll(() => lifecycleOf(room.daemon, agentId), { timeout: 10_000 }).toBe("running");

    await expect(
      room.client.sendMessage(agentId, "A note from another agent", {
        sourceAgentId: sender,
        activeTurnBehavior: "queue",
      }),
    ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    await expect(room.deliver({ agentId, text: MAIL, when: "idle" })).resolves.toMatchObject({
      status: "queued",
    });

    room.releaseHeldTurn();
    await expect.poll(() => room.prompts.length, { timeout: 10_000 }).toBe(3);
    const delivered = room.prompts.slice(1);
    expect(delivered).toContain(MAIL);
    expect(
      delivered.some(
        (prompt) => prompt.includes("A note from another agent") && !prompt.includes("npm test"),
      ),
    ).toBe(true);
  } finally {
    room.releaseHeldTurn();
    await room.close();
  }
}, 60_000);

test("an idle delivery and an upstream queued message both survive a daemon restart and deliver in separate turns", async () => {
  const paseoHomeRoot = await temporaryDirectory("paseo-delivery-both-queues-");
  const first = await startRoom({ paseoHomeRoot, steers: [] });
  let agentId: string;
  try {
    await installPlugin(first.client);
    agentId = await createIdleAgent(first.daemon, first.client);
    const sender = await createIdleAgent(first.daemon, first.client);
    await first.client.sendMessage(agentId, "HOLD this turn");
    await expect
      .poll(() => lifecycleOf(first.daemon, agentId), { timeout: 10_000 })
      .toBe("running");

    await expect(
      first.client.sendMessage(agentId, "Survives in SQLite", {
        sourceAgentId: sender,
        activeTurnBehavior: "queue",
      }),
    ).resolves.toMatchObject({ deliveryStatus: "queued", activeTurnBehavior: "queue" });
    await expect(first.deliver({ agentId, text: MAIL, when: "idle" })).resolves.toMatchObject({
      status: "queued",
    });
  } finally {
    await first.close();
    first.releaseHeldTurn();
  }
  expect(first.prompts).toEqual(["HOLD this turn"]);

  const second = await startRoom({ paseoHomeRoot, steers: [] });
  try {
    await expect.poll(() => second.prompts.length, { timeout: 15_000 }).toBe(2);
    expect(second.prompts).toContain(MAIL);
    expect(
      second.prompts.some(
        (prompt) => prompt.includes("Survives in SQLite") && !prompt.includes("npm test"),
      ),
    ).toBe(true);
  } finally {
    await second.close();
  }
}, 90_000);
