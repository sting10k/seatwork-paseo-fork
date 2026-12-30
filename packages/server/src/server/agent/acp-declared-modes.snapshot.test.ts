import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_PROVIDER_IDS } from "@getpaseo/protocol/provider-manifest";
import { describe, expect, onTestFinished, test, vi } from "vitest";

import { invalidateExecutableCache } from "../../executable-resolution/executable-resolution.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { spawnProcess } from "../../utils/spawn.js";
import type { ProviderOverride } from "./provider-launch-config.js";
import type { ProviderRefreshTimers } from "./provider-refresh-schedule.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { createTempDir } from "../../test-utils/temp-dir.js";

vi.mock(import("../../utils/spawn.js"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, spawnProcess: vi.fn(original.spawnProcess) };
});

const STUB = fileURLToPath(
  new URL("./providers/test-utils/fake-acp-modes-agent.mjs", import.meta.url),
);
const INTERVAL_MS = 30 * 60_000;
const MODELS = [{ id: "own-small", label: "Small (declared)" }];
const MODES = [{ id: "careful", label: "Careful (declared)" }];
const BUILTINS_OFF = Object.fromEntries(BUILTIN_PROVIDER_IDS.map((id) => [id, { enabled: false }]));

/** Upstream's injected clock for the background refresh: a timer fires when the test moves time past it. */
class ManualTimers implements ProviderRefreshTimers {
  private time = 0;
  private nextId = 0;
  private readonly pending = new Map<number, { at: number; run: () => void }>();

  now(): number {
    return this.time;
  }

  schedule(run: () => void, delayMs: number): () => void {
    const id = this.nextId++;
    this.pending.set(id, { at: this.time + delayMs, run });
    return () => this.pending.delete(id);
  }

  /** Fires the timers due within `ms`, in order. */
  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.pending].sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next || next[1].at > end) break;
      this.pending.delete(next[0]);
      this.time = next[1].at;
      next[1].run();
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.time = end;
  }
}

interface Start {
  pid: number;
  version?: true;
}

function statusesOf(manager: ProviderSnapshotManager, providers: ReadonlySet<string>): string[] {
  return manager
    .getSnapshot()
    .records.filter((record) => providers.has(record.entry.provider))
    .map((record) => record.entry.status);
}

function startsOf(programs: { starts: () => Promise<Start[]> }[]): Promise<Start[][]> {
  return Promise.all(programs.map((program) => program.starts()));
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A provider's command that is the stand-in itself, so the availability check's `--version` runs
 * it too: every start, that read included, is a line of its starts file.
 */
async function standIn(
  root: string,
  name: string,
  scenario: Record<string, unknown> = {},
): Promise<{ command: string; starts: () => Promise<Start[]> }> {
  const startsFile = path.join(root, `${name}.starts.jsonl`);
  const command = path.join(root, name);
  const args = [process.execPath, STUB, JSON.stringify({ ...scenario, starts: startsFile })];
  await writeFile(command, `#!/bin/sh\nexec ${args.map(shellQuote).join(" ")} "$@"\n`);
  await chmod(command, 0o755);
  return {
    command,
    starts: async () => {
      const text = await readFile(startsFile, "utf8").catch(() => "");
      return text
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Start);
    },
  };
}

