import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, test } from "vitest";
import { ClaudeRuntimeSafety } from "./runtime-safety.js";

test("work is pending from a task's start until its notification, and never on a CLI that sends no roster", () => {
  const safety = new ClaudeRuntimeSafety();
  const observe = (message: unknown) => safety.observe(message as SDKMessage);
  observe({ type: "system", subtype: "init", claude_code_version: "2.1.220" });
  expect(safety.hasPendingWork()).toBe(false);
  observe({ type: "system", subtype: "init", claude_code_version: "2.1.292" });
  observe({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      {
        task_id: "monitor",
        task_type: "monitor_mcp",
        description: "watch build",
      },
    ],
  });
  expect(safety.hasPendingWork()).toBe(true);
  // The roster empties before the notification that would wake the agent is delivered.
  observe({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  expect(safety.hasPendingWork()).toBe(true);
  observe({ type: "system", subtype: "task_notification", task_id: "monitor" });
  expect(safety.hasPendingWork()).toBe(false);
  observe({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [{ task_id: "shell", task_type: "local_bash", description: "sleep 600" }],
  });
  safety.reset();
  expect(safety.hasPendingWork()).toBe(false);
});

test("tasks Claude counts as no activity, or as awaited by the call that resumed them, never leave work pending", () => {
  const safety = new ClaudeRuntimeSafety();
  const observe = (message: unknown) => safety.observe(message as SDKMessage);
  observe({ type: "system", subtype: "init", claude_code_version: "2.1.300" });
  observe({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      {
        task_id: "watcher",
        task_type: "monitor_mcp",
        description: "watch files",
        ambient: true,
      },
      {
        task_id: "resumed",
        task_type: "local_agent",
        description: "review",
        awaited: true,
      },
    ],
  });
  expect(safety.hasPendingWork()).toBe(false);
  observe({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      {
        task_id: "watcher",
        task_type: "monitor_mcp",
        description: "watch files",
        ambient: true,
      },
      { task_id: "shell", task_type: "local_bash", description: "npm test" },
    ],
  });
  expect(safety.hasPendingWork()).toBe(true);
  observe({ type: "system", subtype: "task_notification", task_id: "shell" });
  observe({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      {
        task_id: "watcher",
        task_type: "monitor_mcp",
        description: "watch files",
        ambient: true,
      },
    ],
  });
  expect(safety.hasPendingWork()).toBe(false);
  // A task Claude stops counting as ambient is activity from then on.
  observe({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: [
      {
        task_id: "watcher",
        task_type: "monitor_mcp",
        description: "watch files",
      },
    ],
  });
  expect(safety.hasPendingWork()).toBe(true);
});
