  server.handle(rpc("reload"), ({ agentId, systemPrompt }) =>
    paseo.agents.ref(agentId).reload({ systemPrompt }).catch((error) => ({ refused: error.code })),
  );
async function stopDaemon(running: { daemon: TestPaseoDaemon; client: DaemonClient }) {
  await running.client.close();
  await running.daemon.daemon.stop();
  await running.daemon.daemon.agentStorage.flush();
}

test("S2: a plugin reloads an idle agent's system prompt, is refused mid-turn, and the prompt outlives a restart", async () => {
  const fixture = await createFixture();
  const prompts: Array<{ text: string; systemPrompt: string | undefined }> = [];
  let releaseHeld: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve;
  });
  const onStartTurn = (prompt: AgentPromptInput, config: AgentSessionConfig) => {
    prompts.push({ text: promptText(prompt), systemPrompt: config.systemPrompt });
  };
  const beforeTurnComplete = async (prompt: AgentPromptInput) => {
    if (promptText(prompt).includes("hold")) await held;
  };
  const first = await startDaemon(fixture, { cleanup: false, onStartTurn, beforeTurnComplete });

  const agent = await first.client.createAgent({
    config: {
      provider: "claude",
      model: "haiku",
      cwd: fixture.workspace,
      systemPrompt: "old prompt",
    },
  });
  await first.client.sendMessage(agent.id, "hello");
  expect((await first.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "hello", systemPrompt: "old prompt" });

  await expect(
    invoke(first.client, "reload", { agentId: agent.id, systemPrompt: "new prompt" }),
  ).resolves.toEqual({ appliedTo: "live_session" });
  await first.client.sendMessage(agent.id, "after reload");
  expect((await first.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "after reload", systemPrompt: "new prompt" });
  const timeline = await first.client.fetchAgentTimeline(agent.id, { projection: "projected" });
  expect(timeline.entries.map((entry) => entry.item)).toContainEqual(
    expect.objectContaining({ type: "user_message", text: "hello" }),
  );

  await first.client.sendMessage(agent.id, "hold this turn");
  await expect
    .poll(async () => (await first.client.fetchAgent(agent.id))?.agent.status, { timeout: 10_000 })
    .toBe("running");
  await expect(
    invoke(first.client, "reload", { agentId: agent.id, systemPrompt: "mid-turn prompt" }),
  ).resolves.toEqual({ refused: "agent_running" });
  expect((await first.client.fetchAgent(agent.id))?.agent.status).toBe("running");
  releaseHeld();
  const afterHold = await first.client.waitForFinish(agent.id, 30_000);
  expect(afterHold.status).toBe("idle");
  expect(afterHold.final?.lastError ?? null).toBeNull();
  expect(prompts.at(-1)).toEqual({ text: "hold this turn", systemPrompt: "new prompt" });

  await stopDaemon(first);

  // The reloaded prompt is what the agent resumes with after a restart.
  const second = await startDaemon(fixture, { cleanup: false, onStartTurn, beforeTurnComplete });
  await second.client.sendMessage(agent.id, "after restart");
  expect((await second.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "after restart", systemPrompt: "new prompt" });
  await stopDaemon(second);

  // An agent that is not open keeps the prompt for its next open.
  const third = await startDaemon(fixture, { cleanup: true, onStartTurn, beforeTurnComplete });
  onTestFinished(async () => {
    await third.client.close();
    await third.daemon.close();
  });
  await expect(
    invoke(third.client, "reload", { agentId: agent.id, systemPrompt: "closed prompt" }),
  ).resolves.toEqual({ appliedTo: "stored_agent" });
  await third.client.sendMessage(agent.id, "after reopen");
  expect((await third.client.waitForFinish(agent.id, 30_000)).status).toBe("idle");
  expect(prompts.at(-1)).toEqual({ text: "after reopen", systemPrompt: "closed prompt" });
}, 90_000);
