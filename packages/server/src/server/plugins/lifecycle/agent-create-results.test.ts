import { expect, test } from "vitest";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PluginHookRequests } from "@getpaseo/plugin/server";
import { PluginHookHandlers } from "./index.js";

const paseo = createPaseoApi(
  new DaemonClient({ url: "ws://127.0.0.1:1/ws", clientId: "create-results-unit" }),
);

const CREATE: PluginHookRequests["agent.create.before"] = {
  agentId: "new-agent",
  parentAgentId: "creator",
  labels: { "paseo.parent-agent-id": "creator", spec: "review" },
  config: { provider: "codex", cwd: "/project" },
  env: {},
  metadata: {},
  notifyOnFinish: true,
  workspaceId: null,
};

const OPEN: PluginHookRequests["agent.open.before"] = {
  agentId: "agent",
  workspaceId: null,
  provider: "codex",
  cwd: "/project",
  title: null,
  background: false,
  labels: {},
  metadata: {},
  tools: [],
  mcpServers: {},
  env: { SEAT_HOME: "/seats/lead" },
  persistEnv: ["SEAT_HOME"],
  reason: "resume",
  purpose: "interactive",
};

test("a create hook may return the whole request with its changes, or leave out what it was given to read, and the next hook still reads it", async () => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.create.before", async ({ request }) => ({
    ...request,
    notifyOnFinish: false,
    finishReportedBy: "Seats",
  }));
  hooks.addHook("agent.create.before", async ({ request }) => ({
    config: request.config,
    env: request.env,
    finishReportedBy: request.finishReportedBy,
    promptSource: "id" as const,
  }));
  const seen: unknown[] = [];
  hooks.addHook("agent.create.before", async ({ request }) => {
    seen.push(request);
  });
  const result = await hooks.invoke("operation", "agent.create.before", CREATE, paseo);
  const settled = {
    agentId: CREATE.agentId,
    parentAgentId: CREATE.parentAgentId,
    labels: CREATE.labels,
    notifyOnFinish: false,
    finishReportedBy: "Seats",
    promptSource: "id",
  };
  expect(seen).toEqual([expect.objectContaining(settled)]);
  expect(result).toMatchObject(settled);
});

test("a create hook that leaves out a field an earlier hook set keeps what that hook set", async () => {
  const hooks = new PluginHookHandlers(() => {});
  const set = {
    notifyOnFinish: false,
    finishReportedBy: "Seats",
    promptSource: "id" as const,
    metadata: { spec: "review" },
  };
  hooks.addHook("agent.create.before", async ({ request }) => ({ ...request, ...set }));
  hooks.addHook("agent.create.before", async ({ request }) => ({ config: request.config }));
  const result = await hooks.invoke("operation", "agent.create.before", CREATE, paseo);
  expect(result).toMatchObject(set);
});

test.each([
  ["agentId", { agentId: `${CREATE.agentId}-other` }],
  ["parentAgentId", { parentAgentId: null }],
  ["labels", { labels: { ...CREATE.labels, spec: "other" } }],
])("a create hook that changes the new agent's %s refuses the create", async (_field, change) => {
  const hooks = new PluginHookHandlers(() => {});
  hooks.addHook("agent.create.before", async ({ request }) => ({ ...request, ...change }));
  await expect(hooks.invoke("operation", "agent.create.before", CREATE, paseo)).rejects.toThrow(
    "agent.create.before hooks cannot change the agent id, parent or labels",
  );
});

test("a session-open hook that leaves out persistEnv keeps the keys it came with; one naming a key its env lacks refuses the opening", async () => {
  const keeps = new PluginHookHandlers(() => {});
  keeps.addHook("agent.open.before", async ({ request }) => {
    const { persistEnv: _kept, ...rest } = request;
    return { ...rest, env: { ...request.env, SEAT_TOKEN: "token" } };
  });
  await expect(keeps.invoke("operation", "agent.open.before", OPEN, paseo)).resolves.toMatchObject({
    env: { ...OPEN.env, SEAT_TOKEN: "token" },
    persistEnv: OPEN.persistEnv,
  });

  const refuses = new PluginHookHandlers(() => {});
  refuses.addHook("agent.open.before", async ({ request }) => ({ ...request, env: {} }));
  await expect(refuses.invoke("operation", "agent.open.before", OPEN, paseo)).rejects.toThrow(
    "persistEnv names keys missing from env: SEAT_HOME",
  );
});
