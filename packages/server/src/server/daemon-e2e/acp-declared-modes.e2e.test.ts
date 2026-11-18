import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, onTestFinished, test, vi } from "vitest";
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

test("S11: an empty modes list declares that the agent has none: nothing starts, and a create that names a mode is refused", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  await layListAndRefresh(client, fixture, { modes: [] });

  expect(await starts(fixture)).toBe(0);
  expect((await entryIn(client, fixture.folders[0]))?.modes).toEqual([]);
  await expect(
    client.createAgent({
      config: { provider: PROVIDER_ID, cwd: fixture.folders[0]!, modeId: "careful" },
    }),
  ).rejects.toThrow(/Invalid mode 'careful'/);
  expect(await starts(fixture)).toBe(0);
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

/** The stand-in's command for a probe, with its scenario. */
function probeCommand(fixture: Fixture, scenario: Record<string, unknown> = {}): string[] {
  return [process.execPath, STUB, JSON.stringify({ starts: fixture.starts, ...scenario })];
}

async function startedPids(fixture: Fixture): Promise<number[]> {
  const text = await readFile(fixture.starts, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => (JSON.parse(line) as { pid: number }).pid);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** What the stand-in's own session gives, as a probe answers it. */
const OWN_CATALOGUE = {
  models: [
    { id: "own-small", label: "Own small", isDefault: true },
    { id: "own-large", label: "Own large", isDefault: false },
  ],
  modes: [
    { id: "careful", label: "Careful (its own)", description: "the agent's own words" },
    { id: "free", label: "Free (its own)" },
    { id: "wild", label: "Wild (its own, never declared)" },
  ],
  defaultModeId: "free",
  code: null,
  error: null,
};

function catalogueOf(answer: Awaited<ReturnType<DaemonClient["probeAcpProgram"]>>) {
  const { requestId: _requestId, ...rest } = answer;
  return {
    ...rest,
    models: answer.models.map(({ id, label, isDefault }) => ({ id, label, isDefault })),
    modes: answer.modes.map(({ id, label, description }) =>
      description === undefined ? { id, label } : { id, label, description },
    ),
  };
}

test("S11: a plugin's probe of a laid provider's program starts it once and answers what the program gives, not what is declared; nothing kept changes", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);
  await layListAndRefresh(client, fixture, { modes: DECLARED_MODES });
  expect(await starts(fixture)).toBe(0);
  await client.observeEvents(["providers_snapshot_update"]).ready;
  const updates: string[] = [];
  const unsubscribe = client.subscribeRawMessages((message) => {
    if (message.type === "providers_snapshot_update") updates.push(message.type);
  });

  const answer = await client.probeAcpProgram({
    command: providerEntry(fixture, {}).command,
    cwd: fixture.folders[2],
  });

  unsubscribe();
  expect(updates).toEqual([]);
  expect(await starts(fixture)).toBe(1);
  expect(catalogueOf(answer)).toEqual(OWN_CATALOGUE);
  await layListAndRefresh(client, fixture, { modes: DECLARED_MODES });
  expect(await starts(fixture)).toBe(1);
  expect((await entryIn(client, fixture.folders[2]))?.modes?.map((mode) => mode.label)).toEqual([
    "Careful (declared)",
    "Free (declared)",
  ]);
}, 90_000);

test("S11: a probe of a program no provider names starts it once, in the home folder when none is given", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  const answer = await client.probeAcpProgram({ command: probeCommand(fixture) });

  expect(catalogueOf(answer)).toEqual(OWN_CATALOGUE);
  const pids = await startedPids(fixture);
  expect(pids).toHaveLength(1);
  expect(isRunning(pids[0]!)).toBe(false);
}, 90_000);

test("S11: a probe the program refuses, a probe it never answers and a probe of a missing program come back as errors, with no process left", async () => {
  // The daemon's catalogue refresh limit, which the probe also keeps, read when the daemon starts.
  vi.stubEnv("PASEO_PROVIDER_REFRESH_TIMEOUT_MS", "1500");
  onTestFinished(() => void vi.unstubAllEnvs());
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  const refused = await client.probeAcpProgram({
    command: probeCommand(fixture, { refuse: "Sign in first." }),
  });
  expect(refused).toMatchObject({ models: [], modes: [], defaultModeId: null, code: "failed" });
  expect(refused.error).toContain("Sign in first.");

  const silent = await client.probeAcpProgram({ command: probeCommand(fixture, { silent: true }) });
  expect(silent).toMatchObject({ models: [], modes: [], code: "timed_out" });
  expect(silent.error).toContain("1500ms");

  const pids = await startedPids(fixture);
  expect(pids).toHaveLength(2);
  expect(pids.filter(isRunning)).toEqual([]);

  const missing = await client.probeAcpProgram({
    command: [path.join(fixture.root, "no-such-agent"), "acp"],
  });
  expect(missing).toMatchObject({ models: [], modes: [], code: "program_not_found" });
  expect(await startedPids(fixture)).toHaveLength(2);
}, 90_000);

/** The stand-in as a program of its own, so a launch check that runs `--version` reaches it. */
async function standInProgram(fixture: Fixture): Promise<string> {
  const words = [process.execPath, STUB, JSON.stringify({ starts: fixture.starts })];
  expect(words.join("")).not.toContain("'");
  const program = path.join(fixture.root, "stand-in-agent");
  await writeFile(program, `#!/bin/sh\nexec ${words.map((word) => `'${word}'`).join(" ")} "$@"\n`);
  await chmod(program, 0o755);
  return program;
}

test.skipIf(process.platform === "win32")(
  "S11: a probe runs its program once, for the ACP session alone: no launch check runs it with --version",
  async () => {
    const fixture = await createFixture();
    const client = await startDaemon(fixture);
    const program = await standInProgram(fixture);

    const answer = await client.probeAcpProgram({ command: [program] });

    expect(catalogueOf(answer)).toEqual(OWN_CATALOGUE);
    const runs = (await readFile(fixture.starts, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => ((JSON.parse(line) as { version?: boolean }).version ? "--version" : "acp"));
    expect(runs).toEqual(["acp"]);
  },
  90_000,
);
