import {
  decodePluginFrame,
  encodePluginEventFrame,
  encodePluginOutputFrame,
  PluginFrameOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { expect, onTestFinished, test, vi } from "vitest";
import type { DaemonTransport } from "../daemon-client-transport-types.js";
import { DaemonClient } from "../daemon-client.js";
import { createPaseoApi, type PaseoPluginObserver } from "../index.js";

interface SubscribeRequest {
  type: string;
  requestId: string;
  method: string;
  input: unknown;
}

/** A host at the other end of the wire. It answers only what a test tells it to answer. */
function scriptedHost(pluginSubscriptions = true) {
  const invokes: { requestId: string; input: unknown }[] = [];
  const subscribes: SubscribeRequest[] = [];
  const released: string[] = [];
  const refusing = { releases: false };
  const handlers = {
    message: (_data: unknown, _isBinary: boolean): void => {},
    close: (_event?: unknown): void => {},
  };
  const send = (message: SessionOutboundMessage) =>
    handlers.message(JSON.stringify({ type: "session", message }), false);
  const refuse = (request: { requestId: string; type: string }, error: string) =>
    send({
      type: "rpc_error",
      payload: {
        requestId: request.requestId,
        requestType: request.type,
        error,
        code: "handler_error",
      },
    });
  const receive = (message: SessionInboundMessage) => {
    if (message.type === "plugin.rpc.invoke.request")
      invokes.push({ requestId: message.requestId, input: message.input });
    if (message.type === "plugin.rpc.subscribe.request") subscribes.push(message);
    if (message.type === "subscription.release.request") {
      const { requestId, subscriptionId } = message;
      released.push(subscriptionId);
      if (refusing.releases) refuse(message, "no such subscription");
      else send({ type: "subscription.release.response", payload: { requestId, subscriptionId } });
    }
  };
  const open = (): DaemonTransport => ({
    send: (data) => {
      if (typeof data !== "string") {
        const frame = decodePluginFrame(new Uint8Array(data));
        if (frame?.opcode === PluginFrameOpcode.Input)
          invokes.push({ requestId: frame.requestId, input: [...frame.payload] });
        return;
      }
      const envelope = JSON.parse(data);
      if (envelope.type === "ping") handlers.message(JSON.stringify({ type: "pong" }), false);
      if (envelope.type === "session") receive(envelope.message);
    },
    close: () => {},
    onMessage: (handler) => {
      handlers.message = (data, isBinary) => void handler(data, isBinary);
      return () => {};
    },
    onOpen: (handler) => {
      queueMicrotask(() => {
        handler();
        const features = { ownedSubscriptions: true, pluginSubscriptions };
        send({
          type: "status",
          payload: { status: "server_info", serverId: "srv_far", features },
        } as SessionOutboundMessage);
      });
      return () => {};
    },
    onClose: (handler) => {
      handlers.close = handler;
      return () => {};
    },
    onError: () => () => {},
  });
  return {
    open,
    invokes,
    subscribes,
    released,
    dropConnection: () => handlers.close({ code: 1006 }),
    answer: (requestId: string, output: unknown) =>
      send({ type: "plugin.rpc.invoke.response", payload: { requestId, output } }),
    answerBytes: (requestId: string, bytes: number[]) =>
      handlers.message(encodePluginOutputFrame(requestId, new Uint8Array(bytes)), true),
    accept: (subscriptionId: string, index = subscribes.length - 1) =>
      send({
        type: "plugin.rpc.subscribe.response",
        payload: { requestId: subscribes[index]!.requestId, subscriptionId },
      }),
    refuse: (error: string) => refuse(subscribes.at(-1)!, error),
    refuseReleases: () => {
      refusing.releases = true;
    },
    push: (subscriptionId: string, event: unknown) =>
      send({ type: "plugin.rpc.event", payload: { subscriptionId, event } }),
    pushBytes: (subscriptionId: string, bytes: number[]) =>
      handlers.message(encodePluginEventFrame(subscriptionId, new Uint8Array(bytes)), true),
    end: (subscriptionId: string, error?: string) =>
      send({
        type: "plugin.rpc.closed",
        payload: { subscriptionId, ...(error === undefined ? {} : { error }) },
      }),
  };
}

async function connected(pluginSubscriptions = true) {
  const host = scriptedHost(pluginSubscriptions);
  const client = new DaemonClient({
    url: "ws://scripted",
    clientId: "plugins-sdk",
    transportFactory: host.open,
    reconnect: { enabled: true, baseDelayMs: 1, maxDelayMs: 1 },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  onTestFinished(() => client.close());
  await client.connect();
  return { host, client, paseo: createPaseoApi(client) };
}

/** An observer that writes down every call, in order, bytes apart from a plain array. */
function recorder() {
  const calls: unknown[] = [];
  const observer: PaseoPluginObserver = {
    opened: () => calls.push("opened"),
    event: (event) => calls.push(event instanceof Uint8Array ? { bytes: [...event] } : event),
    closed: (error) => calls.push({ closed: error?.message }),
  };
  return { calls, observer };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("invoke resolves with the handler's JSON or bytes", async () => {
  const { host, paseo } = await connected();
  const json = paseo.plugins.invoke("far", "ask", { n: 1 });
  const bytes = paseo.plugins.invoke("far", "ask", new Uint8Array([1, 2]));
  await expect.poll(() => host.invokes.length).toBe(2);
  expect(host.invokes.map((invoke) => invoke.input)).toEqual([{ n: 1 }, [1, 2]]);
  host.answer(host.invokes[0]!.requestId, { n: 2 });
  host.answerBytes(host.invokes[1]!.requestId, [2, 1]);
  await expect(json).resolves.toEqual({ n: 2 });
  await expect(bytes).resolves.toEqual(new Uint8Array([2, 1]));
});

test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648])(
  "invoke refuses a timeout of %s before it sends anything",
  async (timeoutMs) => {
    const { host, paseo } = await connected();
    await expect(paseo.plugins.invoke("far", "ask", {}, { timeoutMs })).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(host.invokes).toEqual([]);
  },
);

test("invoke takes the longest timeout it documents", async () => {
  const { host, paseo } = await connected();
  const answer = paseo.plugins.invoke("far", "ask", {}, { timeoutMs: 2_147_483_647 });
  await expect.poll(() => host.invokes.length).toBe(1);
  await settle();
  host.answer(host.invokes[0]!.requestId, "late but in time");
  await expect(answer).resolves.toBe("late but in time");
});

test.each([
  ["JSON", { n: 1 }],
  ["bytes", new Uint8Array([1])],
])("a %s invoke stops waiting at its timeout and on abort", async (_name, input) => {
  const { host, paseo } = await connected();
  await expect(paseo.plugins.invoke("far", "ask", input, { timeoutMs: 20 })).rejects.toMatchObject({
    code: "DAEMON_REQUEST_TIMEOUT",
  });

  const abort = new AbortController();
  const waiting = paseo.plugins.invoke("far", "ask", input, { signal: abort.signal });
  await expect.poll(() => host.invokes.length).toBe(2);
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ name: "AbortError" });

  await expect(
    paseo.plugins.invoke("far", "ask", input, { signal: abort.signal }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(host.invokes).toHaveLength(2);
});

test("observe passes the acceptance, then events in order, until the far side ends it", async () => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  const subscription = paseo.plugins.observe("far", "watch", { from: 1 }, observer);
  await expect.poll(() => host.subscribes.length).toBe(1);
  expect(host.subscribes[0]).toMatchObject({ method: "watch", input: { from: 1 } });
  host.accept("s1");
  await subscription.ready;
  host.push("s1", { n: 1 });
  host.pushBytes("s1", [7, 8]);
  host.end("s1", "the plugin stopped");
  host.push("s1", { n: 2 });
  host.end("s1", "again");
  await subscription.closed;
  expect(calls).toEqual(["opened", { n: 1 }, { bytes: [7, 8] }, { closed: "the plugin stopped" }]);
  expect(host.released).toEqual(["s1"]);
});

test("a failure without a reason is still an error", async () => {
  const { host, paseo } = await connected();
  const errors: unknown[] = [];
  const subscription = paseo.plugins.observe(
    "far",
    "watch",
    {},
    { event: () => {}, closed: (error) => errors.push(error) },
  );
  await expect.poll(() => host.subscribes.length).toBe(1);
  host.accept("s1");
  host.end("s1", "");
  await subscription.closed;
  expect(errors).toEqual([expect.any(Error)]);
});

test.each([
  ["a Uint8Array", new Uint8Array([9, 8])],
  ["another view", new Uint16Array([9, 8])],
  ["an ArrayBuffer", new ArrayBuffer(2)],
])("observe refuses %s as its input and sends nothing", async (_name, input) => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  expect(() => paseo.plugins.observe("far", "watch", input, observer)).toThrow(TypeError);
  await settle();
  expect(host.subscribes).toEqual([]);
  expect(calls).toEqual([]);
});

