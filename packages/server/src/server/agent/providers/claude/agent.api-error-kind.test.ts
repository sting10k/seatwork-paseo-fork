import type { SDKAssistantMessageError } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "vitest";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import { collectSessionTurnEvents } from "../test-utils/session-stream-adapter.js";
import { ClaudeAgentClient } from "./agent.js";
import type { ClaudeQueryFactory } from "./query.js";

const SESSION = "kind-session";
const EVERY_KIND = {
  authentication_failed: true,
  oauth_org_not_allowed: true,
  account_on_hold: true,
  verification_required: true,
  billing_error: true,
  rate_limit: true,
  overloaded: true,
  invalid_request: true,
  model_not_found: true,
  server_error: true,
  unknown: true,
  max_output_tokens: true,
  cloud_credential_error: true,
} satisfies Record<SDKAssistantMessageError, true>;

type Frame = Record<string, unknown>;

/** An API error's assistant frame as Claude Code writes it: synthetic, its text the error, `error` its kind. */
function errorFrame(
  text: string,
  kind: SDKAssistantMessageError,
  parentToolUseId: string | null = null,
): Frame {
  return {
    type: "assistant",
    session_id: SESSION,
    parent_tool_use_id: parentToolUseId,
    uuid: `error-${kind}-${parentToolUseId ?? "main"}`,
    message: {
      id: `error-${kind}`,
      role: "assistant",
      model: "<synthetic>",
      content: [{ type: "text", text }],
      stop_reason: "stop_sequence",
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    error: kind,
  };
}

function reply(text: string): Frame {
  return {
    type: "assistant",
    session_id: SESSION,
    parent_tool_use_id: null,
    uuid: `reply-${text}`,
    message: {
      id: `reply-${text}`,
      role: "assistant",
      model: "claude-opus-5-5",
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 4, output_tokens: 2 },
    },
  };
}

/** A turn that worked: its reply, then Claude Code's `success` result. */
function replied(text: string): Frame[] {
  return [
    reply(text),
    { ...apiErrorResult(text), is_error: false, stop_reason: "end_turn", uuid: `done-${text}` },
  ];
}

/** Claude Code's result for a turn that ended on an API error: `success` with `is_error`, the text in `result`. */
function apiErrorResult(text: string): Frame {
  return {
    type: "result",
    subtype: "success",
    session_id: SESSION,
    duration_ms: 1,
    duration_api_ms: 0,
    is_error: true,
    num_turns: 1,
    result: text,
    stop_reason: "stop_sequence",
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 },
    modelUsage: {},
    permission_denials: [],
    uuid: `result-${text}`,
  };
}

/** A query dependency that speaks Claude Code's stream, one turn's frames per prompt. */
function scripted(turns: Frame[][]): ClaudeQueryFactory {
  return ({ prompt }) => {
    let index = 0;
    const messages = (async function* () {
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      for await (const _message of prompt) {
        const frames = turns[index] ?? [];
        index += 1;
        yield {
          type: "system",
          subtype: "init",
          session_id: SESSION,
          permissionMode: "default",
          model: "claude-opus-5-5",
        };
        yield* frames;
      }
    })();
    return Object.assign(messages, {
      close: () => {
        void messages.return();
      },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      supportedModels: async () => [],
      supportedCommands: async () => [],
    }) as ReturnType<ClaudeQueryFactory>;
  };
}

/** Each turn's terminal event, the turns run one after another in one session. */
async function turnEnds(turns: Frame[][]) {
  const client = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: scripted(turns),
    resolveBinary: async () => process.execPath,
  });
  const session = await client.createSession({ provider: "claude", cwd: process.cwd() });
  try {
    const ends = [];
    for (const [index] of turns.entries()) {
      const events = await collectSessionTurnEvents(session, `turn ${index + 1}`);
      ends.push(
        events.find(
          (event) =>
            event.type === "turn_completed" ||
            event.type === "turn_failed" ||
            event.type === "turn_canceled",
        ),
      );
    }
    return ends;
  } finally {
    await session.close();
  }
}

