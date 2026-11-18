# Seatwork seams

This fork is upstream Paseo plus additive plugin-API changes. A plugin checks a seam by its id in
`server.seams`, never by version. Each section says what the seam is, the upstream files it
touches and why upstream alone does not give it.

Base: upstream `v0.16.1`. `S1` to `S10` are branch `seatwork-016`, tagged `v0.16.1-sw.1`; `S11` is
two commits above it on branch `seam/acp-declared-modes`. Hook names are upstream's
(`agent.turn.after`, `agent.open.before`, …); the names a plugin registers through the deprecated
`server.on`/`server.before` still reach the same hooks, the fork's `agent.finished` included.

## Ids

This stack carries eleven seams, `S1` to `S11`: `S1` to `S9` with the ids `v0.15.4-sw.3` gave them,
and `S10` and `S11`, new. This table is the only place an id of `v0.15.4-sw.1` appears; nothing in the daemon
reads one.

| v0.15.4-sw.1 | v0.15.4-sw.3                                                  | This stack                                      |
| ------------ | ------------------------------------------------------------- | ----------------------------------------------- |
| S0           | gone: upstream's install-origin check refuses the update      | gone                                            |
| S1           | S1, without `result.toolCalls`                                | S1, without the `timeline` field (see S1)       |
| S2           | S2                                                            | S2                                              |
| S3           | S3                                                            | S3                                              |
| S4           | S4                                                            | S4                                              |
| S5           | S5                                                            | S5, on upstream's results that leave fields out |
| S7           | gone: the generic config patch ignores the skill selection    | gone                                            |
| S8           | gone                                                          | gone                                            |
| S9           | S6, `agent.finish.after` without `turnIds` and `omittedTurns` | S6, Claude only (see S6)                        |
| S11          | gone: upstream's reload stops the old instance, then builds   | gone                                            |
| S13          | gone: `extraArgs.settings`                                    | gone                                            |
| S14          | S7, without the re-attach and without `preapproved` on Claude | S7                                              |
| S15          | S8                                                            | S8                                              |
| S16          | gone                                                          | gone                                            |
| S18          | gone: `extraArgs.settings`                                    | gone                                            |
| S19          | S9                                                            | S9, cut to the kind (see S9)                    |
| none         | none                                                          | S10, new (see S10)                              |
| none         | none                                                          | S11, new (see S11)                              |

## The seam list

`server.seams: readonly string[]` on `PluginServerContext` lists the ids this build carries:
`S1` to `S11`. The list is `packages/server/src/server/plugins/seams.ts`, one line per id; upstream
Paseo has no `seams`, so a plugin reads `server.seams?.includes("S2")`.

## What the fork leaves to upstream