async function tempRoot(): Promise<string> {
  const root = await createTempDir("acp-declared-snapshot-");
  return root;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const isStillRunning = (start: Start): boolean => isRunning(start.pid);

function startManager(options: {
  providers?: Record<string, ProviderOverride>;
  timers?: ManualTimers;
}): ProviderSnapshotManager {
  const manager = new ProviderSnapshotManager({
    logger: createTestLogger(),
    providerOverrides: { ...BUILTINS_OFF, ...options.providers },
    refreshTimeoutMs: 60_000,
    ...(options.timers
      ? { backgroundRefresh: { intervalMs: INTERVAL_MS, timers: options.timers } }
      : {}),
  });
  onTestFinished(() => manager.shutdown());
  return manager;
}

// The stand-in is a shell script run as the provider's command, which Windows cannot execute.
describe.skipIf(process.platform === "win32")("acp.declaredModes at the snapshot manager", () => {
  test("custom ACP providers, declared or not, get no start from the background refresh over several intervals, at construction and when a config change lays them, while a provider derived from a built-in beside them is read at each interval", async () => {
    const root = await tempRoot();
    const derived = await standIn(root, "derived-entry");
    const acp = {
      plain: await standIn(root, "plain-acp"),
      declared: await standIn(root, "declared-acp"),
      laidPlain: await standIn(root, "laid-plain-acp"),
      laidDeclared: await standIn(root, "laid-declared-acp"),
    };
    const entry = (label: string, command: string, modes?: typeof MODES): ProviderOverride => ({
      extends: "acp",
      label,
      command: [command],
      models: MODELS,
      ...(modes ? { modes } : {}),
    });
    const atStart: Record<string, ProviderOverride> = {
      "a-derived": {
        extends: "claude",
        label: "Derived",
        command: [derived.command],
        models: MODELS,
      },
      "b-plain-acp": entry("Plain", acp.plain.command),
      "c-declared-acp": entry("Declared", acp.declared.command, MODES),
    };
    const timers = new ManualTimers();
    const manager = startManager({ timers, providers: atStart });
    // Each interval reads the derived provider again, and its read ends before the next. The
    // executables' cache is cleared first, as a manual refresh does, so each read starts a program.
    const intervals = async () => {
      for (let interval = 1; interval <= 3; interval++) {
        const before = (await derived.starts()).length;
        invalidateExecutableCache();
        await vi.waitFor(
          async () => {
            // The schedule passes over a provider whose last read has not settled, so time moves on.
            if ((await derived.starts()).length === before) await timers.advance(INTERVAL_MS);
            const starts = await derived.starts();
            expect(starts.length).toBeGreaterThan(before);
            expect(starts.filter(isStillRunning)).toEqual([]);
          },
          { timeout: 15_000, interval: 50 },
        );
      }
    };

    await intervals();
    for (const program of Object.values(acp)) expect(await program.starts()).toEqual([]);

    manager.applyMutableProviderConfig({
      ...atStart,
      "d-laid-plain-acp": entry("Laid plain", acp.laidPlain.command),
      "e-laid-declared-acp": entry("Laid declared", acp.laidDeclared.command, MODES),
    });
    // The config change and first snapshot read warm all four ACP providers; the intervals add nothing.
    const allAcp = new Set([
      "b-plain-acp",
      "c-declared-acp",
      "d-laid-plain-acp",
      "e-laid-declared-acp",
    ]);
    await vi.waitFor(
      async () => {
        expect(statusesOf(manager, allAcp)).toEqual(["ready", "ready", "ready", "ready"]);
        expect((await startsOf(Object.values(acp))).flat().filter(isStillRunning)).toEqual([]);
      },
      { timeout: 15_000, interval: 50 },
    );
    const read = await startsOf(Object.values(acp));
    await intervals();

    expect(await startsOf(Object.values(acp))).toEqual(read);
  });

  test("a config change to the declared modes alone reaches the snapshot, down to none declared, and starts no agent", async () => {
    const root = await tempRoot();
    const program = await standIn(root, "edited-acp");
    const declaring = (modes: typeof MODES): Record<string, ProviderOverride> => ({
      "edited-acp": {
        extends: "acp",
        label: "Edited",
        command: [program.command],
        models: MODELS,
        modes,
      },
    });
    const isEdited = (record: { entry: { provider: string } }) =>
      record.entry.provider === "edited-acp";
    const manager = startManager({ providers: declaring(MODES) });
    const entry = () => manager.getSnapshot().records.find(isEdited)?.entry;
    const shows = (modes: typeof MODES) =>
      vi.waitFor(() => expect(entry()).toMatchObject({ status: "ready", modes }), {
        timeout: 15_000,
        interval: 50,
      });
    await shows(MODES);

    for (const modes of [[{ id: "bold", label: "Bold (declared)" }], []]) {
      manager.applyMutableProviderConfig(declaring(modes));
      await shows(modes);
    }

    expect((await program.starts()).filter((start) => !start.version)).toEqual([]);
  });

  test("a shutdown during a plugin's probe of an ACP program ends the program before the shutdown resolves", async () => {
    const root = await tempRoot();
    const silent = await standIn(root, "silent-acp", { silent: true });
    const manager = startManager({});

    const answer = manager.probeACPProgram({ command: [silent.command] });
    const [start] = await vi.waitFor(
      async () => {
        const starts = await silent.starts();
        expect(starts).toHaveLength(1);
        return starts;
      },
      { timeout: 15_000, interval: 50 },
    );
    onTestFinished(() => {
      if (isRunning(start!.pid)) process.kill(start!.pid, "SIGKILL");
    });

    await manager.shutdown();

    expect(isRunning(start!.pid)).toBe(false);
    expect(await answer).toMatchObject({ code: "failed", models: [], modes: [] });
  });

  test("a probe asked after the shutdown starts no program", async () => {
    const root = await tempRoot();
    const program = await standIn(root, "after-acp");
    const manager = startManager({});
    await manager.shutdown();

    const answer = await manager.probeACPProgram({ command: [program.command] });

    expect(answer).toMatchObject({ code: "failed", models: [], modes: [] });
    expect(
      vi.mocked(spawnProcess).mock.calls.filter(([command]) => command === program.command),
    ).toEqual([]);
  });
});
