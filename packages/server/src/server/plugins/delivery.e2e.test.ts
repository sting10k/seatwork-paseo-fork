import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";
import type { AgentPromptInput } from "../agent/agent-sdk-types.js";
import { PLUGIN_DELIVERY_LIMITS } from "../agent/plugin-delivery/index.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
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

/** A daemon whose fake provider records every prompt that starts a turn; "HOLD" turns wait for release. */
async function startRoom(options: { paseoHomeRoot?: string } = {}) {
  const prompts: string[] = [];
  let release!: () => void;
  let held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const daemon = await createTestPaseoDaemon({
    ...(options.paseoHomeRoot ? { paseoHomeRoot: options.paseoHomeRoot, cleanup: false } : {}),
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => prompts.push(promptText(prompt)),
      beforeTurnComplete: (prompt) =>
        promptText(prompt).includes("HOLD") ? held : Promise.resolve(),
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
    releaseHeldTurn() {
      release();
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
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
    cwd: daemon.staticDir,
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
      { provider: "claude", cwd: room.daemon.staticDir, internal: true },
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
