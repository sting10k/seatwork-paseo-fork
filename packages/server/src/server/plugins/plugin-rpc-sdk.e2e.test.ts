import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createPaseoApi,
  type PaseoApi,
  type PaseoPluginObserver,
  type PaseoPluginSubscription,
} from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { expect, onTestFinished, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { startDaemonBridge, type DaemonBridge } from "../test-utils/daemon-bridge.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const ANSWERING = "answering";
const CALLING = "calling";

// The plugin that is called: one RPC each for JSON, bytes, a failure and its own state, one stream.
const ANSWERING_SOURCE = `
import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const any = z.any();
const rpc = (name, permissions) => defineRpc({ name, input: any, output: any, permissions });
const feed = defineSubscription({
  name: "feed",
  input: z.object({ refuse: z.string().optional() }),
  event: z.any(),
});

export default function contribute(server: PluginServerContext) {
  let open = 0;
  server.handle(rpc("double"), ({ n }) => ({ n: n * 2 }));
  server.handle(rpc("reverse"), (bytes) => Uint8Array.from(bytes).reverse());
  server.handle(rpc("fail"), ({ message }) => { throw new Error(message); });
  server.handle(rpc("never"), () => new Promise(() => {}));
  server.handle(rpc("open"), () => open);
  server.handle(rpc("readable", ["daemon.read"]), () => "read");
  server.handle(feed, ({ refuse }, { push, signal }) => {
    if (refuse) throw new Error(refuse);
    open += 1;
    signal.addEventListener("abort", () => { open -= 1; }, { once: true });
    void push({ n: 1 });
    void push(new Uint8Array([2, 3]));
  });
  return () => undefined;
}
`;

// The plugin that calls: as itself through server.paseo, or as its own caller through context.paseo.
// The exit file proves that its process ended by itself: a signal runs no exit listener.
const CALLING_SOURCE = `
import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

const any = z.any();
const rpc = (name, permissions) => defineRpc({ name, input: any, output: any, permissions });
const settled = (promise) => promise.then((output) => ({ output }), ({ code }) => ({ code }));

export default function contribute(server: PluginServerContext) {
  if (!server.seams.includes("plugins.rpc")) throw new Error("This daemon lacks plugins.rpc");
  const calls = [];
  process.once("exit", () => writeFileSync(path.join(server.dataDir, "exited"), ""));
  const observer = {
    opened: () => calls.push("opened"),
    event: (event) => calls.push(event instanceof Uint8Array ? { bytes: [...event] } : event),
    closed: () => calls.push("closed"),
  };
  server.handle(rpc("call"), async ({ serverId, method, input }) => {
    const far = serverId ? await server.paseo.hosts.client(serverId) : server.paseo;
    return settled(far.plugins.invoke("${ANSWERING}", method, input));
  });
  server.handle(rpc("call-as-caller", ["daemon.read"]), async ({ method }, { paseo }) =>
    settled(paseo.plugins.invoke("${ANSWERING}", method, {})),
  );
  server.handle(rpc("watch"), async ({ serverId }) => {
    const far = serverId ? await server.paseo.hosts.client(serverId) : server.paseo;
    far.plugins.observe("${ANSWERING}", "feed", {}, observer);
  });
  server.handle(rpc("calls"), () => calls);
  return () => undefined;
}
`;

async function startDaemon(plugins: Record<string, string>): Promise<TestPaseoDaemon> {
  const configured: Record<string, { source: "directory"; path: string; enabled: boolean }> = {};
  for (const [id, source] of Object.entries(plugins)) {
    const directory = await createTempDir(`paseo-plugin-rpc-${id}-`);
    const requirements = { paseo: `>=${resolveDaemonVersion(import.meta.url)}` };
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id, requirements }),
    );
    await writeFile(path.join(directory, "index.server.ts"), source);
    configured[id] = { source: "directory", path: directory, enabled: true };
  }
  const daemon = await createTestPaseoDaemon({
    mcpEnabled: false,
    pluginsEnabled: true,
    plugins: configured,
  });
  onTestFinished(() => daemon.close());
  return daemon;
}

async function connect(
  daemon: TestPaseoDaemon,
  sessionPermissions?: ("daemon.read" | "workspace.read")[],
) {
  const client = createHostClient(`127.0.0.1:${daemon.port}`, {
    clientId: crypto.randomUUID(),
    reconnect: { enabled: false },
    ...(sessionPermissions ? { sessionPermissions } : {}),
  });
  await client.connect();
  const paseo = createPaseoApi(client);
  onTestFinished(async () => {
    await paseo.dispose();
    await client.close();
  });
  return { client, paseo };
}

