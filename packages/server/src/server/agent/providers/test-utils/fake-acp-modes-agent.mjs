// A stdio ACP agent for S11's tests. argv[2] is a JSON scenario:
//   starts: a file one JSON line { pid } is appended to each time the program starts
//   log:    a file each session request is appended to as { method, params }, one JSON line each
// Its sessions report their own modes and models; a prompt answers one chunk and ends with end_turn.
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";

const scenario = JSON.parse(process.argv[2] ?? "{}");
appendFileSync(scenario.starts, JSON.stringify({ pid: process.pid }) + "\n");

const OWN_MODES = [
  {
    id: "careful",
    name: "Careful (its own)",
    description: "the agent's own words",
  },
  { id: "free", name: "Free (its own)" },
  { id: "wild", name: "Wild (its own, never declared)" },
];
const OWN_MODELS = [
  { modelId: "own-small", name: "Own small" },
  { modelId: "own-large", name: "Own large" },
];

let sessions = 0;

function record(method, params) {
  if (scenario.log) appendFileSync(scenario.log, JSON.stringify({ method, params }) + "\n");
}

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
export const connection = new AgentSideConnection(
  (agentConnection) => ({
    async initialize() {
      return { protocolVersion: 1, agentCapabilities: { loadSession: false } };
    },
    async newSession(params) {
      sessions += 1;
      record("session/new", params);
      return {
        sessionId: `modes-session-${process.pid}-${sessions}`,
        modes: { currentModeId: "free", availableModes: OWN_MODES },
        models: { currentModelId: "own-small", availableModels: OWN_MODELS },
      };
    },
    async setSessionMode(params) {
      record("session/set_mode", params);
      return {};
    },
    async unstable_setSessionModel(params) {
      record("session/set_model", params);
      return {};
    },
    async authenticate() {
      return {};
    },
    async prompt(params) {
      record("session/prompt", { sessionId: params.sessionId });
      await agentConnection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done." },
        },
      });
      return { stopReason: "end_turn" };
    },
    async cancel() {},
  }),
  stream,
);
