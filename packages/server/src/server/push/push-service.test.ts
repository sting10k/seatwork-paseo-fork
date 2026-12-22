import { once } from "node:events";
import net from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { initializeEnvironmentProxy } from "../network/index.js";
import { PushService } from "./push-service.js";

const TOKEN = "ExponentPushToken[device]";
const PAYLOAD = { title: "Waiting", body: "A decision waits" };

/** A `fetch` failure as Node's raises it, with the given cause. */
function fetchFailed(cause: Error): TypeError {
  return new TypeError("fetch failed", { cause });
}

function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Node's error for a connect whose every address attempt failed: it copies the first attempt's code. */
function allAddressesFailed(): Error {
  const error = new AggregateError([coded("ETIMEDOUT"), coded("ECONNREFUSED")]);
  return Object.assign(error, { code: "ETIMEDOUT" });
}

function ticketsFor(body: unknown, ticket: Record<string, unknown>): Response {
  const messages = JSON.parse(String(body)) as unknown[];
  return new Response(JSON.stringify({ data: messages.map(() => ticket) }));
}

/** A service whose requests are answered in turn by `answers`, with its error log and revoked tokens. */
function serviceAnswering(answers: Array<(body: unknown) => Response | Error>) {
  const requests: unknown[] = [];
  const errors: string[] = [];
  const revoked: string[] = [];
  const service = new PushService({
    logger: pino(
      { level: "error" },
      { write: (line: string) => errors.push(String(JSON.parse(line).msg)) },
    ),
    revokeToken: (token) => revoked.push(token),
    sendRequest: async (_url, init) => {
      const answer = answers[requests.length]!(init?.body);
      requests.push(init?.body);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { service, requests, errors, revoked };
}

/** A loopback port nothing listens on. */
async function closedLoopbackPort(): Promise<number> {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

/** A loopback server that takes a request's first bytes and then resets the socket. */
async function listenResettingAfterRequest() {
  let taken = 0;
  const server = net.createServer((socket) => {
    socket.once("data", () => {
      taken += 1;
      socket.resetAndDestroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as net.AddressInfo).port, taken: () => taken };
}

/** Sends one push through the daemon's fetch to a loopback port, moving faked time on; returns the requests made. */
async function sendThroughDaemonFetch(
  port: number,
  realSetTimeout: typeof setTimeout,
): Promise<number> {
  let sent = 0;
  const service = new PushService({
    logger: pino({ level: "silent" }),
    revokeToken: () => undefined,
    sendRequest: (_url, init) => {
      sent += 1;
      return fetch(`http://127.0.0.1:${port}/push`, init);
    },
  });
  let done = false;
  const isDone = () => done;
  const sending = service.sendPush([TOKEN], PAYLOAD).finally(() => (done = true));
  for (let step = 0; step < 400 && !isDone(); step += 1) {
    await new Promise((resolve) => realSetTimeout(resolve, 5));
    await vi.advanceTimersByTimeAsync(250);
  }
  await sending;
  return sent;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PushService", () => {
  test("requests high priority for every notification across batches", async () => {
    const requests: Record<string, unknown>[][] = [];
    const sendRequest: typeof fetch = async (_url, init) => {
      const messages = JSON.parse(String(init?.body)) as Record<string, unknown>[];
      requests.push(messages);
      return new Response(
        JSON.stringify({ data: messages.map(() => ({ status: "ok", id: "ticket" })) }),
      );
    };
    const service = new PushService({
      logger: pino({ level: "silent" }),
      revokeToken: () => undefined,
      sendRequest,
    });
    const tokens = Array.from({ length: 101 }, (_, index) => `ExponentPushToken[device-${index}]`);

    await service.sendPush(tokens, {
      title: "Agent finished",
      body: "Done",
      data: { agentId: "agent" },
    });

    expect(requests.map((batch) => batch.length)).toEqual([100, 1]);
    expect(requests.flat()).toEqual(
      tokens.map((token) => ({
        to: token,
        priority: "high",
        title: "Agent finished",
        body: "Done",
        data: { agentId: "agent" },
        sound: "default",
      })),
    );
  });

  test("Seatwork fork: a push that could not connect is sent again after 5 s and 15 s, and its tickets are handled once", async () => {
    vi.useFakeTimers();
    const timeout = () => fetchFailed(coded("UND_ERR_CONNECT_TIMEOUT"));
    const { service, requests, revoked } = serviceAnswering([
      timeout,
      timeout,
      (body) => ticketsFor(body, { status: "error", details: { error: "DeviceNotRegistered" } }),
    ]);

    const sending = service.sendPush([TOKEN], PAYLOAD);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await sending;

    expect(requests).toHaveLength(3);
    expect(new Set(requests).size).toBe(1);
    expect(revoked).toEqual([TOKEN]);
  });

  test("Seatwork fork: a connect whose every address attempt failed is tried again, whatever code it carries", async () => {
    vi.useFakeTimers();
    const { service, requests } = serviceAnswering([
      () => fetchFailed(allAddressesFailed()),
      (body) => ticketsFor(body, { status: "ok", id: "ticket" }),
    ]);

    const sending = service.sendPush([TOKEN], PAYLOAD);
    await vi.runAllTimersAsync();
    await sending;

    expect(requests).toHaveLength(2);
  });

  test.each([
    ["a failed name lookup", "ENOTFOUND"],
    ["a name lookup to try again", "EAI_AGAIN"],
  ])("Seatwork fork: %s is tried again", async (_label, code) => {
    vi.useFakeTimers();
    const { service, requests } = serviceAnswering([
      () => fetchFailed(coded(code)),
      (body) => ticketsFor(body, { status: "ok", id: "ticket" }),
    ]);

    const sending = service.sendPush([TOKEN], PAYLOAD);
    await vi.runAllTimersAsync();
    await sending;

    expect(requests).toHaveLength(2);
  });

  test("Seatwork fork: three failed connects are three sends and one logged failure", async () => {
    vi.useFakeTimers();
    const refused = () => fetchFailed(coded("ECONNREFUSED"));
    const { service, requests, errors } = serviceAnswering([refused, refused, refused]);

    const sending = service.sendPush([TOKEN], PAYLOAD);
    await vi.runAllTimersAsync();
    await sending;

    expect(requests).toHaveLength(3);
    expect(errors).toEqual(["Failed to send push notifications"]);
  });

  test.each([
    [
      "a socket error, which can come after the request was written",
      () => fetchFailed(coded("UND_ERR_SOCKET")),
    ],
    [
      "a bare timeout, which can come after the request was written",
      () => fetchFailed(coded("ETIMEDOUT")),
    ],
    [
      "an unreachable network, which a written request's socket can raise too",
      () => fetchFailed(coded("ENETUNREACH")),
    ],
    [
      "an unreachable host, which a written request's socket can raise too",
      () => fetchFailed(coded("EHOSTUNREACH")),
    ],
    ["an answer of 502", () => new Response("Bad gateway", { status: 502 })],
  ])("Seatwork fork: %s is sent once", async (_label, answer) => {
    vi.useFakeTimers();
    const { service, requests, errors } = serviceAnswering([answer, answer, answer]);

    const sending = service.sendPush([TOKEN], PAYLOAD);
    await vi.runAllTimersAsync();
    await sending;

    expect(requests).toHaveLength(1);
    expect(errors).toHaveLength(1);
  });

  test("Seatwork fork: through the daemon's own fetch, a closed port is tried again and a reset after the request is not", async () => {
    initializeEnvironmentProxy({}, "linux");
    const closedPort = await closedLoopbackPort();
    const resetting = await listenResettingAfterRequest();
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sendTo = (port: number) => sendThroughDaemonFetch(port, realSetTimeout);

    try {
      expect(await sendTo(closedPort)).toBe(3);
      expect(await sendTo(resetting.port)).toBe(1);
      expect(resetting.taken()).toBe(1);
    } finally {
      resetting.server.close();
    }
  });
});
