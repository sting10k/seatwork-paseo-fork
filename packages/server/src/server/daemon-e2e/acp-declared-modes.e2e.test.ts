import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect, onTestFinished, test, vi } from "vitest";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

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
  const root = await createTempDir("acp-declared-modes-");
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
  return (await startDaemonAt(fixture)).client;
}

/** The same daemon, with its address for a second client. */
async function startDaemonAt(fixture: Fixture): Promise<{ client: DaemonClient; url: string }> {
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(fixture.root, "daemon"),
    workDir: path.join(fixture.root, "work"),
  });
  const url = `ws://127.0.0.1:${daemon.port}/ws`;
  const client = new DaemonClient({ url });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();
  await client.getProvidersSnapshot();
  for (const cwd of fixture.folders) await client.getProvidersSnapshot({ cwd });
  return { client, url };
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

test("acp.declaredModes: an ACP provider laid with its models and modes is listed and refreshed in every folder without its program starting", async () => {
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

test("acp.declaredModes: an empty modes list declares that the agent has none: nothing starts, and a create that names a mode is refused", async () => {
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

test("acp.declaredModes: the same provider without modes has its program started to list it, and again at each refresh", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  await layListAndRefresh(client, fixture, {});

  // Upstream lists an ACP program once for every folder; each of the two refreshes starts it again.
  expect(await starts(fixture)).toBeGreaterThanOrEqual(3);
}, 90_000);

test("acp.declaredModes: an agent created on such a provider in a declared mode starts the program once and takes its modes from its own session", async () => {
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

const GLOBAL = "(settings)";

type ProviderEntry = Awaited<ReturnType<DaemonClient["getProvidersSnapshot"]>>["entries"][number];

/** A client that receives whole provider entries in each snapshot update, not references to them. */
async function connectEntryObserver(url: string): Promise<DaemonClient> {
  const observer = new DaemonClient({
    url,
    capabilities: {
      [CLIENT_CAPS.compactProviderSnapshots]: false,
      [CLIENT_CAPS.providerSnapshotReferences]: false,
    },
  });
  onTestFinished(() => observer.close());
  await observer.connect();
  return observer;
}

/** Each provider whose entry differs between two views of one target, and how. */
function changedEntries(before: ProviderEntry[], after: ProviderEntry[]): string[] {
  const byProvider = new Map(before.map((entry) => [entry.provider, entry]));
  return after.flatMap((entry) => {
    const previous = byProvider.get(entry.provider);
    if (previous !== undefined && isDeepStrictEqual(previous, entry)) return [];
    const keys = Object.keys({ ...previous, ...entry }).filter(
      (key) =>
        !isDeepStrictEqual(
          (previous as Record<string, unknown> | undefined)?.[key],
          (entry as Record<string, unknown>)[key],
        ),
    );
    const status = previous ? `${previous.status}→${entry.status}` : `new, ${entry.status}`;
    return [`${entry.provider} (${status}; ${keys.join(", ")})`];
  });
}

function laidEntry(entries: ProviderEntry[]): ProviderEntry | undefined {
  return entries.find((entry) => entry.provider === PROVIDER_ID);
}

/** Waits until no snapshot update has come for quietMs, or maxMs has passed. */
async function settle(updates: unknown[], quietMs: number, maxMs: number): Promise<void> {
  const deadline = Date.now() + maxMs;
  let seen = updates.length;
  let quietSince = Date.now();
  while (Date.now() < deadline && Date.now() - quietSince < quietMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (updates.length !== seen) {
      seen = updates.length;
      quietSince = Date.now();
    }
  }
}

test("acp.declaredModes: a plugin's probe of a laid provider's program starts it once and answers what the program gives, not what is declared; the laid provider's entries do not change", async () => {
  const fixture = await createFixture();
  const { client, url } = await startDaemonAt(fixture);
  await layListAndRefresh(client, fixture, { modes: DECLARED_MODES });
  expect(await starts(fixture)).toBe(0);
  const observer = await connectEntryObserver(url);
  const readViews = async () => {
    const read = new Map<string, ProviderEntry[]>();
    for (const cwd of [undefined, ...fixture.folders]) {
      const snapshot = await observer.getProvidersSnapshot(cwd ? { cwd } : undefined);
      read.set(cwd ?? GLOBAL, snapshot.entries);
    }
    return read;
  };
  const before = await readViews();
  const views = new Map(before);
  await observer.observeEvents(["providers_snapshot_update"]).ready;
  const updates: string[] = [];
  const laidChanges: string[] = [];
  const unsubscribe = observer.subscribeRawMessages((message) => {
    if (message.type !== "providers_snapshot_update") return;
    const target = message.payload.cwd ?? GLOBAL;
    const entries = message.payload.entries;
    const changed = changedEntries(views.get(target) ?? [], entries);
    views.set(target, entries);
    updates.push(`${target}: ${changed.join("; ") || "no entry changed"}`);
    const laidBefore = laidEntry(before.get(target) ?? []);
    const laidNow = laidEntry(entries);
    if (!isDeepStrictEqual(laidNow, laidBefore)) {
      const how = laidNow ? changedEntries(laidBefore ? [laidBefore] : [], [laidNow]) : ["gone"];
      laidChanges.push(`${target}: ${how.join("; ")}`);
    }
  });

  const answer = await client.probeAcpProgram({
    command: providerEntry(fixture, {}).command,
    cwd: fixture.folders[2],
  });
  // A re-listing the probe set going reads declared lists (no start) and lands within milliseconds;
  // one that started the program shows in the start count below.
  await settle(updates, 500, 5_000);
  unsubscribe();

  // Which provider each update changed, for a machine where other providers still settle.
  if (updates.length > 0)
    console.info(`snapshot updates from the probe on:\n${updates.join("\n")}`);
  expect(laidChanges).toEqual([]);
  const after = await readViews();
  for (const [target, entries] of before) {
    expect({ target, entry: laidEntry(after.get(target)!) }).toEqual({
      target,
      entry: laidEntry(entries),
    });
  }
  expect(await starts(fixture)).toBe(1);
  expect(catalogueOf(answer)).toEqual(OWN_CATALOGUE);
  await layListAndRefresh(client, fixture, { modes: DECLARED_MODES });
  expect(await starts(fixture)).toBe(1);
  expect((await entryIn(client, fixture.folders[2]))?.modes?.map((mode) => mode.label)).toEqual([
    "Careful (declared)",
    "Free (declared)",
  ]);
}, 90_000);

test("acp.declaredModes: a probe of a program no provider names starts it once, in the home folder when none is given", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  const answer = await client.probeAcpProgram({ command: probeCommand(fixture) });

  expect(catalogueOf(answer)).toEqual(OWN_CATALOGUE);
  const pids = await startedPids(fixture);
  expect(pids).toHaveLength(1);
  expect(isRunning(pids[0]!)).toBe(false);
}, 90_000);

test("acp.declaredModes: a probe whose options an ACP provider's create would refuse comes back invalid_input, and starts nothing", async () => {
  const fixture = await createFixture();
  const client = await startDaemon(fixture);

  const answer = await client.probeAcpProgram({
    command: probeCommand(fixture),
    options: { systemPromptMeta: "stub..role" },
  });

  expect(answer).toMatchObject({ models: [], modes: [], code: "invalid_input" });
  expect(answer.error).toContain('option "systemPromptMeta" is not valid');
  expect(await startedPids(fixture)).toEqual([]);
}, 90_000);

test("acp.declaredModes: a probe the program refuses, a probe it never answers and a probe of a missing program come back as errors, with no process left", async () => {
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
  "acp.declaredModes: a probe runs its program once, for the ACP session alone: no launch check runs it with --version",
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
