// A stdio ACP agent for the tests of acp.systemPromptMeta, acp.systemPromptOnLoad and
// agent.backgroundHold. argv[2] is a JSON scenario:
//   log:         a file each request is appended to as { method, params }, one JSON line each;
//                a session/new line also names the session it opened
//   pidFile:     a file it writes its process id to as it starts
//   loadSession: the agent loads sessions (session/load); else it resumes them (session/resume)
//   prompts:     by prompt text, { frames, stopReason, after }: the frames it sends, how the
//                prompt ends (end_turn when absent), and frames sent in one write with the response
//   replay:      frames a session/load sends before it answers
//   early:       frames a session/new sends before it answers
//   opened, loaded: what session/new and session/load answer beside the session's id: { modes,
//                models, configOptions }. The agent takes session/set_mode, session/set_model and
//                session/set_config_option, and logs each
//   control:     a file it reads lines from, each { frames } sent with no prompt open, or { exit }
//   logCancels:  session/cancel is appended to the log too
//   ignoreCancels: session/cancel ends no "hold" prompt, as an agent that hangs
// A frame is "tool:<id>:<status>", "thought", "say:<text>", "user:<text>" (a person's message),
// "plan", "info" (a session title), "mode:<id>" (the mode it is in now) or "usage"; "perm:<id>" asks
// permission for tool call <id>, and the frames after it wait for the answer.
// A prompt "hold" runs until cancelled; any other prompt answers one chunk and ends with end_turn.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";

const scenario = JSON.parse(process.argv[2] ?? "{}");
if (scenario.pidFile) writeFileSync(scenario.pidFile, String(process.pid));
let sessions = 0;
let session = null;
const held = new Map();
const openedTools = new Set();
let pendingWrite = null;

function record(method, params, sessionId) {
  appendFileSync(scenario.log, JSON.stringify({ method, params, sessionId }) + "\n");
}

function frameUpdate(frame) {
  const [kind, ...rest] = frame.split(":");
  if (kind === "tool") {
    const [toolCallId, status] = rest;
    if (openedTools.has(toolCallId))
      return { sessionUpdate: "tool_call_update", toolCallId, status };
    openedTools.add(toolCallId);
    return {
      sessionUpdate: "tool_call",
      toolCallId,
      title: "Run a command",
      kind: "execute",
      status,
    };
  }
  if (kind === "thought") {
    return {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Thinking." },
    };
  }
  if (kind === "say") {
    return {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: rest.join(":") },
    };
  }
  if (kind === "plan") {
    return {
      sessionUpdate: "plan",
      entries: [{ content: "Look at the build.", priority: "medium", status: "pending" }],
    };
  }
  if (kind === "user") {
    return {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: rest.join(":") },
    };
  }
  if (kind === "mode") return { sessionUpdate: "current_mode_update", currentModeId: rest[0] };
  if (kind === "info") return { sessionUpdate: "session_info_update", title: "Stub session" };
  return { sessionUpdate: "usage_update", used: 1000, size: 200000 };
}

async function send(sessionId, frames = []) {
  for (const frame of frames) {
    const [kind, toolCallId] = frame.split(":");
    if (kind === "perm") {
      await connection.requestPermission({
        sessionId,
        toolCall: { toolCallId, title: "Run a command", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      continue;
    }
    await connection.sessionUpdate({ sessionId, update: frameUpdate(frame) });
  }
}

// Output written while pendingWrite is set goes out in one write when it is flushed.
const output = new WritableStream({
  write(chunk) {
    if (pendingWrite) pendingWrite.push(chunk);
    else process.stdout.write(chunk);
  },
});

function flushPendingWrite() {
  const chunks = pendingWrite ?? [];
  pendingWrite = null;
  process.stdout.write(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

let controlRead = 0;
if (scenario.control) {
  setInterval(() => {
    const lines = readFileSync(scenario.control, "utf8").split("\n").filter(Boolean);
    for (const line of lines.slice(controlRead)) {
      const command = JSON.parse(line);
      if (command.exit !== undefined) process.exit(command.exit);
      void send(session, command.frames);
    }
    controlRead = lines.length;
  }, 20).unref();
}

const stream = ndJsonStream(output, Readable.toWeb(process.stdin));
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
      session = sessionId;
      record("session/new", params, sessionId);
      await send(sessionId, scenario.early);
      return { sessionId, ...scenario.opened };
    },
    async loadSession(params) {
      record("session/load", params);
      session = params.sessionId;
      await send(params.sessionId, scenario.replay);
      return { ...scenario.loaded };
    },
    async setSessionMode(params) {
      record("session/set_mode", params);
      return {};
    },
    async unstable_setSessionModel(params) {
      record("session/set_model", params);
      return {};
    },
    async setSessionConfigOption(params) {
      record("session/set_config_option", params);
      const configOptions = structuredClone(scenario.opened?.configOptions ?? []);
      for (const option of configOptions) {
        if (option.id === params.configId) option.currentValue = params.value;
      }
      return { configOptions };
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
      const script = scenario.prompts?.[text];
      if (script) {
        await send(params.sessionId, script.frames);
        if (script.after) {
          pendingWrite = [];
          setTimeout(() => void send(params.sessionId, script.after).then(flushPendingWrite), 0);
        }
        return { stopReason: script.stopReason ?? "end_turn" };
      }
      await agentConnection.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      });
      return { stopReason: "end_turn" };
    },
    async cancel({ sessionId }) {
      if (scenario.logCancels) record("session/cancel", { sessionId });
      if (scenario.ignoreCancels) return;
      held.get(sessionId)?.();
      held.delete(sessionId);
    },
  }),
  stream,
);