// Texts paired with the kind the bundled Claude Code names for them; the fork reads only the kind.
test.each([
  ["rate_limit", "You're out of usage credits · resets 5:10pm (Asia/Ho_Chi_Minh)"],
  ["rate_limit", "Opus is experiencing high load, please use /model to switch to Sonnet"],
  [
    "model_not_found",
    "The model claude-fable-5 is not available on your firstParty deployment. Try switching to claude-opus-5, or ask your admin to enable this model.",
  ],
  ["authentication_failed", "Login expired · Please run /login"],
  ["max_output_tokens", "API Error: The model has reached its context window limit."],
] as const)(
  "a turn Claude Code ends on an API error whose frame names %s fails with that kind as its code and Claude Code's text: %s",
  async (kind, text) => {
    const [failed, next] = await turnEnds([
      [errorFrame(text, kind), apiErrorResult(text)],
      replied("Back."),
    ]);
    expect(failed).toEqual(
      expect.objectContaining({ type: "turn_failed", error: text, code: kind }),
    );
    expect(next).toMatchObject({ type: "turn_completed" });
  },
);

test("stream frames after an error frame leave its kind: the result Claude Code sends then is that frame's error", async () => {
  const text = "You're out of usage credits · resets 5:10pm (Asia/Ho_Chi_Minh)";
  const stream = (uuid: string, event: Record<string, unknown>): Frame => ({
    type: "stream_event",
    session_id: SESSION,
    parent_tool_use_id: null,
    uuid,
    event,
  });
  const [failed] = await turnEnds([
    [
      errorFrame(text, "rate_limit"),
      stream("stream-1", {
        type: "message_start",
        message: { id: "streamed-1", role: "assistant", content: [] },
      }),
      stream("stream-2", { type: "message_stop" }),
      apiErrorResult(text),
    ],
  ]);
  expect(failed).toEqual(
    expect.objectContaining({ type: "turn_failed", error: text, code: "rate_limit" }),
  );
});

test("every kind the SDK names reaches the failed turn as it is", async () => {
  const kinds = Object.keys(EVERY_KIND) as SDKAssistantMessageError[];
  const ends = await turnEnds(
    kinds.map((kind) => [errorFrame("API Error", kind), apiErrorResult("API Error")]),
  );
  expect(ends.map((end) => (end?.type === "turn_failed" ? end.code : end?.type))).toEqual(kinds);
});

test("the kind a frame names wins over a code in the text; with no frame naming one, upstream's code stands", async () => {
  const withDigits = "API Error: Request failed with code 529";
  const [named, digits, none] = await turnEnds([
    [errorFrame(withDigits, "overloaded"), apiErrorResult(withDigits)],
    [apiErrorResult(withDigits)],
    [apiErrorResult("API Error: 500 Internal server error")],
  ]);
  expect(named).toMatchObject({ type: "turn_failed", code: "overloaded" });
  expect(digits).toMatchObject({ type: "turn_failed", error: withDigits, code: "529" });
  expect(none).toMatchObject({
    type: "turn_failed",
    error: "API Error: 500 Internal server error",
  });
  expect(none).not.toHaveProperty("code");
});

test("a kind named by a frame a later reply or tool result moved past, by a sub-agent's frame, or before an earlier result names no failure", async () => {
  const text = "API Error: Connection error.";
  const credits = errorFrame("You're out of usage credits", "rate_limit");
  const toolResult = {
    type: "user",
    session_id: SESSION,
    parent_tool_use_id: null,
    uuid: "user-1",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_main", content: "ok" }],
    },
  };
  const ends = await turnEnds([
    [credits, reply("Recovered."), apiErrorResult(text)],
    [credits, toolResult, apiErrorResult(text)],
    [
      errorFrame("Login expired · Please run /login", "authentication_failed", "toolu_sub"),
      apiErrorResult(text),
    ],
    [credits, ...replied("Recovered.").slice(1)],
    [apiErrorResult(text)],
  ]);
  const [moved, user, subAgent, completed, afterCompleted] = ends;
  expect(completed).toMatchObject({ type: "turn_completed" });
  for (const failed of [moved, user, subAgent, afterCompleted]) {
    expect(failed).toMatchObject({ type: "turn_failed", error: text });
    expect(failed).not.toHaveProperty("code");
  }
});