test("an opening the host never answers ends at the request deadline, and its neighbour opens again", async () => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const { host, paseo } = await connected();
  const healthy = recorder();
  paseo.plugins.observe("far", "healthy", {}, healthy.observer);
  await vi.advanceTimersByTimeAsync(0);
  host.accept("s1");
  const unanswered = recorder();
  const subscription = paseo.plugins.observe("far", "unanswered", {}, unanswered.observer);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(unanswered.calls).toEqual([]);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(unanswered.calls).toEqual([{ closed: expect.any(String) }]);
  await expect(subscription.ready).rejects.toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
  expect(host.subscribes.map((request) => request.method)).toEqual([
    "healthy",
    "unanswered",
    "healthy",
  ]);
  host.accept("s2");
  expect(healthy.calls).toEqual(["opened", "opened"]);
});

test("a host without plugin subscriptions ends it at once and is sent nothing", async () => {
  const { host, paseo } = await connected(false);
  const { calls, observer } = recorder();
  const subscription = paseo.plugins.observe("far", "watch", {}, observer);
  await subscription.closed;
  expect(calls).toEqual([{ closed: expect.any(String) }]);
  expect(host.subscribes).toEqual([]);
});

test("an end is delivered once even when the host refuses the release after it", async () => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  const subscription = paseo.plugins.observe("far", "watch", {}, observer);
  await expect.poll(() => host.subscribes.length).toBe(1);
  host.accept("s1");
  host.refuseReleases();
  host.end("s1", "the plugin stopped");
  await subscription.closed;
  await settle();
  expect(calls).toEqual(["opened", { closed: "the plugin stopped" }]);
});