type Connection = Awaited<ReturnType<typeof connect>>;

/** Retries a read until the assertion holds; a loaded CI machine needs more than the default second. */
const eventually = <T>(read: () => T) => expect.poll(read, { timeout: 15_000 });

async function running({ client }: Connection, pluginId: string) {
  await eventually(
    async () => (await client.listPlugins()).find((plugin) => plugin.id === pluginId)?.status,
  ).toBe("running");
}

async function link(near: Connection, connection: string): Promise<string> {
  await near.paseo.hosts.add({ connection });
  const host = async () => (await near.paseo.hosts.list()).hosts[0]!;
  await eventually(async () => (await host()).status).toBe("online");
  return (await host()).serverId!;
}

/** Two linked daemons: a caller on the near one, the plugin it calls on the far one. */
async function twoDaemons(options: { holdFromFar?: (frame: string) => boolean } = {}) {
  const farDaemon = await startDaemon({ [ANSWERING]: ANSWERING_SOURCE });
  const nearDaemon = await startDaemon({ [CALLING]: CALLING_SOURCE });
  const bridge: DaemonBridge = await startDaemonBridge(farDaemon.port, () => ({
    fromDaemon: (frame, isBinary, send) => {
      if (isBinary || !options.holdFromFar?.(String(frame))) send(frame);
    },
  }));
  onTestFinished(() => bridge.close());
  const far = await connect(farDaemon);
  const near = await connect(nearDaemon);
  await running(far, ANSWERING);
  await running(near, CALLING);
  return { near, nearDaemon, far, bridge, serverId: await link(near, bridge.endpoint) };
}

function watch(paseo: PaseoApi): { calls: unknown[]; subscription: PaseoPluginSubscription } {
  const calls: unknown[] = [];
  const observer: PaseoPluginObserver = {
    opened: () => calls.push("opened"),
    event: (event) => calls.push(event instanceof Uint8Array ? { bytes: [...event] } : event),
    closed: (error) => calls.push(error ? "closed with an error" : "closed"),
  };
  return { calls, subscription: paseo.plugins.observe(ANSWERING, "feed", {}, observer) };
}

const openFeeds = (paseo: PaseoApi) => paseo.plugins.invoke(ANSWERING, "open", {});
const OPENED = ["opened", { n: 1 }, { bytes: [2, 3] }];

test("a plugin calls and follows another plugin on its own daemon and on a linked one", async () => {
  const farDaemon = await startDaemon({ [ANSWERING]: ANSWERING_SOURCE });
  const nearDaemon = await startDaemon({
    [ANSWERING]: ANSWERING_SOURCE,
    [CALLING]: CALLING_SOURCE,
  });
  const far = await connect(farDaemon);
  const near = await connect(nearDaemon);
  await running(far, ANSWERING);
  await running(near, ANSWERING);
  await running(near, CALLING);
  const linked = await link(near, `127.0.0.1:${farDaemon.port}`);
  const call = (method: string, input: unknown) =>
    near.paseo.plugins.invoke(CALLING, method, input);

  for (const serverId of [undefined, linked]) {
    await expect(call("call", { serverId, method: "double", input: { n: 2 } })).resolves.toEqual({
      output: { n: 4 },
    });
    await expect(call("call", { serverId, method: "absent", input: {} })).resolves.toEqual({
      code: "handler_error",
    });
  }
  await call("watch", { serverId: linked });
  await eventually(() => call("calls", {})).toEqual(OPENED);
  await expect(openFeeds(far.paseo)).resolves.toBe(1);
  await expect(openFeeds(near.paseo)).resolves.toBe(0);
}, 60_000);

test("bytes, refusals and release cross a host link, and errors name the far daemon", async () => {
  const { near, far, serverId } = await twoDaemons();
  const remote = await near.paseo.hosts.client(serverId);
  await expect(
    remote.plugins.invoke(ANSWERING, "reverse", new Uint8Array([1, 2, 3])),
  ).resolves.toEqual(new Uint8Array([3, 2, 1]));
  await expect(
    remote.plugins.invoke(ANSWERING, "fail", { message: "fixture says no" }),
  ).rejects.toMatchObject({
    code: "handler_error",
    serverId,
    message: expect.stringContaining("fixture says no"),
  });

  const closes: unknown[] = [];
  const refused = remote.plugins.observe(
    ANSWERING,
    "feed",
    { refuse: "fixture refuses" },
    { event: () => {}, closed: (error) => closes.push(error) },
  );
  await refused.closed;
  expect(closes).toEqual([
    expect.objectContaining({ message: expect.stringContaining("fixture refuses") }),
  ]);

  const { calls, subscription } = watch(remote);
  await eventually(() => calls).toEqual(OPENED);
  await expect(openFeeds(far.paseo)).resolves.toBe(1);
  await subscription.release();
  await eventually(() => openFeeds(far.paseo)).toBe(0);
  expect(calls).toEqual(OPENED);
}, 60_000);

