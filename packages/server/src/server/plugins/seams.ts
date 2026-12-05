// Fork seams this daemon build carries beyond upstream Paseo, read by plugins as
// `server.seams`. Plugins check an id, never a version: no semver range can
// tell a fork build from the upstream release it is based on. See SEATWORK.md.
export const PLUGIN_SEAMS: readonly string[] = [
  "S1", // agent.turn.before/after carry a stable turn id; turn.after carries the turn's result; cut turns end canceled
  "S2", // agents.ref(id).reload({ systemPrompt })
  "S3", // agents.ref(id).deliver(text, { when: "idle" | "now", messageId })
  "S4", // server.paseo at contribute; agent update and delete, projects.remove, providers.listUsageReports
  "S5", // agent.create.before sees agentId, parentAgentId, labels, notifyOnFinish (may set it, with finishReportedBy), and may set promptSource; agent.open.before persistEnv keeps named env across resume
  "S6", // an agent stays running while its background work runs; agent.finish.after reports each finish once
  "S7", // agent tool alwaysLoad lists a tool eagerly, on Codex too; on Codex, preapproved runs it without an approval prompt
  "S8", // Codex provider options take features.goals
  "S9", // a Claude turn that failed on an API error carries Claude Code's kind of error as its code
  "S10", // a custom ACP provider's options: systemPromptMeta
  "S11", // a custom ACP provider may declare its modes; with its models too, nothing starts its program to list it; providers.probeAcp lists a program once
  "S12", // a provider's config may set allowProviderSwitch: false to refuse in-chat switches out of or into it, and server.beforeReady runs plugin startup work before clients connect or queues drain
];