test("a handler that finished ends the subscription without an error", async () => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  const subscription = paseo.plugins.observe("far", "watch", {}, observer);
  await expect.poll(() => host.subscribes.length).toBe(1);
  host.accept("s1");
  host.end("s1");
  // Accepted and ended in one tick: it was accepted all the same.
  await expect(subscription.ready).resolves.toBeUndefined();
  await subscription.closed;
  expect(calls).toEqual(["opened", { closed: undefined }]);
});

test("a refusal ends it once, with the host's error and its server", async () => {
  const { host, paseo } = await connected();
  const errors: unknown[] = [];
  const subscription = paseo.plugins.observe(
    "far",
    "watch",
    {},
    { event: () => {}, closed: (error) => errors.push(error) },
  );
  await expect.poll(() => host.subscribes.length).toBe(1);
  host.refuse("not today");
  await subscription.closed;
  await settle();
  expect(errors).toEqual([expect.objectContaining({ code: "handler_error", serverId: "srv_far" })]);
  await expect(subscription.ready).rejects.toBe(errors[0]);
});

test("an observer that throws from closed still has its subscription released", async () => {
  const { host, paseo } = await connected();
  const subscription = paseo.plugins.observe(
    "far",
    "watch",
    {},
    {
      event: () => {},
      closed: () => {
        throw new Error("observer bug");
      },
    },
  );
  await expect.poll(() => host.subscribes.length).toBe(1);
  host.accept("s1");
  host.end("s1");
  await subscription.closed;
  expect(host.released).toEqual(["s1"]);
});

test.each(["release", "abort", "dispose"] as const)(
  "after %s the observer hears nothing and the far side is released",
  async (how) => {
    const { host, paseo } = await connected();
    const { calls, observer } = recorder();
    const abort = new AbortController();
    const { signal } = abort;
    const subscription = paseo.plugins.observe("far", "watch", {}, observer, { signal });
    await expect.poll(() => host.subscribes.length).toBe(1);
    host.accept("s1");
    await subscription.ready;
    if (how === "release") void subscription.release();
    if (how === "abort") abort.abort();
    if (how === "dispose") void paseo.dispose();
    host.push("s1", { n: 1 });
    host.end("s1", "too late");
    await subscription.closed;
    expect(calls).toEqual(["opened"]);
    expect(host.released).toEqual(["s1"]);
  },
);

test("an abort before the host accepts is silent, and a late acceptance is released", async () => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  const abort = new AbortController();
  const { signal } = abort;
  const subscription = paseo.plugins.observe("far", "watch", {}, observer, { signal });
  await expect.poll(() => host.subscribes.length).toBe(1);
  abort.abort();
  await expect(subscription.ready).rejects.toThrow();
  host.accept("late");
  await subscription.closed;
  expect(calls).toEqual([]);
  expect(host.released).toEqual(["late"]);
});

test("an already aborted signal gives an ended handle and sends nothing", async () => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  const signal = AbortSignal.abort();
  const subscription = paseo.plugins.observe("far", "watch", {}, observer, { signal });
  await subscription.closed;
  await expect(subscription.ready).rejects.toThrow();
  await subscription.release();
  expect(calls).toEqual([]);
  expect(host.subscribes).toEqual([]);
});

test("a lost connection opens it again, and only a refusal then ends it", async () => {
  const { host, paseo } = await connected();
  const { calls, observer } = recorder();
  const subscription = paseo.plugins.observe("far", "watch", {}, observer);
  await expect.poll(() => host.subscribes.length).toBe(1);
  host.accept("s1");
  await subscription.ready;
  host.dropConnection();
  await expect.poll(() => host.subscribes.length).toBe(2);
  host.accept("s2");
  host.push("s2", { n: 2 });
  host.dropConnection();
  await expect.poll(() => host.subscribes.length).toBe(3);
  host.refuse("gone by now");
  await subscription.closed;
  await settle();
  expect(calls).toEqual(["opened", "opened", { n: 2 }, { closed: expect.any(String) }]);
});

test("a disposed API takes no new subscription", async () => {
  const { host, paseo } = await connected();
  await paseo.dispose();
  expect(() => paseo.plugins.observe("far", "watch", {}, { event: () => {} })).toThrow();
  expect(host.subscribes).toEqual([]);
});