test("a stopped far plugin ends the subscription once, and a new one reaches its next process", async () => {
  const { near, far, serverId } = await twoDaemons();
  const remote = await near.paseo.hosts.client(serverId);
  const first = watch(remote);
  await eventually(() => first.calls).toEqual(OPENED);
  await far.client.reloadPlugin(ANSWERING);
  await first.subscription.closed;
  expect(first.calls).toEqual([...OPENED, "closed with an error"]);

  const second = watch(remote);
  await eventually(() => second.calls).toEqual(OPENED);
  await expect(openFeeds(far.paseo)).resolves.toBe(1);
}, 60_000);

test("a cut link fails the call in flight and opens the subscription again", async () => {
  const { near, far, bridge, serverId } = await twoDaemons();
  const remote = await near.paseo.hosts.client(serverId);
  const { calls } = watch(remote);
  await eventually(() => calls).toEqual(OPENED);
  const inFlight = remote.plugins.invoke(ANSWERING, "never", {});
  const failure = expect(inFlight).rejects.toMatchObject({
    code: "DAEMON_CONNECTION_LOST",
    serverId,
  });
  await expect(remote.plugins.invoke(ANSWERING, "double", { n: 1 })).resolves.toEqual({ n: 2 });
  bridge.disconnect();
  await failure;
  await expect.poll(() => calls, { timeout: 30_000 }).toEqual([...OPENED, ...OPENED]);
  await eventually(() => openFeeds(far.paseo)).toBe(1);
}, 60_000);

test("disposing one API ends its subscriptions and leaves another API on the same connection", async () => {
  const daemon = await startDaemon({ [ANSWERING]: ANSWERING_SOURCE });
  const kept = await connect(daemon);
  await running(kept, ANSWERING);
  const disposed = createPaseoApi(kept.client);
  const first = watch(disposed);
  const second = watch(kept.paseo);
  await eventually(() => [first.calls, second.calls]).toEqual([OPENED, OPENED]);
  await disposed.dispose();
  await eventually(() => openFeeds(kept.paseo)).toBe(1);
  await kept.client.reloadPlugin(ANSWERING);
  await second.subscription.closed;
  expect(first.calls).toEqual(OPENED);
  expect(second.calls).toEqual([...OPENED, "closed with an error"]);
}, 60_000);

test("a handler's context.paseo calls another plugin with no more than its caller may", async () => {
  const daemon = await startDaemon({
    [ANSWERING]: ANSWERING_SOURCE,
    [CALLING]: CALLING_SOURCE,
  });
  const owner = await connect(daemon);
  await running(owner, ANSWERING);
  await running(owner, CALLING);
  const reader = await connect(daemon, ["daemon.read"]);
  const callAs = (paseo: PaseoApi, method: string) =>
    paseo.plugins.invoke(CALLING, "call-as-caller", { method });
  await expect(callAs(reader.paseo, "readable")).resolves.toEqual({ output: "read" });
  await expect(callAs(reader.paseo, "open")).resolves.toEqual({ code: "access_denied" });
  await expect(callAs(owner.paseo, "open")).resolves.toEqual({ output: 0 });
}, 60_000);

// The far daemon's answer stays on the way, as on a link that stalls without closing.
test.each([
  ["acceptance", "plugin.rpc.subscribe.response"],
  ["release", "subscription.release.response"],
])(
  "a delayed %s holds up neither disposing a linked host's API nor stopping the plugin that uses it",
  async (name, held) => {
    const { near, nearDaemon, far, serverId } = await twoDaemons({
      holdFromFar: (frame) => frame.includes(held),
    });
    const remote = await near.paseo.hosts.client(serverId);
    const { subscription } = watch(remote);
    await near.paseo.plugins.invoke(CALLING, "watch", { serverId });
    await eventually(() => openFeeds(far.paseo)).toBe(2);
    if (name === "release") void subscription.release();

    await remote.dispose();
    await subscription.closed;
    await eventually(() => openFeeds(far.paseo)).toBe(1);

    await near.client.disablePlugin(CALLING);
    expect(existsSync(path.join(nearDaemon.paseoHome, "plugin-data", CALLING, "exited"))).toBe(
      true,
    );
    await eventually(() => openFeeds(far.paseo)).toBe(0);
  },
  60_000,
);
