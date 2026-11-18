import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const PROVIDER_ID = "modes-acp";
const STUB = fileURLToPath(
  new URL("../agent/providers/test-utils/fake-acp-modes-agent.mjs", import.meta.url),
);
const FOLDERS = ["one", "two", "three", "four", "five"];

const DECLARED_MODELS = [
  { id: "own-small", label: "Small (declared)" },
  { id: "own-large", label: "Large (declared)", isDefault: true },
];
const DECLARED_MODES = [
  {
    id: "careful",
    label: "Careful (declared)",
    description: "the config's words",
  },
  { id: "free", label: "Free (declared)", isDefault: true },
];

interface Fixture {
  root: string;
  folders: string[];
  starts: string;
  log: string;
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "acp-declared-modes-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const folders = FOLDERS.map((name) => path.join(root, "projects", name));
  for (const folder of folders) await mkdir(folder, { recursive: true });
  return {
    root,
    folders,
    starts: path.join(root, "starts.jsonl"),
    log: path.join(root, "requests.jsonl"),
  };
}

/** A test daemon on a throwaway home that has been asked for providers in each folder. */
async function startDaemon(fixture: Fixture): Promise<DaemonClient> {
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(fixture.root, "daemon"),
    staticDir: path.join(fixture.root, "static"),
  });
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();
  await client.getProvidersSnapshot();
  for (const cwd of fixture.folders) await client.getProvidersSnapshot({ cwd });
  return client;
}

/** The provider entry a plugin lays through the config patch. */
function providerEntry(fixture: Fixture, declared: { modes?: typeof DECLARED_MODES }) {
  return {
    extends: "acp",
    label: "Modes ACP",
    command: [process.execPath, STUB, JSON.stringify({ starts: fixture.starts, log: fixture.log })],
    models: DECLARED_MODELS,
    ...declared,
  };
}

async function starts(fixture: Fixture): Promise<number> {
  const text = await readFile(fixture.starts, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.length > 0).length;
}

async function entryIn(client: DaemonClient, cwd?: string) {
  const snapshot = await client.getProvidersSnapshot(cwd ? { cwd } : undefined);
  return snapshot.entries.find((entry) => entry.provider === PROVIDER_ID);
}

/** Lays the provider, then lists it in every folder and refreshes one folder and the settings. */
async function layListAndRefresh(client: DaemonClient, fixture: Fixture, declared: object) {
  await client.patchDaemonConfig({
    providers: { [PROVIDER_ID]: providerEntry(fixture, declared) },
  });
  for (const cwd of [undefined, ...fixture.folders]) {
    await expect
      .poll(async () => (await entryIn(client, cwd))?.status, {
        timeout: 30_000,
      })
      .toBe("ready");
    await client.listProviderModes(PROVIDER_ID, { cwd });
    await client.listProviderModels(PROVIDER_ID, { cwd });
  }
  await client.refreshProvidersSnapshot({
    cwd: fixture.folders[0],
    providers: [PROVIDER_ID],
  });
  await client.refreshProvidersSnapshot({ providers: [PROVIDER_ID] });
}

test("S11: an ACP provider laid with its models and modes is listed and refreshed in every folder without its program starting", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  await layListAndRefresh(client, fixture, { modes: DECLARED_MODES });

  expect(await starts(fixture)).toBe(0);
  for (const cwd of [undefined, ...fixture.folders]) {
    const entry = await entryIn(client, cwd);
    expect(entry?.modes).toEqual([
      {
        id: "careful",
        label: "Careful (declared)",
        description: "the config's words",
      },
      { id: "free", label: "Free (declared)" },
    ]);
    expect(entry?.defaultModeId).toBe("free");
    const models = entry?.models?.map(({ id, label, isDefault }) => ({
      id,
      label,
      isDefault,
    }));
    expect(models).toEqual([
      { id: "own-small", label: "Small (declared)" },
      { id: "own-large", label: "Large (declared)", isDefault: true },
    ]);
  }
}, 90_000);

test("S11: the same provider without modes has its program started to list it, and again at each refresh", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  await layListAndRefresh(client, fixture, {});

  // Upstream lists an ACP program once for every folder; each of the two refreshes starts it again.
  expect(await starts(fixture)).toBeGreaterThanOrEqual(3);
}, 90_000);

test("S11: an agent created on such a provider in a declared mode starts the program once and takes its modes from its own session", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);
  await layListAndRefresh(client, fixture, { modes: DECLARED_MODES });
  const before = await starts(fixture);
  const elsewhere = path.join(fixture.root, "projects", "not-listed");
  await mkdir(elsewhere, { recursive: true });

  // Paseo checks a create's mode against the provider's catalogue: here the declared modes.
  await expect(
    client.createAgent({
      config: { provider: PROVIDER_ID, cwd: elsewhere, modeId: "wild" },
    }),
  ).rejects.toThrow(/Invalid mode 'wild'/);
  const agent = await client.createAgent({
    config: {
      provider: PROVIDER_ID,
      cwd: elsewhere,
      modeId: "careful",
      model: "own-large",
    },
  });
  await client.sendMessage(agent.id, "hello");
  expect((await client.waitForFinish(agent.id, 30_000)).status).toBe("idle");

  expect((await starts(fixture)) - before).toBe(1);
  const created = (await client.fetchAgent(agent.id))!.agent;
  expect(created.availableModes.map(({ id, label }) => ({ id, label }))).toEqual([
    { id: "careful", label: "Careful (its own)" },
    { id: "free", label: "Free (its own)" },
    { id: "wild", label: "Wild (its own, never declared)" },
  ]);
  expect(created.currentModeId).toBe("careful");
  expect(created.model).toBe("own-large");
}, 90_000);