- **Self-update.** A daemon run from a git worktree never installs the official CLI over itself:
  upstream's install-origin check (`session/daemon/install-origin.ts`) refuses the update when no
  global npm install of `@getpaseo/cli` exists ("is not installed with npm -g on this host") and when
  one of the same version does, because the running server is not inside it ("This daemon is not
  running from the npm global @getpaseo/cli install."). npm install never runs. The app still shows
  an Update button for the host; pressing it gets that refusal.
- **Claude Code settings.** A Claude provider passes Claude Code settings (`attribution`,
  `enabledPlugins`, any key) as inline JSON in `extraArgs.settings`. They reach the CLI as
  `--settings`, merged with what Paseo adds (`fastMode`, which 0.16 takes from `providerOptions.fast_mode`,
  `ultracode`, `disableAllHooks`), on a new and a resumed session alike. `providerOptions.settings` still takes only `permissions` and
  `sandbox`. Tested at the CLI's arguments in `claude/agent.settings-route.test.ts`.
- **Asks under Bypass.** Upstream 0.16.1 (#9927, `claude/bypass-approval.ts`) approves unasked, in
  Bypass, only the asks Claude Code names as its own checks. An ask from a `permissions.ask` rule
  (managed policy and `providerOptions.settings` included), a hook that asks, a read block, an
  organization's limit, a question or a plan, and an ask whose reason is missing or unknown, becomes a
  pending permission: `agent.permission.before` reaches plugins for it. The fork adds nothing.
- **Codex project trust.** Nothing in the fork marks a Codex agent's folder trusted or untrusted;
  Codex's own trust rules apply.
- **The skill selection.** Nothing in the fork lets a plugin change which of Paseo's orchestration
  skills are installed. The generic config patch (`paseo.config.patch`, `set_daemon_config_request`)
  ignores `skills.selection`: upstream's patch schema passes an unknown key through and the config
  store keeps only the fields it supports (`pickSupportedPatchFields` in `daemon-config-store.ts`),
  so the request succeeds, answers with the selection as it was and changes nothing on disk.
  `config.get` (`get_daemon_config_request`) still reports `skills.selection`. The selection is set
  from the app's skill settings (`agent.skills.save_selection.request`) or in `config.json`.
  Upstream's own case in `orchestration-skills/internal/selection-store.test.ts` ("does not expose
  selection through the generic config patch path") stands as upstream wrote it.
- **A plugin reload.** A reload (`paseo plugin reload`, the app's Reload, `plugin.reload.request`)
  is upstream's (`reloadPlugin` in `plugins/index.ts`), in this order: the plugin's recorded error is
  cleared; the running instance is stopped (`shutdown`, then SIGTERM after 2 s and SIGKILL 2 s later,
  `plugins/runtime.ts`); then the source is read, checked and compiled and the new instance is
  launched and its `contribute` run (`startPlugin`, `loadDirectoryPlugin`); then the plugin is ready.
  - **A source that does not build.** The reload fails with the build's error, and the old instance
    is already gone: the plugin stays down, `paseo plugin ls` shows it `failed` with that error, its
    RPCs answer `Plugin is not available: <id>`, and no hook, event or agent tool of it runs. Its owner
    recovers by putting a source that builds in place (the fix, or the last good checkout) and
    reloading again; the plugin is then `running` with the new instance.
  - **How long no instance runs.** From "Stopping plugin" to "Plugin ready" in the daemon's own log,
    measured on `v0.15.4-sw.3` and not again on 0.16: on the Linux box, that stack's built daemon reloading Seatwork 2.4.0 in a fresh home (its setup
    screen only, no room) took 2.64 to 4.35 s over five reloads, of which the stop took 0.08 to 0.10 s
    and the build and start the rest. The build is inside the gap. Not measured on Windows.
  - **What a reload does in the gap.** From the old instance's stop until the new one is ready, the
    plugin is absent: lifecycle events are not delivered (a turn that ends in the gap reaches no
    instance, and the new one never hears of it); `before` hooks do not run (an agent created in the
    gap is created as if the plugin were not installed, and a session opened in the gap gets none of
    the plugin's env or tools); a plugin RPC fails with `Plugin is not available: <id>`, and
    `paseo plugin ls` shows the plugin `failed` until the new instance is ready; an agent tool call
    fails with `Tool <name> not found`, as the tools are bound to the old instance.
  - **After ready.** Each open session is stale and reopens before its next prompt while it is at
    rest, with the new instance's `agent.open.before` and tools. A busy agent keeps no plugin tools
    until its turn ends and a prompt comes; a held agent (S6) keeps none until it is at rest and a
    prompt comes, a text sent while it is held included. So reload a plugin only while the room it
    serves is quiet, with a source that builds.

## S1: a turn's result, structured

Plugins get a turn id that is unique for the agent's whole life, what the turn did when it ends, and
a turn end for every turn they saw start, including one cut by a runtime close or a daemon that
stopped without closing it.

```ts
"agent.turn.before": { agent; turnId: string | null; turn: PluginTurn };
"agent.turn.after": {
  agent; turnId: string | null; outcome: PluginTurnOutcome;
  turn: PluginTurn & { endedAt: string };
  result: PluginTurnResult | null; // null: the daemon holds none of the turn (restart, or ended before it started)
};

type PluginTurnOutcome =
  | { kind: "completed" }
  | { kind: "failed"; error: { message: string; code?: string } }
  | { kind: "canceled"; reason: string; cause?: PluginTurnCutCause }; // cause: only on a daemon cut
const PLUGIN_TURN_CUT_CAUSE = {     // runtime value, exported from @getpaseo/plugin/server
  agentClosed: "agent_closed", agentReloaded: "agent_reloaded",
  turnSuperseded: "turn_superseded", daemonRestarted: "daemon_restarted",
} as const;

interface PluginTurn { id: string; startedAt: string } // id = `${providerTurnId}@${startedAt}`
interface PluginTurnItem { item: AgentTimelineItem; timestamp: string; seqStart: number; seqEnd: number }
type PluginPromptSource =
  | { kind: "person" }
  | { kind: "plugin"; pluginId: string }
  | { kind: "agent"; agentId: string; event: AgentMessage["event"] };
interface PluginTurnPrompt { text: string; messageId: string | null; source: PluginPromptSource; timestamp: string }
interface PluginTurnResult {
  finalText: string | null;     // last assistant message, without Codex's "\n\n---\n\n" opener
  prompts: PluginTurnPrompt[];  // latest 20
  items: PluginTurnItem[];      // the turn's latest projected entries: ≤ 100, ≤ ~256 KB
  omittedItems: number;
  rows: { epoch: string; startSeq: number; endSeq: number } | null; // page the whole turn with timeline.refetch
}
```

- A turn the daemon cuts ends with `outcome: { kind: "canceled", reason, cause }`. `cause` is
  `agent_closed` (the runtime closes, as at daemon shutdown, with the turn still running),
  `agent_reloaded` (a turn the provider started on its own after a reload refused or canceled the
  running one and before the old session closed), `turn_superseded` (a new turn started without an
  end for the last), or `daemon_restarted`. A provider or person cancel has no `cause`.
  `daemon_restarted` is emitted once at startup, after plugins start and before connections are
  accepted, for each agent record that still names a running turn; the record then drops it.
- The agent record keeps `activeTurn: { turnId, startedAt }` while a turn runs, so the restart end
  carries the same `turn.id` plugins saw at the start.
- A tool call item in `items` whose command failed carries its exit code in `detail.exitCode`: from
  the provider, else read from Claude's "Exit code N" failure text. App timelines are unchanged.
- A prompt's `plugin` source comes from the plugin's daemon session: `send_agent_message_request`
  from a `plugin:<id>` client notes its `messageId` (the latest 256). A text a plugin delivers
  through S3 is a `plugin` prompt with its delivery `messageId`.

- **`timeline`.** Upstream 0.16.0 took the deprecated `timeline` field out of `agent.turn.after`'s
  type, and S1 does not add it back. The daemon's runtime still adds `timeline: []` to every
  `agent.turn.after` a plugin process receives (`plugins/runtime.ts`, `COMPAT(pluginTurnTimeline)`,
  upstream's, to be removed after 2027-05-31); a plugin reads `result` instead.

**Why upstream does not give it.** Upstream's turn events carry the provider's turn id, which
repeats across an agent's sessions, and no history of the turn; a turn cut by a close or a restart
has no end.

**Upstream files:** `packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
`packages/plugin/src/boundaries.test.ts`, and under `packages/server/src/server`:
`plugins/lifecycle/index.ts` (`publishAgentStream` moved to `turns.ts`), `agent/agent-manager.ts`,
`agent/agent-storage.ts`, `agent/agent-projections.ts`, `bootstrap.ts` (`emitInterruptedTurns`),
`session.ts` (a plugin session's message id), `agent/agent-manager.test.ts`;
`public-docs/plugins/hooks.md`. New: `plugins/lifecycle/turns.ts`, `plugins/turns.e2e.test.ts`,
and with S3 `plugins/turn-deliveries.e2e.test.ts`.

## S2: reload an agent's system prompt

```ts
handle.reload({ systemPrompt: string, requestId?: string }): Promise<{
  appliedTo: "live_session" | "stored_agent";
}>; // rejects with PaseoAgentReloadError { agentId, code: "agent_running" | null }
```

- An open, idle agent: its session is closed and resumed with the new prompt. Agent id, provider
  session and timeline stay. Answers `live_session`.
- An agent that is not open: the stored record's `config.systemPrompt` is replaced, and the next
  open resumes with it. Answers `stored_agent`.
- A running agent, a pending permission included, is refused with `code: "agent_running"`: a reload
  never cancels a turn. The check runs inside the agent's lifecycle mutation. A turn the provider
  starts on its own after the check ends with S1's `agent_reloaded` cut.
- The prompt is persisted with the agent record and survives a daemon restart.
- What a reload changes at the model is the provider's: the new prompt reaches the model only where
  the provider sends a system prompt when it opens the session again. Upstream's ACP provider sends
  none; S10's `systemPromptMeta` makes it send one (see S10).

Wire: `agent.reload.request { agentId, systemPrompt }` →
`agent.reload.response { appliedTo | null, code | null, error | null }`, permission `workspace.write`.

**Why upstream does not give it.** Upstream's `reload({ requestId })` refreshes a session with the
config it has and cancels a running turn; nothing changes a live agent's system prompt.

**Upstream files:** `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client.ts`,
`packages/client/src/index.ts`, and under `packages/server/src/server`: `agent/agent-manager.ts`
(`refuseInFlightRun`), `session.ts`, `authorization/operation-permissions.ts`. New:
`agent/agent-reload.ts`; tested in `plugins/plugin-sdk-seams.e2e.test.ts`.

## S3: plugin delivery to an agent, by when it should land

A plugin hands the daemon a text for an agent and says when it lands. The daemon keeps it until
then, so the plugin neither polls the agent's state nor steers a running turn.

```ts
// @getpaseo/client, on the agent ref (agents.ref(id))
deliver(text: string, options: { when: "idle" | "now"; messageId?: string }): Promise<{
  messageId: string;
  status: "dispatched" | "queued";
}>; // refused: PaseoAgentDeliveryError { agentId, code: AgentDeliveryRefusal | null }
type AgentDeliveryRefusal =
  | "agent_not_found" | "agent_archived" | "agent_internal" | "queue_full" | "text_too_long";
```

- `idle` starts a turn when the agent is at rest; while a turn runs it waits for the turn to end and
  then starts its own. It never steers. Several waiting `idle` texts of one plugin go in one turn,
  joined by a blank line, with the first one's `messageId`.
- `now` interrupts the running turn (a stop order) and starts a turn with the text.
- The agent reads the text verbatim, as upstream's plugin `send` gives it. The sender is the
  plugin: the daemon takes its id from the plugin's session, never from the request.
- Bounds: at most 50 waiting texts per agent and 32,000 characters per text. A text for an archived
  or missing agent is refused, and archiving an agent drops its queue. A plugin reads a refusal by
  its `code`.
- A repeated `messageId` starts no turn and gets the first delivery's status back; the last 50
  dispatched ids per agent are kept beside the waiting texts.
- Waiting texts are kept in `$PASEO_HOME/plugin-deliveries.json` and survive a restart; a text
  leaves the file when a turn carrying it has started. No expiry and no withdrawal.

**Why upstream does not give it.** Upstream's `send` steers or interrupts a running turn, and its
agent-to-agent queue only steers and lives in memory: a plugin that must not cut a turn has to poll
the agent's state.

**Upstream files:** `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client.ts`,
`packages/client/src/index.ts`, and under `packages/server/src/server`: `session.ts`,
`websocket-server.ts`, `bootstrap.ts`, `authorization/operation-permissions.ts`, and the session
test stubs (`test-utils/session-stubs.ts`, `session.test.ts`, `session.workspace-git-watch.test.ts`,
`session.workspace-resolution-invariants.test.ts`, `session.workspaces.test.ts`,
`snapshot-mutation-ownership.test.ts`, `wire-compat.test.ts`). New:
`packages/protocol/src/agent-delivery.ts`, `agent/plugin-delivery/index.ts`,
`agent/plugin-delivery/store.ts`, `plugins/delivery.e2e.test.ts`.

## S4: a plugin acts outside hooks

```ts
interface PluginServerContext {
  paseo: PaseoApi; // the plugin's own connected client, the one hooks and handlers get
  seams: readonly string[];
}
handle.update({ name?: string, labels?: Record<string, string> }): Promise<void>;
handle.delete(): Promise<void>; // the agent and its stored records, as `paseo delete`
paseo.projects.remove(projectId, requestId?): Promise<{ removedWorkspaceIds: string[] }>;
paseo.schedules.list(): Promise<PaseoSchedule[]>; // heartbeats included
paseo.schedules.delete(scheduleId): Promise<void>;
```

- `update` sets the name and adds labels as given.
- `delete` sends `delete_agent_request`: the agent is closed, its record removed and its timeline
  dropped, archived or not.

A plugin gets its client and the seam list from its start, and the agent, project and schedule
calls it needs there.

**Why upstream does not give it.** Upstream gives a plugin its client only inside hooks and
handlers, and its SDK has no agent update or delete, project removal or schedule list.

**Upstream files:** `packages/plugin/src/server/contracts.ts`,
`packages/server/src/server/plugins/plugin-process.ts`, `packages/client/src/index.ts`,
`packages/client/src/index.test.ts`. New: `plugins/seams.ts`; tested in
`plugins/plugin-sdk-seams.e2e.test.ts`.

## S5: the create hook knows the new agent; an opening keeps env

```ts
interface PluginAgentCreateRequest {
  agentId: string; // the id the new agent will have
  parentAgentId: string | null; // the agent creating it, from the paseo.parent-agent-id label
  labels: Record<string, string>;
  config: AgentSessionConfig;
  env?: Record<string, string>;
  metadata?: Record<string, JsonValue>; // upstream's
  notifyOnFinish: boolean; // whether the creating agent hears when this one finishes
  finishReportedBy?: string; // who reports the finish instead: a display name, 1-64 chars
  promptSource?: "full" | "id"; // how the first prompt names its creator; "full" by default
}
interface PluginSessionOpenRequest {
  /* as upstream */ persistEnv?: string[]; // keys of env Paseo keeps
}
```

- A hook's result follows upstream's rule for these hooks: a field it leaves out is unchanged. A
  result may be the whole request with its changes, or only the fields it sets; the next hook and
  the create read the request with those changes. It may leave out any field. `agentId`,
  `parentAgentId` and `labels` it may only read: one that changes any of them refuses the create
  ("agent.create.before hooks cannot change the agent id, parent or labels"). `notifyOnFinish`,
  `finishReportedBy`, `promptSource` and `metadata` it leaves out keep what it was handed, an
  earlier hook's change among them. Throwing refuses the create; an agent creating through
  `create_agent` gets the error as the tool's error.
- The `notifyOnFinish` the hooks return decides whether the finish notice is registered, and
  `create_agent`'s reply follows it. With `finishReportedBy`, the reply names who will report and
  tells the creator not to poll, where upstream's sends it to `get_agent_status`.
- `promptSource: "id"` leaves the creator's title out of the first prompt's envelope; the id stays.
- `persistEnv` on `agent.open.before` names keys of the hook's `env`, each of which must be in it;
  a result that leaves `persistEnv` out keeps the keys the request came with. Paseo stores them as
  `persistedEnv` in the agent's record and gives them back in `request.env` on resume and refresh. A
  hook names no secret in `persistEnv`: the record is a plain JSON file.

**Why upstream does not give it.** Upstream's create hook sees `config`, `env` and `metadata`, so it
cannot tell who creates or settle the finish notice; upstream keeps a create's env (`launchEnv`) but
none of an opening's. Upstream's rule that a result may leave fields out (`PluginHookRequestResults`)
took the place of S5's own read-only fields: S5 puts its fields under that rule and adds none beside it.

**Upstream files:** `packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
and under `packages/server/src/server`: `plugins/lifecycle/index.ts` (the create and open entries of
`validateBeforeResult`), `agent/agent-manager.ts`, `agent/agent-prompt.ts`, `agent/agent-storage.ts`,
`agent/agent-projections.ts`, `agent/create-agent/create.ts`, `agent/tools/paseo-tools.ts`,
`agent/mcp-server.test.ts`; `public-docs/plugins/hooks.md`. New: `plugins/lifecycle/session-env.ts`,
`agent/create-agent/prompt-source.ts`, `plugins/lifecycle/agent-create-results.test.ts`,
`plugins/agent-create-hook.e2e.test.ts`.

## S6: an agent with background work still running is not finished

A turn that ends with Claude's background shells, Monitors, sub-agents or workflows still running
leaves the agent `running`, and plugins get one `agent.finish.after` when it is at rest.

```ts
"agent.finish.after": { agent: PluginHookAgent; outcome: PluginFinishOutcome }; // legacy name agent.finished
type PluginFinishOutcome =
  | { kind: "idle" }
  | { kind: "stopped" } // a person's Stop
  | { kind: "error"; error: { message: string } };

// the daemon's session contract (agent/agent-sdk-types.ts)
interface AgentSession { hasPendingBackgroundWork?(): boolean } // absent: never pending
type AgentStreamEvent = /* … */ | { type: "background_work_settled"; provider: AgentProvider };
```

- **The hold.** Where the manager would make an agent idle after a turn, it keeps it `running`
  while `hasPendingBackgroundWork()` is true (`agent/finish-hold.ts`). So everything that means done
  waits: the creator's finish notice, the `idle` state and `finished` attention, S3 `idle`
  deliveries, `wait_for_agent`. `agent.turn.after` still comes for every turn. A failed turn is not
  held.
- **The release.** The turn the work wakes ends with nothing pending; or the session sends
  `background_work_settled` and nothing is pending when the manager reads it (the session's events
  wait their turn, and new work may have started since); or the runtime exits (outcome `error`); or
  a person stops the agent, which releases it at once (outcome `stopped`). A send that would
  interrupt is no Stop: a held agent has no turn to cut, so its turn starts at once and the hold
  carries on past it. A rewind stops a held agent first, as it stops a running turn, so the agent
  comes to rest `stopped` before the provider retires the process that ran the work.
- **A Stop** marks the agent's next finish `stopped` and holds nothing past its turn. A Stop that a
  close cuts short (`kill_agent`, a delete) ends with the session: a reopened agent's work holds
  it again.
- **`agent.finish.after`** fires on each running→idle and running→error edge, never for internal
  agents, after the `agent.turn.after` of the turn that made the edge.
- **Claude.** The session counts a task from the `background_tasks_changed` roster until its
  `task_notification`, with its own instance of upstream's reader (`runtime-safety.ts`), leaving out
  tasks Claude flags `ambient` or `awaited`. Shells, Monitors, sub-agents and workflows all count; a
  cron or a `ScheduleWakeup` is not in the roster and holds nothing. A CLI that sends no roster never
  holds. The hold ends only on facts, never on silence: a background shell that never ends (a dev
  server) holds the agent until a person's Stop, an archive, the runtime's exit or a daemon restart.
  The count resets at each query start, on runtime exit and on close.
- **Other providers hold nothing.** A session without `hasPendingBackgroundWork` is never pending.
  Upstream from 0.16.0 keeps a background-work inventory for every provider (`agent/background-work/`,
  the `background_work` stream event) and holds nothing with it. Codex's lists one kind, a shell
  process that outlived its turn (`thread/backgroundTerminals/list`, polled while not empty), and
  cannot tell a build that will end from a server that never does; it is read by a request the turn's
  end starts, so it is not current at that end; and nothing shows Codex starting a turn to report a
  terminal's end. So a Codex agent is finished at its turn's end, as upstream has it.
- The finish notice and S3 read the release: an idle state after a held turn end is the finish, and
  S3 looks again at a turn's end event.
- Upstream's idle runtime release and stale plugin-session reopen both skip a held agent: it is
  `running`.

**Why upstream does not give it.** Upstream's Claude provider reports its background tasks as an
inventory, and the agent still goes idle, and its creator hears it finished, while work it started
still runs. Upstream's Claude inventory also differs from what holds: it leaves out sub-agent and
workflow tasks (they are its sub-agent track), keeps `ambient` and `awaited` ones, and drops a task
once it leaves the roster, before its notification arrives.

**Why a provider file changes.** Only the Claude provider sees the SDK's messages. Its edit is a
field, one method, four one-line calls, and in `runtime-safety.ts` a set of quiet tasks with its
reader and `hasPendingWork()`; the logic is in `pending-work.ts`.

**Upstream files**, under `packages/server/src/server` unless named: `agent/agent-manager.ts`,
`agent/agent-sdk-types.ts`, `agent/provider-registry.ts`, `agent/plugin-delivery/index.ts`,
`agent/finish-subscriptions/internal/observation.ts`, `agent/providers/claude/agent.ts`,
`agent/providers/claude/agent.runtime-exit.test.ts`, `agent/providers/claude/runtime-safety.ts`,
`plugins/lifecycle/turns.ts`, `plugins/lifecycle/handlers.test.ts` (the legacy name),
`packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
`docs/agent-lifecycle.md`, `public-docs/plugins/hooks.md`. New: `agent/finish-hold.ts`,
`agent/providers/claude/pending-work.ts`, `plugins/agent-finished.e2e.test.ts`,
`agent/providers/claude/agent.background-work.test.ts`,
`agent/providers/claude/runtime-safety.pending-work.test.ts`, and the Claude 2.1.283 captures in
`agent/providers/claude/test-fixtures/claude-2.1.283/` (from a project by sting8k, MIT, `NOTICE` beside them).

## S7: an agent tool may load up front, and on Codex run without approval

```ts
interface AgentToolDefinition {
  /* … */ alwaysLoad?: boolean;
  preapproved?: boolean;
}
```

- **`alwaysLoad`.** The tool is listed on Paseo's MCP server with `_meta["anthropic/alwaysLoad"]`,
  so Claude Code loads it up front instead of deferring it behind its tool search, while Paseo's
  other tools stay deferred. Codex chooses exposure per MCP server only: when a session opens with a
  marked tool, Paseo hands the provider `eagerPaseoTools` in the launch context and Codex gets
  `omit_tools_from = ["code_mode"]` on the injected `paseo` server, so every tool of that server,
  Paseo's own included, is listed directly instead of in code mode's deferred tools.
- **`preapproved`, Codex only.** Paseo collects the marked tools' names when a session opens
  (`preapprovedPaseoTools` in the launch context) and Codex gets
  `mcp_servers.paseo.tools.<name>.approval_mode = "approve"`, one entry per marked tool, so the tool
  runs without Codex's approval prompt, and under approval policy `never` runs at all. Paseo's own
  tools and unmarked plugin tools keep Codex's rules. Other providers ignore it.
- Both are taken when a session opens.

**Why upstream does not give it.** Claude Code defers every tool of the injected `paseo` server,
and Codex in code mode lists them only inside `exec`; Codex asks before every call to that server's
tools, and `toolPolicy.preapproved` cannot name it.

**Upstream files:** `packages/plugin/src/server/agent-tools.ts`, and under
`packages/server/src/server`: `plugins/agent-tools.ts`, `agent/agent-manager.ts` (marked tools to the
launch context), `agent/agent-sdk-types.ts`, `agent/mcp-server.ts`, `agent/tools/plugin-tools.ts`,
`agent/tools/types.ts`, `agent/providers/codex-app-server-agent.ts`,
`agent/providers/codex-app-server-agent.test.ts`, `plugins/agent-tools.e2e.test.ts`;
`public-docs/plugins/hooks.md`. New: `agent/tools/eager-tool-meta.ts`,
`agent/tools/preapproved-tools.ts`, `plugins/agent-tool-approval.e2e.test.ts` and, with S8,
`plugins/codex-offered-tools.e2e.test.ts` (both run a real Codex app-server on a stub Responses
endpoint and skip without `codex`).

## S8: Codex provider options take `features.goals`

A Codex provider's options may set `features.goals`. Paseo sends the options as the thread's config
at `thread/start`, `thread/resume` and `turn/start`, and the config a thread starts or resumes with
outranks Paseo's `--enable goals` launch flag, so `false` keeps goals off for that agent alone. An
open agent takes a change at its next opening.

**Why upstream does not give it.** Paseo launches every Codex app-server with `--enable goals`,
which outranks the user's config, and its strict options schema refused `features.goals`.

**Upstream files:** `packages/server/src/server/agent/providers/codex/options.ts`,
`public-docs/sdk/provider-options.md` and `.zh-CN.md`. Tested in `plugins/codex-offered-tools.e2e.test.ts`.

## S9: a Claude turn that failed on an API error carries Claude Code's kind of error

Upstream (#8480) fails a Claude turn that Claude Code ends with an `is_error` result (a plan's limit,
a rate limit, an overload, a refused sign-in or model): `turn_failed` with Claude Code's result text.
The assistant frame before that result names the error's kind (`error: "rate_limit"`), and upstream
uses the frame only to withhold its text. S9 keeps the kind: the failed turn's `code` is that kind,
as the SDK's `SDKAssistantMessageError` names it, none mapped or judged: `authentication_failed`,
`oauth_org_not_allowed`, `account_on_hold`, `verification_required`, `billing_error`, `rate_limit`,
`overloaded`, `invalid_request`, `model_not_found`, `server_error`, `unknown`, `max_output_tokens`,
`cloud_credential_error` (SDK 0.3.326, which 0.16.2 pins; 0.3.246 named the same less
`verification_required` and `cloud_credential_error`). A kind the SDK adds reaches the code with no
change. The test that lists every kind (`satisfies Record<SDKAssistantMessageError, true>`) is not
type-checked: the server's typecheck leaves test files out, so its list is read against `sdk.d.ts` at
each SDK change.

```ts
// agent.turn.after, for a turn Claude Code ended on an API error
outcome: { kind: "failed"; error: { message: string; code?: string } } // code: the kind, else upstream's
```

- The kind comes from the last main-thread assistant frame before the result, as Claude Code's own
  result does: Claude Code sets the result's `is_error` and error text from its last main-thread
  API-error frame, clears them on a user frame, and lets a stream frame change only `stop_reason`.
  So a later assistant or user frame lets the kind go, a stream frame does not, a sub-agent's frame
  names nothing, and each result takes it.
- It wins over upstream's `code` (the digits of a "code N" in the text). Where the error frame names
  no kind, upstream's code stands, as it does for a result with an error subtype
  (`error_during_execution`, …) and for a thrown SDK error (the process exited, a transport error).
- Read from the Claude Code build that SDK 0.3.246 bundles, not run: how the result follows the
  frames, and which text carries which kind. From records: the error frame's shape (`<synthetic>`
  model, `stop_sequence`, one text block), for `rate_limit` and `server_error` only, in transcripts
  of Claude Code 2.1.310 and 2.1.321. No result frame was captured; its shape is the SDK's type.
- `message`, the agent's `lastError`, `agent.finish.after`'s `{ kind: "error", error: { message } }` and
  the usage reported before the failure are upstream's. The finish carries no code. The result's
  `api_error_status` is not read.

**Why upstream does not give it.** A plugin gets only Claude Code's text, and tells a quota from a
refused account or a passing fault by its words. Texts read differently by words than by kind:
"You're out of usage credits · resets …" (a quota), "Login expired · Please run /login" (a refusal),
"API Error: The model has reached its context window limit." (`max_output_tokens`, a passing fault).

**Why a provider file changes.** Only the Claude provider sees the SDK's frames. Its edit is an
import, a field, one call where each main-thread frame is read, and, where upstream builds the
failed turn, the kind taken and laid on it; the logic is in `api-error-kind.ts`.

**Upstream files:** `agent/providers/claude/agent.ts`, `plugins/agent-finished.e2e.test.ts` (with S6).
New: `agent/providers/claude/api-error-kind.ts`, `agent/providers/claude/agent.api-error-kind.test.ts`.

## S10: a custom ACP provider's session options

An ACP provider may set four more keys in its `options` (or the older `params`), beside upstream's
`auto_accept`, `supportsMcpServers` and `clientCapabilities`: a custom provider that
`extends: "acp"` (tested), and, read and not run, the built-in `copilot` and `cursor` providers and a
provider that extends one of them, because the registry hands every provider's configured options to
its sessions. They serve any ACP agent; Paseo's code names none.

```ts
systemPromptMeta?: string; // a dotted path of non-empty keys in a session request's `_meta`
sessionMeta?: Record<string, unknown>; // merged into that `_meta`
failOnStopReasons?: string[]; // stop reasons that fail the turn; "cancelled" is refused
additionalDirectories?: string[]; // absolute paths, the session's additional workspace roots
```

```json
"providers": {
  "example-acp": {
    "extends": "acp",
    "label": "Example ACP agent",
    "command": ["example-agent", "--acp"],
    "options": {
      "systemPromptMeta": "example.systemPrompt",
      "sessionMeta": { "example": { "disabledTools": ["run_workflow"] } },
      "failOnStopReasons": ["refusal"],
      "additionalDirectories": ["/srv/agent-folders/reviewer"]
    }
  }
}
```

- `systemPromptMeta`: the agent's system prompt goes at that path in the `_meta` of the agent's
  `session/new`, `session/load` and `session/resume`, composed as other providers compose it: the
  agent's `systemPrompt`, then the daemon's appended prompt, a blank line between (tested on all
  three at the provider; that the daemon puts its appended prompt in a reopened session's config is
  read, `prepareSessionConfig` in `agent-manager.ts`). An agent with no
  system prompt gets nothing at the path. Whether the agent reads it there is the agent's: ACP names no
  field for a system prompt.
- S2 then works for such an agent as for any: an open, idle agent's session is closed and loaded (or
  resumed) with the new prompt at the path; one that is not open takes it at its next open; a running
  one is refused with `agent_running`. Without `systemPromptMeta` a reload still answers as S2 says,
  but nothing the ACP agent reads changes.
- `sessionMeta`: merged into `_meta` on every request that opens a session: the agent's new, load and
  resume, and the probes' (the catalog's `session/new`, the draft controls' `session/new`, the import
  list's `session/load`, the diagnostic's `session/new`). A probe has no system prompt and gets
  `sessionMeta` alone. Where both name a key, the prompt's value wins; objects merge deeply, as
  provider options do. Other requests (`session/prompt`, `session/cancel`, `session/set_*`,
  `session/list`, `session/close`) carry no `_meta` of S10's. A custom provider whose id is `cursor`,
  `kimi`, `kiro` or `traecli` gets upstream's class for that agent, which does not hand the configured
  options to its diagnostic probe: that one probe goes without `sessionMeta`.
- `failOnStopReasons`: a prompt response whose `stopReason` is listed ends the turn as `turn_failed`
  with `code: "acp.<stopReason>"`. Its message is the turn's last assistant message, the text upstream
  shows as the turn's answer, or `The agent stopped the turn: <stopReason>` when the turn wrote none;
  its `diagnostic` is built as for upstream's failed ACP turns. Any other stop reason takes upstream's
  path: `cancelled` cancels, the rest complete.
- `additionalDirectories`: sent as ACP's top-level `additionalDirectories` field (additional workspace
  roots; `cwd` stays the working folder) on the agent's own `session/new`, `session/load` and
  `session/resume`, the requests of these three that take the field. A probe is no agent's session
  and gets none, so nothing an agent loads from such a folder (hooks, agent definitions) runs for a
  probe. Each path must be absolute (`path.isAbsolute`); an empty list sends nothing. It is sent as
  set, whether or not the agent advertises `sessionCapabilities.additionalDirectories`: an agent that
  does not take the field ignores it or refuses the request, as it does any field it does not know.
  The SDK this tree pins (0.17.1) predates the field: its client sends the key as given and its
  agent side keeps it (`looseObject`); its types do not name it.

```ts
// agent.turn.after, for a turn that ended on a listed stop reason
outcome: {
  kind: "failed";
  error: {
    message: string;
    code: "acp.refusal";
  }
}
// agent.finish.after: { kind: "error", error: { message } }, no code, as for any failed turn
```

- With none of the four set, every request is upstream's to the byte (no `_meta` and no
  `additionalDirectories` key) and every stop reason takes upstream's path. Upstream's ACP tests
  stand untouched.
- A plugin lays such a provider through the config patch: `ProviderOverrideSchema` takes `options`
  as a record of unknown values, so no protocol change. The keys are checked where they are used, in
  the registry, which knows the provider's id: a bad value is accepted by the patch and refused with
  `ACP provider "<id>": option "<key>" is not valid: <the validator's message>` (several, joined by
  `; `). The provider's configured value is checked wherever it is read, so the providers snapshot
  shows that error and a create is refused with it before any session opens; an agent's own value is
  checked at its create. Upstream's own keys keep upstream's error.

**Why upstream does not give it.** Upstream's ACP provider opens sessions with `cwd` and `mcpServers`
alone: an agent's system prompt never reaches an ACP agent, so S2's reload changes nothing it reads,
and fields an agent takes in `_meta` cannot be set. It hands an ACP session no additional directory
from anything (a workspace, a config field), so a folder an agent loads hooks or agent definitions
from can only be the working folder. Every stop reason but `cancelled` completes the
turn, so an agent that reports a refusal (an exhausted quota among them) by its stop reason gives a
completed turn with its text as the answer.

**Why a provider file changes.** What S10 carries lives in the ACP provider alone: it builds the
session requests and reads the prompt response. In `acp-agent.ts`: an import, `_meta` spread into
the seven requests that open a session (with the additional directories on the agent's own three),
the value handed down two private calls to the import probe's load, a field set from the options,
one call where each event is pushed and one where the prompt response is read. In
`generic-acp-agent.ts`: a field that carries the configured options to the diagnostic probe. In
`acp-options.ts`: the schema entries. The logic is in `acp-session-options.ts`.

**Upstream files:** under `packages/server/src/server`: `agent/providers/acp-agent.ts`,
`agent/providers/acp-options.ts`, `agent/providers/generic-acp-agent.ts`,
`agent/provider-registry.ts` (the configured options to the ACP client, and S10's options checked by
the provider's id); `public-docs/plugins/hooks.md`. New: `agent/providers/acp-session-options.ts`;
tested in `agent/providers/acp-session-options.test.ts` and `plugins/acp-session.e2e.test.ts`, on a
stub agent, `agent/providers/test-utils/fake-acp-session-agent.mjs`.

## S11: a custom ACP provider may declare its modes; a plugin may list an ACP program once

A provider that `extends: "acp"` may give its modes in its config, beside `models`. With both given,
its catalogue is what the config says, and nothing of a lay, a listing, a warm-up or a refresh starts
its program, however many folders the daemon knows. Paseo's code names no agent.

```ts
// ProviderOverrideSchema (packages/protocol/src/provider-config.ts), beside models
modes?: Array<{ id: string; label: string; description?: string; isDefault?: boolean }>; // id, label non-empty
```

```json
"providers": {
  "example-acp": {
    "extends": "acp",
    "label": "Example ACP agent",
    "command": ["example-agent", "--acp"],
    "models": [{ "id": "example-large", "label": "Example large", "isDefault": true }],
    "modes": [
      { "id": "careful", "label": "Careful", "description": "asks before it edits" },
      { "id": "free", "label": "Free", "isDefault": true }
    ]
  }
}
```

- **What upstream does.** A provider whose config gives replacement `models` skips model discovery,
  but a provider with no static modes still has its catalogue made by the client's `fetchCatalog`
  ("if modes are dynamic, probe for modes"), which for an ACP client starts the program, sends
  `initialize` and `session/new`, and closes it. A custom ACP provider is built with `modes: []`
  and its config had no way to give any, so it was always probed. The snapshot manager keeps an ACP
  provider's catalogue per folder (the ACP client gives no shared key) and, at a config change, warms
  the changed provider in every folder it knows, four at a time: one start per folder at each lay.
- **With `modes` and `models`:** the provider's modes are the declared ones, `{ id, label }` plus
  `description` when given; its default mode is the first marked `isDefault`, else none. The
  registry takes the static-modes path it already has for providers with static modes: the
  catalogue is the config's models (with `additionalModels` merged, as upstream) and these modes,
  and the default mode is asked of the client's `resolveDefaultModeId`, which an ACP client does not
  have. Nothing else on the way starts the program: the availability check finds the command on
  the PATH without running it, and the ACP client gives no catalogue key. Proven by a stand-in
  program that counts its starts, through a test daemon and the config patch a plugin sends: 0 starts
  at the lay, the listings and models and modes of six folders, a refresh of one folder and one of
  the settings; the same provider without `modes`, 13.
- **With `modes` and no `models`:** the program is still probed, for its models, as upstream; the
  catalogue's modes are then the probe's, as for any provider with static modes and no replacement
  models, and the default mode shown is the declared one.
- **With `modes: []`:** the config declares that the agent has none. With `models` too, nothing
  starts the program, as above; the catalogue's modes are empty, and a create that names a mode is
  refused (`Invalid mode`), as for any mode not declared. Upstream's create already reads an empty
  list as "none" and an absent one as "unknown". Proven on the same stand-in: 0 starts, the same
  provider without `modes` 13.
- **Without `modes`:** upstream's behaviour; upstream's registry, snapshot and ACP tests stand
  untouched.
- **A live agent is not changed.** An agent created on such a provider starts its program once, opens
  its own session, and takes its modes and models from that session, as upstream. A create's
  `modeId` is checked against the catalogue, here the declared modes: a mode the agent has but the
  config does not declare is refused (`Invalid mode`), a declared one passes and is set on the
  session. A create's model is not checked against the catalogue (only a hub's validation does);
  the session applies it if the agent reports it or the config lists it.
- **What still starts the program, on a person's act alone:** the provider's diagnostic (its
  `--version` and an ACP probe, from the app's provider settings) and the import list and the
  onboarding's project suggestions (a probe that lists sessions). The draft controls (the app's new
  agent form, or an agent's `inspect_provider`) start it only for a provider whose id is `cursor`,
  whose upstream class has a config feature; the generic client answers them from data.
- **On any other provider `modes` is ignored**: the key is read only where a custom ACP provider is
  built. A refusal would have to sit in `ProviderOverridesSchema`'s refinement, which the patch does
  not run and which fails the whole config file at load; a built-in's modes are its own.
- **A daemon without S11** takes a patch with `modes` without a word: the reply and `config.get` show
  the key until the daemon restarts, `config.json` drops it, and the registry ignores it, so the
  provider is probed as upstream. A plugin checks `S11` before it counts on the key.

**A plugin's listing of an ACP program.** With its lists declared, a provider is never started to
list them, so a plugin learns what an agent offers today only by asking for it. One call starts an
ACP program once and answers what one session of it gives:

```ts
const answer = await paseo.providers.probeAcp({
  command: ["example-agent", "--acp"], // program and arguments, as a provider entry gives them
  env: { EXAMPLE_HOME: "/home/me/.example" }, // optional, over the daemon's environment
  cwd: "/home/me/project", // optional, absolute; the daemon's home folder when absent
  options: {}, // optional, a custom ACP provider's session options (S10), checked as a create checks them
});
// answer: { requestId, models: AgentModelDefinition[], modes: AgentMode[], defaultModeId: string | null,
//           code: "invalid_input" | "program_not_found" | "timed_out" | "failed" | null, error: string | null }
```

- **What it does.** The ACP client's own catalogue read, as `fetchCatalog` makes it: the program
  started once, `initialize`, one `session/new` in the folder, the session's models and modes read,
  the session and program closed; no prompt. The program is looked up as its spawn finds it, not
  by the client's availability check, which runs it with `--version`: a probe runs the program
  exactly once. `defaultModeId` is the mode the agent opened the session in; a model's default is
  its `isDefault`. The request is `provider.acp_probe.request` (permission `daemon.manage`),
  answered by `provider.acp_probe.response`.
- **It takes the program, not a provider id**, so it holds for an agent no provider is laid for. A
  provider laid without its lists, to be read, is probed in every folder the daemon knows, which is
  what S11 exists to stop. What any provider's config declares does not change the answer.
- **It keeps nothing.** No catalogue of the snapshot manager is read, written or dropped, no
  `providers_snapshot_update` is sent, the config is not touched.
- **Bounds.** The limit is the daemon's catalogue refresh limit (`catalogRefreshTimeoutMs`, default
  120 s, env `PASEO_PROVIDER_REFRESH_TIMEOUT_MS`). The program is ended on every path: the answer,
  a refusal, the limit. One probe runs at a time in a daemon; a second call waits for the first to
  end, then has its own limit.
- **Failures come back in the answer**, with empty lists: `invalid_input` (no program, a folder not
  absolute, options a create would refuse), `program_not_found` (the command not found; nothing started),
  `timed_out` (the limit, named in `error`), `failed` (a refused `initialize` or `session/new`, with
  the agent's own message in `error`).
- **Nothing of Paseo's sends it**: the app, the CLI and the MCP tools never do; it runs only on a
  client's or plugin's request. A daemon without S11 leaves the request unanswered (the client's
  call times out), so a plugin checks `S11` first.

**Why upstream does not give it.** A custom ACP provider's config can give its models but not its
modes, and a provider with no modes is probed for them: each lay of such a provider starts the
agent's program once per folder the daemon knows, and an agent that signs in to a service does so
at every start. Upstream lists an agent only through a provider's catalogue, kept per folder and
sent to the app; no call reads a program once on request without laying a provider and touching
that catalogue.

**Upstream files:** `packages/protocol/src/provider-config.ts` (the schema entry and its type);
`packages/server/src/server/agent/provider-registry.ts` (a field on the resolved provider, the
declared modes and default set where a custom ACP provider is built, and the static-modes path
reading them); `docs/custom-providers.md` (a row of the field table) and
`public-docs/custom-providers.md` (a paragraph under "ACP providers"). For the listing:
`packages/protocol/src/messages.ts` (the request and response and their types, in the session's
unions); `packages/client/src/daemon-client.ts` and `packages/client/src/index.ts` (the call and
`paseo.providers.probeAcp`); `packages/server/src/server/session.ts` (one case of the provider
dispatch); `authorization/operation-permissions.ts` (its permission);
`agent/provider-snapshot-manager.ts` (the probe it owns, beside the catalogue limit it shares);
`agent/providers/acp-agent.ts`, a provider file, because the catalogue read the probe reuses lives
in the ACP client alone: `fetchCatalog`'s body moves to `readCatalog`, which also gives the mode the
session opened in, and `fetchCatalog` calls it; `public-docs/sdk/reference.md` (a row). New:
`agent/acp-declared-modes.ts` and `agent/acp-probe.ts`; tested in
`daemon-e2e/acp-declared-modes.e2e.test.ts` on a stand-in program,
`agent/providers/test-utils/fake-acp-modes-agent.mjs`.

## Carried fixes

Not seams: no id in `server.seams`, and a plugin checks nothing for them.

**Windows: no console window for a CLI-started daemon.** The supervisor forks the worker with
`windowsHide: true`, so a node.exe daemon started by `paseo daemon start` shows no "Paseo Daemon"
console. Upstream file: `packages/server/scripts/supervisor.ts`.

**Agent-sent message bodies reach the model as written** (upstream's open PR #7523, author kept).
An agent's message and every notice go in the `<paseo-system>` envelope as the sender's bytes, marked
`body="raw"`; only the envelope's own tag sequence is escaped, reversibly. Upstream files:
`agent/agent-messages/envelope.ts`, `agent/agent-prompt.test.ts`,
`agent/agent-messages/delivery.test.ts`, `connected-hosts/hosts.e2e.test.ts`. It leaves the stack when
upstream fixes issue #7520.

## Tests

Every seam's tests follow the owner's rules in `docs/seatwork/test-rules/`: `test-discipline.md`,
and `test-proof-debt-audit.md` with its catalog. A test proves an outcome at the boundary that owns
it, as a plugin sees it, and is seen red before its seam; no production API, option or state has a
test as its only consumer; no test locks private call order, labels or prose, or names a removed
contract.

`*.real.e2e.test.ts` and `*.local.e2e.test.ts` start real agents and write to the user's homes, so
both Vitest configs skip them unless `PASEO_REAL_E2E=1` / `PASEO_LOCAL_E2E=1`, which the
`test:integration:real` / `:local` and `test:e2e:all` scripts set through `cross-env`. Every test file
runs in a throwaway home: `scripts/vitest-isolated-home.mjs`, the first setup file of the root and
server Vitest configs, points HOME and USERPROFILE at a fresh temp folder before the file's modules
load and clears `PASEO_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`,
`XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` (on Windows it sets
`APPDATA` and `LOCALAPPDATA` under that folder).
`test-utils/isolated-home.ts` gives a test that folder, failing if it is the account's own. Upstream
files: `vitest.config.ts`, `packages/server/vitest.config.ts`, `packages/server/package.json`,
`docs/testing.md`, `daemon-e2e/models.e2e.test.ts` (the real agy test runs only with
`PASEO_REAL_E2E=1`), `test-utils/paseo-daemon.test.ts`.
