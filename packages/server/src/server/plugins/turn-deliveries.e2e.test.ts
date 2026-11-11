import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { resolveDaemonVersion } from "../daemon-version.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const PLUGIN_ID = "turn-deliveries";
/** A plugin's text as an agent must read it: markup, quotes and a shell command, unescaped. */
const MAIL = `<mail id="41" from='Lead'>\nRun \`npm test && git push\` once A & B agree; 2 < 3.\n</mail>`;

interface TurnEvent {
  agent: { id: string };
  turn: { id: string; startedAt: string };
  outcome?: { kind: string };
  result?: {
    prompts: Array<{ text: string; messageId: string | null; source: unknown }>;
  } | null;
}

/** A plugin that logs its turn hooks to `log` and delivers text to agents on request. */
async function writePlugin(directory: string, log: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { appendFileSync } from "node:fs";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const deliver = defineRpc({
  name: "deliver",
  input: z.object({ agentId: z.string(), text: z.string(), when: z.enum(["idle", "now"]) }),
  output: z.unknown(),
});

export default function contribute(server) {
  for (const hook of ["agent.turn_started", "agent.turn_ended"]) {
    server.on(hook, (event) => {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({ hook, event }) + "\\n");
    });
  }
  server.handle(deliver, ({ agentId, text, when }, { paseo }) =>
    paseo.agents.ref(agentId).deliver(text, { when }),
  );
  return () => {};
}
`,
  );
}

async function turns(log: string, hook: string): Promise<TurnEvent[]> {
  const text = await readFile(log, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { hook: string; event: TurnEvent })
    .filter((entry) => entry.hook === hook)
    .map((entry) => entry.event);
}

test("a plugin's deliveries are the plugin's prompts in its turn results, and a now delivery ends the turn it cuts", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "turn-deliveries-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const log = path.join(root, "hooks.jsonl");
  const plugin = path.join(root, "plugin");
  await writePlugin(plugin, log);
  const workspace = path.join(root, "workspace");
  await mkdir(workspace, { recursive: true });
  const providerPrompts: string[] = [];
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    staticDir: path.join(root, "static"),
    cleanup: false,
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: plugin, enabled: true } },
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        if (typeof prompt === "string") providerPrompts.push(prompt);
      },
    }),
  });
  onTestFinished(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  onTestFinished(() => client.close());
  const agent = await client.createAgent({
    provider: "claude",
    cwd: workspace,
    title: "Seat",
    modeId: "default",
  });
  const deliver = (text: string, when: "idle" | "now") =>
    client.invokePluginRpc(PLUGIN_ID, "deliver", { agentId: agent.id, text, when }) as Promise<{
      messageId: string;
      status: string;
    }>;
  const ended = async (count: number) => {
    await expect
      .poll(async () => (await turns(log, "agent.turn_ended")).length, { timeout: 20_000 })
      .toBe(count);
    return turns(log, "agent.turn_ended");
  };
  const plugin_ = { kind: "plugin", pluginId: PLUGIN_ID };

  await client.sendMessage(agent.id, "Owner asks: status?");
  const [ownerTurn] = await ended(1);
  expect(ownerTurn!.result).toMatchObject({
    prompts: [{ text: "Owner asks: status?", source: { kind: "person" } }],
  });

  const mail = await deliver(MAIL, "idle");
  const [, mailTurn] = await ended(2);
  expect(providerPrompts[1]).toBe(MAIL);
  expect(mailTurn!.result).toMatchObject({
    prompts: [{ text: MAIL, messageId: mail.messageId, source: plugin_ }],
  });

  // The Owner cancels a turn that waits on a permission: the outcome any interrupt gives.
  const waitOnPermission = async () => {
    await client.sendMessage(agent.id, "Run rm -f permission.txt");
    await expect
      .poll(() => daemon.daemon.agentManager.getAgent(agent.id)?.pendingPermissions.size)
      .toBe(1);
  };
  await waitOnPermission();
  await client.cancelAgent(agent.id);
  const [, , ownerCut] = await ended(3);

  await waitOnPermission();
  const stop = await deliver("STOP && exit", "now");
  const [, , , cut, stopTurn] = await ended(5);
  const started = await turns(log, "agent.turn_started");
  expect(started.map((event) => event.turn.id)).toEqual(
    [ownerTurn, mailTurn, ownerCut, cut, stopTurn].map((event) => event!.turn.id),
  );
  expect(ownerCut!.outcome).toMatchObject({ kind: "canceled" });
  expect(cut!.outcome).toEqual(ownerCut!.outcome);
  expect(stopTurn!.result!.prompts).toEqual([
    expect.objectContaining({ text: "STOP && exit", messageId: stop.messageId, source: plugin_ }),
  ]);
  expect(providerPrompts.at(-1)).toBe("STOP && exit");
}, 60_000);
