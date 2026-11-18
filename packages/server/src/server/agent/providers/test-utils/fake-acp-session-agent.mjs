// A stdio ACP agent for S10's tests. argv[2] is a JSON scenario:
//   log:         a file each request is appended to as { method, params }, one JSON line each;
//                a session/new line also names the session it opened
//   loadSession: the agent loads sessions (session/load); else it resumes them (session/resume)
// A prompt "hold" runs until cancelled; any other prompt answers one chunk and ends with end_turn.
import { appendFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";

const scenario = JSON.parse(process.argv[2] ?? "{}");
let sessions = 0;
const held = new Map();

function record(method, params, sessionId) {
  appendFileSync(scenario.log, JSON.stringify({ method, params, sessionId }) + "\n");
}

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
export const connection = new AgentSideConnection(
  (agentConnection) => ({
    async initialize() {
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: scenario.loadSession === true,
          sessionCapabilities: scenario.loadSession ? {} : { resume: {} },
        },
      };
    },
    async newSession(params) {
      sessions += 1;
      const sessionId = `stub-session-${process.pid}-${sessions}`;
      record("session/new", params, sessionId);
      return { sessionId };
    },
    async loadSession(params) {
      record("session/load", params);
      return {};
    },
    async unstable_resumeSession(params) {
      record("session/resume", params);
      return {};
    },
    async authenticate() {
      return {};
    },
    async prompt(params) {
      const text = params.prompt.map((block) => block.text ?? "").join("");
      record("session/prompt", { sessionId: params.sessionId, text });
      if (text === "hold") {
        await new Promise((resolve) => held.set(params.sessionId, resolve));
        return { stopReason: "cancelled" };
      }
      await agentConnection.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      });
      return { stopReason: "end_turn" };
    },
    async cancel({ sessionId }) {
      held.get(sessionId)?.();
      held.delete(sessionId);
    },
  }),
  stream,
);
