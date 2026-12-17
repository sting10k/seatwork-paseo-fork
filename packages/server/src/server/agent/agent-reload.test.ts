import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { AgentManager } from "./agent-manager.js";
import type { AgentClient } from "./agent-sdk-types.js";
import { answerAgentReloadRequest } from "./agent-reload.js";
import { AgentStorage } from "./agent-storage.js";
import { ClaudeAgentClient } from "./providers/claude/agent.js";
import type { ClaudeQueryInput } from "./providers/claude/query.js";
import { FakeClaudeSdk } from "./providers/claude/test-rewind-claude-sdk.js";

interface Launch {
  systemPrompt: unknown;
  resume: string | undefined;
}

const REPORTED_SESSION = "session-reported-at-launch";

/**
 * The real Claude client, its SDK query stood in for as `agent.prompt-snapshot.test.ts` does (a
 * query that stays open and answers every prompt); availability and catalog come from the fake
 * client, so no Claude Code binary is looked up.
 */
function createClaudeClient(): { client: AgentClient; launches: Launch[] } {
  const launches: Launch[] = [];
  let turn = 0;
  const queryFactory = vi.fn(({ prompt, options }: ClaudeQueryInput) => {
    launches.push({ systemPrompt: options.systemPrompt, resume: options.resume });
    // Invented, as upstream's harness plays it: no recording the fork holds shows these frames.
    // Claude Code reports the session it resumed, or the one Paseo asked for, then echoes the
    // prompt, answers and ends the turn with a result.
    const sessionId = options.resume ?? options.sessionId ?? REPORTED_SESSION;
    const queued: Array<Record<string, unknown>> = [];
    const waiters: Array<() => void> = [];
    const closed = { value: false };
    const wake = () => waiters.shift()?.();
    void (async () => {
      for await (const sent of prompt as AsyncIterable<{ uuid?: unknown }>) {
        turn += 1;
        queued.push(
          {
            type: "system",
            subtype: "init",
            session_id: sessionId,
            permissionMode: "default",
            model: "opus",
          },
          {
            type: "user",
            uuid: String(sent.uuid),
            session_id: sessionId,
            message: { role: "user", content: [{ type: "text", text: "prompt" }] },
          },
          {
            type: "assistant",
            uuid: `assistant-${turn}`,
            session_id: sessionId,
            message: { id: `assistant-${turn}`, role: "assistant", content: "done" },
          },
          {
            type: "result",
            subtype: "success",
            session_id: sessionId,
            usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
            total_cost_usd: 0,
          },
        );
        wake();
      }
      closed.value = true;
      wake();
    })();
    return {
      next: async () => {
        while (queued.length === 0 && !closed.value) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        return queued.length === 0
          ? { done: true, value: undefined }
          : { done: false, value: queued.shift() };
      },
      return: async () => {
        closed.value = true;
        wake();
        return { done: true, value: undefined };
      },
      interrupt: async () => undefined,
      close: () => {
        closed.value = true;
        wake();
      },
      setPermissionMode: async () => undefined,
      setModel: async () => undefined,
      applyFlagSettings: async () => undefined,
      supportedModels: async () => [{ value: "opus", displayName: "Opus" }],
      supportedCommands: async () => [],
      rewindFiles: async () => ({ canRewind: true }),
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  });
  const claude = new ClaudeAgentClient({
    logger: createTestLogger(),
    queryFactory: queryFactory as never,
    resolveBinary: async () => "/test/claude/bin",
    rewindSdk: new FakeClaudeSdk(),
  });
  const fake = createTestAgentClient("claude");
  const client: AgentClient = {
    provider: "claude",
    capabilities: claude.capabilities,
    createSession: (config, context, options) => claude.createSession(config, context, options),
    resumeSession: (handle, config, context, options) =>
      claude.resumeSession(handle, config, context, options),
    isAvailable: () => fake.isAvailable(),
    fetchCatalog: (options) => fake.fetchCatalog(options),
  };
  return { client, launches };
}

const PROMPT = "Write the tests first.";
const preset = (append: string) => ({ type: "preset", preset: "claude_code", append });

test.each([
  {
    reloaded: "Review the diff, then report.",
    resumedWith: { ...preset("Review the diff, then report."), snapshot: false },
  },
  { reloaded: PROMPT, resumedWith: preset(PROMPT) },
])(
  "S2: a live Claude agent reloaded with $reloaded resumes its conversation, keeping Claude Code's recorded prompt only while the prompt is the same",
  async ({ reloaded, resumedWith }) => {
    const workdir = mkdtempSync(join(tmpdir(), "agent-reload-"));
    onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
    const logger = createTestLogger();
    const storage = new AgentStorage(join(workdir, "agents"), logger);
    const { client, launches } = createClaudeClient();
    const manager = new AgentManager({ clients: { claude: client }, registry: storage, logger });
    onTestFinished(() => manager.flush());

    const agent = await manager.createAgent(
      { provider: "claude", cwd: workdir, systemPrompt: PROMPT },
      undefined,
      { workspaceId: undefined },
    );
    await manager.runAgent(agent.id, "first");
    const answer = await answerAgentReloadRequest(
      { agentManager: manager, agentStorage: storage },
      { agentId: agent.id, systemPrompt: reloaded, requestId: "reload-1" },
    );
    expect(answer).toMatchObject({ appliedTo: "live_session", error: null });
    await manager.runAgent(agent.id, "after the reload");

    expect(launches).toEqual([
      { systemPrompt: preset(PROMPT), resume: undefined },
      { systemPrompt: resumedWith, resume: REPORTED_SESSION },
    ]);
  },
);
