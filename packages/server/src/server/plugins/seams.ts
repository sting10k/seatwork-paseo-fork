// Fork seams this daemon build carries beyond upstream Paseo, read by plugins as
// `server.seams`. Plugins check an id, never a version: no semver range can
// tell a fork build from the upstream release it is based on. See SEATWORK.md.
export const PLUGIN_SEAMS: readonly string[] = [
  "turn.result", // agent.turn.before/after carry a stable turn id; turn.after carries the turn's result; cut turns end canceled
  "agent.reload", // agents.ref(id).reload({ systemPrompt })
  "agent.deliver", // agents.ref(id).deliver(text, { when: "idle" | "now", messageId })
  "plugin.paseo", // server.paseo at contribute; agent update, projects.remove, providers.listUsageReports
  "agent.hooks", // agent.create.before sees agentId, parentAgentId and labels; agent.open.before persistEnv keeps named env across resume
  "agent.backgroundHold", // an agent stays running while its background work runs; agent.finish.after reports each finish once
  "tools.eager", // agent tool alwaysLoad lists a tool eagerly, on Codex too; on Codex, preapproved runs it without an approval prompt
  "acp.systemPromptMeta", // a custom ACP provider's options: systemPromptMeta
  "acp.declaredModes", // a custom ACP provider may declare its modes; with its models too, nothing starts its program to list it; providers.probeAcp lists a program once
  "acp.systemPromptOnLoad", // a custom ACP provider's options: systemPromptMetaOnLoadOnly gives a new session its systemPromptMeta by session/load alone
];
