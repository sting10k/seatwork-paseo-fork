# Seatwork seams

This fork is upstream Paseo plus additive plugin-API changes. A plugin checks a seam by its id in
`server.seams`, never by version. Each section says what the seam is, the upstream files it
touches and why upstream alone does not give it.

Every seam of this list is on branch `seatwork-021`. Git says the rest:
`git describe --tags --abbrev=0 --exclude='*-*' seatwork-021` prints the upstream tag it sits on;
`git log --oneline --reverse <that tag>..seatwork-021` lists the stack, a commit or more per seam
beside the carried fixes and the test and document commits;
`git describe --tags --abbrev=0 seatwork-021` names the newest release on it, and
`git tag --contains <a seam's commit>` every release that carries that seam. Each section's contract is its type file, named under it, and the `public-docs/` page
where there is one. Hook names are upstream's
(`agent.turn.after`, `agent.open.before`, …); the names a plugin registers through the deprecated
`server.on`/`server.before` still reach the same hooks, the fork's `agent.finished` included.

## Ids

This stack carries twelve seams, `S1` to `S12`: `S1` to `S9` with the ids `v0.15.4-sw.3` gave them,
and `S10`, `S11` and `S12`, new. This table is the only place an id of `v0.15.4-sw.1` appears; nothing in the daemon
reads one.

| v0.15.4-sw.1 | v0.15.4-sw.3                                                  | This stack                                                                 |
| ------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| S0           | gone: upstream's install-origin check refuses the update      | gone                                                                       |
| S1           | S1, without `result.toolCalls`                                | S1, without the `timeline` field (see S1)                                  |
| S2           | S2                                                            | S2                                                                         |
| S3           | S3                                                            | S3                                                                         |
| S4           | S4                                                            | S4                                                                         |
| S5           | S5                                                            | S5, on upstream's results that leave fields out                            |
| S7           | gone: the generic config patch ignores the skill selection    | gone                                                                       |
| S8           | gone                                                          | gone                                                                       |
| S9           | S6, `agent.finish.after` without `turnIds` and `omittedTurns` | S6, on Claude, and by an option on Codex and custom ACP (see S6)           |
| S11          | gone: upstream's reload stops the old instance, then builds   | gone                                                                       |
| S13          | gone: `extraArgs.settings`                                    | gone                                                                       |
| S14          | S7, without the re-attach and without `preapproved` on Claude | S7                                                                         |
| S15          | S8                                                            | S8                                                                         |
| S16          | gone                                                          | gone                                                                       |
| S18          | gone: `extraArgs.settings`                                    | gone                                                                       |
| S19          | S9                                                            | S9, cut to the kind (see S9)                                               |
| none         | none                                                          | S10, cut to `systemPromptMeta`: the tags on 0.16 carry four keys (see S10) |
| none         | none                                                          | S11, new (see S11)                                                         |
| none         | none                                                          | S12, new (see S12)                                                         |

## The seam list

`server.seams: readonly string[]` on `PluginServerContext` lists the ids this build carries:
`S1` to `S12`. The list is `packages/server/src/server/plugins/seams.ts`, one line per id; upstream
Paseo has no `seams`, so a plugin reads `server.seams?.includes("S2")`.

## What the fork leaves to upstream

- **Agent messages the fork wrote raw.** While the fork carried upstream's PR #7523, it wrote an
  agent's message into the leading envelope marked `body="raw"`. Upstream's own form of that fix
  (#11175, a trailing marker) does not read that mark: where a timeline is rebuilt from a provider's
  history, such a message holding `<`, `>` or a bare `&` shows as a person's message holding the
  envelope. No reader is carried for it; the owner chose no compatibility code.
- **Self-update.** A daemon run from a git worktree never installs the official CLI over itself:
  upstream's install-origin check (`session/daemon/install-origin.ts`) refuses the update when no
  global npm install of `@getpaseo/cli` exists ("is not installed with npm -g on this host") and when
  one of the same version does, because the running server is not inside it ("This daemon is not
  running from the npm global @getpaseo/cli install."). npm install never runs. The app still shows
  an Update button for the host; pressing it gets that refusal.
- **Claude Code settings.** A Claude provider passes Claude Code settings (`attribution`,
  `enabledPlugins`, any key) as inline JSON in `extraArgs.settings`. They reach the CLI as
  `--settings`, merged with what Paseo adds (`fastMode`, which Paseo takes from `providerOptions.fast_mode`,
  `ultracode`, `disableAllHooks`), on a new and a resumed session alike. `providerOptions.settings` still takes only `permissions` and
  `sandbox`. Tested at the CLI's arguments in `claude/agent.settings-route.test.ts`.
- **Asks under Bypass.** Upstream 0.16.1 (#9927, `claude/bypass-approval.ts`) approves unasked, in
  Bypass, only the asks Claude Code names as its own checks. An ask from a `permissions.ask` rule
  (managed policy and `providerOptions.settings` included), a hook that asks, a read block, an
  organization's limit, a question or a plan, and an ask whose reason is missing or unknown, becomes a
  pending permission: `agent.permission.before` reaches plugins for it. The fork adds nothing.
- **Codex project trust.** Nothing in the fork marks a Codex agent's folder trusted or untrusted;
  Codex's own trust rules apply.
- **In-chat provider switching.** Upstream (#11410, `switchAgentProvider` in `agent/agent-manager.ts`)
  switches an existing agent to another provider under the same id, copying its `systemPrompt` and
  opening the target with `reason: "create"` without running `agent.create.before` or
  `agent.create.after`. S12 adds a per-provider opt-out (`allowProviderSwitch: false`) so providers
  whose contracts depend on create hooks or fixed per-provider authority refuse in-chat switches out
  of or into them while ordinary providers keep switching normally; S1/S5/S6 invariants stay held
  across ordinary switches and their crash recovery (`closeLiveSessionForSwitch`,
  `reconcilePendingProviderSwitchUnlocked`, and `interruptRunForSwitch`).
- **ACP MCP capability filtering.** Upstream (`acpMcpServers` in `agent/providers/acp-agent.ts`)
  withholds HTTP MCP servers from `session/new` / `session/load` / `session/resume` when the ACP
  agent reports `mcpCapabilities.http === false`. The fork adds nothing.
- **The skill selection.** Nothing in the fork lets a plugin change which of Paseo's orchestration
  skills are installed. The generic config patch (`paseo.config.patch`, `set_daemon_config_request`)
  ignores `skills.selection`: upstream's patch schema passes an unknown key through and the config
  store keeps only the fields it supports (`pickSupportedPatchFields` in `daemon-config-store.ts`),
  so the request succeeds, answers with the selection as it was and changes nothing on disk.
  `config.get` (`get_daemon_config_request`) still reports `skills.selection`. The selection is set
  from the app's skill settings (`agent.skills.save_selection.request`) or in `config.json`.
  Upstream's own case in `orchestration-skills/internal/selection-store.test.ts` ("does not expose
  selection through the generic config patch path") stands as upstream wrote it.
- **The agent tools' endpoint.** Upstream serves `/mcp/agents` (`bootstrap.ts`: `createMcpHandler`
  of `@modelcontextprotocol/server`, through `toNodeHandler` of `@modelcontextprotocol/node`) to a
  client of protocol `2026-07-28` by that version's per-request envelope, and to a client of a 2025
  version statelessly, the library's `legacy` serving. Each request builds the caller's server afresh
  from its `callerAgentId`, so the tools it is offered, S7's `_meta` and its provider's tool policy are
  the same in both. A call of a tool the caller is not offered is an error of the MCP call
  (`Tool <name> not found`). Every request is authenticated first, before any MCP processing
  (#12599, `resolveAgentMcpCaller` in `auth.ts`): the capability token the daemon gives each agent it
  launches with Paseo's tools makes the caller that agent, and a `callerAgentId` naming another agent
  is refused with 403; the daemon's local credential (`$PASEO_HOME/local-credential`) or its password
  makes an owner caller, which `callerAgentId` names; any other request is refused with 401, whether
  or not the daemon has a password.
  Agents reach it at a loopback address the daemon owns (`loopback-agent-endpoint.ts`, #11144): the
  primary listener when it is TCP on a loopback or wildcard address, else a server of its own on
  `127.0.0.1` that serves only `/mcp/agents` and `/api/terminal-activity` to a loopback peer naming a
  loopback host.
  The fork adds nothing; its proofs that a client of either version gets the same, and is refused
  the same without a credential, are in `plugins/agent-tools.e2e.test.ts`.
- **A plugin reload.** A reload (`paseo plugin reload`, the app's Reload, `plugin.reload.request`)
  is upstream's (`reloadPlugin` in `plugins/index.ts`), in this order: the plugin's recorded error is
  cleared; the running instance is stopped (`shutdown`, then SIGTERM after 2 s and SIGKILL 2 s later,
  `plugins/runtime.ts`); then the source is read, checked and compiled (in a node process of its
  own, `plugins/compiler.ts`, which changes nothing of this order) and the new instance is
  launched and its `contribute` run (`startPlugin`, `loadDirectoryPlugin`); then the plugin is ready.
  - **A source that does not build.** The reload fails with the build's error, and the old instance
    is already gone: the plugin stays down, `paseo plugin ls` shows it `failed` with that error, its
    RPCs answer `Plugin is not available: <id>`, and no hook, event or agent tool of it runs. Its owner
    recovers by putting a source that builds in place (the fix, or the last good checkout) and
    reloading again; the plugin is then `running` with the new instance.
  - **How long no instance runs.** From "Stopping plugin" to "Plugin ready" in the daemon's own log,
    measured on `v0.15.4-sw.3` and not again since: on the Linux box, that stack's built daemon reloading Seatwork 2.4.0 in a fresh home (its setup
    screen only, no room) took 2.64 to 4.35 s over five reloads, of which the stop took 0.08 to 0.10 s
    and the build and start the rest. The build is inside the gap. Not measured on Windows.
  - **What a reload does in the gap.** From the old instance's stop until the new one is ready, the
    plugin is absent: lifecycle events are not delivered (a turn that ends in the gap reaches no
    instance, and the new one never hears of it); `before` hooks do not run (an agent created in the
    gap is created as if the plugin were not installed, and a session opened in the gap gets none of
    the plugin's env or tools); a plugin RPC fails with `Plugin is not available: <id>`, and
    `paseo plugin ls` shows the plugin `failed` until the new instance is ready; an agent tool call
    fails with `Tool <name> not found`, an error of the MCP call and not a tool's result, as the
    tools are bound to the old instance.
  - **After ready.** Upstream's session attachments (#10106, `plugins/session-attachments.ts`)
    rerun the new instance's `agent.open.before`, with `reason: "refresh"`, for each live session
    at its next tool listing, plugin tool call or prompt, and swap in that instance's tools at once:
    a busy agent, and one S6 holds, gets them at its next call without reopening. An agent's
    session reopens before its next prompt while it is at rest, and only when the provider launch
    the rerun gives differs from the running one (`launchesMatch`, which compares
    `launchContract`); upstream (#11938) also defers the reopen while provider subagents,
    background work, or `canStopRuntime()` say the runtime is not safe to stop, and S6's
    `hasPendingBackgroundWork()` joins that guard so a held agent or work that outlived a Stop
    reopens only once clear. The gap above stays, so reload a plugin only while the room it serves
    is quiet, with a source that builds.

## S1: a turn's result, structured

Plugins get a turn id that is unique for the agent's whole life, what the turn did when it ends, and
a turn end for every turn they saw start, including one cut by a runtime close or a daemon that
stopped without closing it.

The contract: `PluginHookEvents["agent.turn.before"]` and `["agent.turn.after"]`, `PluginTurn`,
`PluginTurnOutcome`, `PLUGIN_TURN_CUT_CAUSE`, `PluginTurnResult` and the types it holds, in
`packages/plugin/src/server/lifecycle.ts`; for a plugin's author, `public-docs/plugins/hooks.md`,
"Turns and finishes on the Seatwork fork". The result's bounds are the constants at the head of
`packages/server/src/server/plugins/lifecycle/turns.ts` (`RESULT_ITEMS`, `RESULT_CHARS`,
`TURN_PROMPTS`), which also builds `turn.id` and `finalText`.

- A turn the daemon cuts ends with `outcome: { kind: "canceled", reason, cause }`. `cause` is
  `agent_closed` (the runtime closes, as at daemon shutdown or a live session closed for a provider
  switch, with the turn still running),
  `agent_reloaded` (a turn the provider started on its own after a reload refused or canceled the
  running one and before the old session closed), `turn_superseded` (a new turn started without an
  end for the last), or `daemon_restarted`. A provider or person cancel has no `cause`.
  `daemon_restarted` is emitted once at startup, after plugins start and before schedules start and
  connections are accepted, for each agent record that still names a running turn; the record then drops it.
- The agent record keeps `activeTurn: { turnId, startedAt }` while a turn runs, so the restart end
  carries the same `turn.id` plugins saw at the start. Reconciling a committed provider switch
  after a crash (`reconcilePendingProviderSwitchUnlocked`) clears any stale `activeTurn` from the
  previous provider's record.
- A turn's prompts include those recorded under its id before it started: upstream (#12571) records
  a queued delivery's prompt (an agent's message, a notice) before it publishes `turn_started`, so
  `turns.ts` keeps rows of a turn not started yet, one turn per agent and bounded, for that turn;
  a runtime's close drops them, since the next session may number its turns again.
- A tool call item in `items` whose command failed carries its exit code in `detail.exitCode`: from
  the provider, else read from Claude's "Exit code N" failure text. App timelines are unchanged.
- A prompt's `plugin` source comes from the plugin's daemon session: `send_agent_message_request`
  from a `plugin:<id>` client notes its `messageId` (the latest `PLUGIN_PROMPTS`, `turns.ts`). A text
  a plugin delivers through S3 is a `plugin` prompt with its delivery `messageId`.
- A notice about another agent (its finish, error, permission request or close) that opens a turn
  is an `agent` prompt from that agent, by its id. Upstream projects such a notice as a tool call
  named by its event, labelled with the agent's title or id; the fork keeps the agent's id and the
  event on that item as `agentNotice` where it is projected (`agent/agent-messages/notice-source.ts`),
  and S1 builds the prompt from it, never from the label or the text. The field stays in the
  daemon: the wire schema drops it, so clients see upstream's item. A plugin that builds its record
  from a turn's `items` reads such a notice as a tool call by its name and label, without its text;
  the prompt carries the text.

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
`session.ts` (a plugin session's message id), `agent/agent-manager.test.ts`,
`agent/agent-messages/envelope.ts` (the notice's source on its item), `agent/agent-messages/envelope.test.ts`;
`public-docs/plugins/hooks.md`. New: `plugins/lifecycle/turns.ts`, `agent/agent-messages/notice-source.ts`, `plugins/turns.e2e.test.ts`,
and with S3 `plugins/turn-deliveries.e2e.test.ts`.

## S2: reload an agent's system prompt

A plugin gives an agent a new system prompt, which it keeps, and learns whether a live session or
only the stored agent took it. The contract: `PaseoAgentHandle.reload` with
`PaseoAgentReloadOptions`, `PaseoAgentReloadResult` and `PaseoAgentReloadError`, in
`packages/client/src/index.ts`.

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

Wire: `agent.reload.request` → `agent.reload.response` (`AgentReloadRequestMessageSchema`,
`AgentReloadResponseMessageSchema` in `packages/protocol/src/messages.ts`), permission
`workspace.write`.

**Why upstream does not give it.** Upstream's `reload({ requestId })` refreshes a session with the
config it has and cancels a running turn; nothing changes a live agent's system prompt.

**Upstream files:** `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client-core.ts`,
`packages/client/src/index.ts`, and under `packages/server/src/server`: `agent/agent-manager.ts`
(`refuseInFlightRun`), `session.ts`, `authorization/operation-permissions.ts`. New:
`agent/agent-reload.ts`; tested in `plugins/plugin-sdk-seams.e2e.test.ts`.

## S3: plugin delivery to an agent, by when it should land

A plugin hands the daemon a text for an agent and says when it lands. The daemon keeps it until
then, so the plugin neither polls the agent's state nor steers a running turn.

The contract: `PaseoAgentHandle.deliver` (on `agents.ref(id)`) and `PaseoAgentDeliveryError` in
`packages/client/src/index.ts`, `AgentDeliveryOptions` and `AgentDeliveryReceipt` in
`packages/client/src/daemon-client-core.ts`, and the refusal codes, `AgentDeliveryRefusal`, in
`packages/protocol/src/agent-delivery.ts`.

- `idle` starts a turn when the agent is at rest; while a turn runs it waits for the turn to end and
  then starts its own. It never steers. Several waiting `idle` texts of one plugin go in one turn,
  joined by a blank line, with the first one's `messageId`.
- `now` interrupts the running turn (a stop order) and starts a turn with the text. It goes around
  upstream's queue of agent messages (`agent-messages/delivery.ts`): the agent reads the plugin's text
  alone, never joined with a message waiting there, and the queue delivers those in turns of their
  own after it, unless a Stop holds them (S6).
- A text whose own turn is cut before it starts (by a Stop, an archive, a reload, a rewind or a close
  while the provider starts it, by the provider's own cancel of the start, or by a later prompt once
  the start outlasts the manager's rescue timeout, `replaceRunWhenAdmitted` in
  `agent/agent-manager.ts`) is not counted dispatched: a `now` is answered with an error, and its
  repeat under the same id sends it again (tested); an `idle` batch stays waiting and is tried again
  (tested across a restart; in a running daemon, after its retry wait, read).
- The agent reads the text verbatim, as upstream's plugin `send` gives it. A text that itself holds
  `<paseo-message` or `<paseo-system` is the one exception: it reaches the agent with upstream's
  trailing marker after it (#11175) and without its leading whitespace. The sender is the
  plugin: the daemon takes its id from the plugin's session, never from the request.
- Codex interprets skill mentions in composer input. Plugin deliveries carry their source to the
  provider so that quoting a slash-prefixed skill name in mail leaves it literal, including when
  an idle batch is restored from disk.
- Bounds: waiting texts per agent and characters per text, `PLUGIN_DELIVERY_LIMITS` in
  `agent/plugin-delivery/index.ts`. A text for an archived or missing agent is refused, and
  archiving an agent drops its queue and remembered ids (via `setAgentArchivedCallback`, and
  `flush` waits for any in-flight lifecycle close/archive before checking `archivedAt`, so a cancel
  inside `archiveAgentForClient` never dispatches onto an archiving agent). A plugin reads a refusal
  by its `code`.
  The bound of characters per text also caps the waiting texts one turn joins (`fitted`, not
  counting the blank lines between them); the text that would pass it waits for the turn after.
- A repeated `messageId` starts no turn and gets the first delivery's status back; the last
  dispatched ids per agent (`PLUGIN_DELIVERY_LIMITS.dispatchedPerAgent`) are kept beside the waiting
  texts.
- Waiting texts are kept in `$PASEO_HOME/plugin-deliveries.json` and survive a restart; a text
  leaves the file when a turn carrying it has started. No expiry and no withdrawal.

**Why upstream does not give it.** Upstream's `send` with `activeTurnBehavior: "queue"` (#11169,
persisted in SQLite by #11424 and left unswept by direct sends in #11915) lets a sender that is no
agent, a plugin among them, wait behind a running turn instead of steering it, through its queue of
agent messages. Upstream's queue still does not give S3's contract (`agent.deliver` and typed
`AgentDeliveryRefusal` codes read by `code`), its per-text and per-turn character cap
(`PLUGIN_DELIVERY_LIMITS.textChars`) with same-plugin batching on idle, its remembered dispatched
ids returning the original delivery status across restarts, its refusal without unarchiving an
archived recipient, its Stop-independent idle flushing (upstream's Stop holds its queue until a
person sends), or a `now` delivery that goes around upstream's queue and any queued provider
switches. S3 keeps those guarantees on its own store (`plugin-deliveries.json`).

**Upstream files:** `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client-core.ts`,
`packages/client/src/index.ts`, and under `packages/server/src/server`: `session.ts`,
`websocket-server.ts`, `bootstrap.ts`, `authorization/operation-permissions.ts`, and the session
test stubs (`test-utils/session-stubs.ts`, `session.test.ts`, `session.workspace-git-watch.test.ts`,
`session.workspace-resolution-invariants.test.ts`, `session.workspaces.test.ts`,
`snapshot-mutation-ownership.test.ts`, `wire-compat.test.ts`), and the fake provider's
`beforeStartTurn` (`test-utils/fake-agent-client.ts`), for a turn cut while it starts. New:
`packages/protocol/src/agent-delivery.ts`, `agent/plugin-delivery/index.ts`,
`agent/plugin-delivery/store.ts`, `plugins/delivery.e2e.test.ts` and, with S1,
`plugins/turn-deliveries.e2e.test.ts`.

## S4: a plugin acts outside hooks

A plugin gets its client and the seam list from its start, and the agent, project and usage calls
it needs there. The contract: `PluginServerContext` (`paseo`, the plugin's own client, the one
hooks and handlers get; `seams`) in `packages/plugin/src/server/contracts.ts`;
`PaseoAgentHandle.update` (`PaseoAgentUpdateOptions`) and `.delete`, `PaseoProjectActions.remove`,
and `PaseoProviderActions.listUsageReports` (`PaseoUsageReportsOptions`, `PaseoUsageReportsResult`)
in `packages/client/src/index.ts`.

- `update` sets the name and adds labels as given.
- `delete` sends `delete_agent_request`: the agent is closed, its record removed and its timeline
  dropped, archived or not.
- `listUsageReports` sends upstream's `usage.list_reports.request` and answers its reports: one
  agent's session (`agentId`; an agent the daemon does not know is refused) or the reports named by
  `reportIds`, not both; `forceRefresh` fetches again inside the cache time; `onReport` gets each
  report as it comes. On a daemon that does not advertise `usageSources`, upstream's client sends
  the older usage listing instead, without a word, and a request by agent answers no report.

**Why upstream does not give it.** Upstream gives a plugin its client only inside hooks and
handlers, and its SDK has no agent update or delete, project removal or the newer usage listing.

**Upstream files:** `packages/plugin/src/server/contracts.ts`,
`packages/server/src/server/plugins/plugin-process.ts`, `packages/client/src/index.ts`,
`packages/client/src/index.test.ts`, `public-docs/sdk/reference.md` (a row). New: `plugins/seams.ts`; tested in
`plugins/plugin-sdk-seams.e2e.test.ts`.

## S5: the create hook knows the new agent; an opening keeps env

`agent.create.before` sees the new agent's id, its creator (from the `paseo.parent-agent-id` label),
its labels and whether its creator hears of its finish, and may settle that notice and how the first
prompt names the creator; `agent.open.before` may name keys of its env that Paseo keeps. The
contract: `PluginAgentCreateRequest` and `PluginSessionOpenRequest` (`persistEnv`) in
`packages/plugin/src/server/lifecycle.ts`; for a plugin's author, `public-docs/plugins/hooks.md`,
the Seatwork fork's paragraph under "Hooks" and the field table of "agent.open.before".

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
  provider switch opens the target with `reason: "create"` and `source.launchEnv` (never carrying
  the previous provider's `persistedEnv`), persists whatever `persistEnv` the target's opening
  names, and crash-reconciling a committed switch clears any stale `persistedEnv`. A hook names no
  secret in `persistEnv`: the record is a plain JSON file.
- **A plugin restarted while the agent lives** is handed, in its `reason: "refresh"` open, the env
  the running launch kept and these keys (`launched` in `plugins/session-attachments.ts`, from the
  manager's `sessionLaunched`), while the agent is busy and while it is idle. `persistEnv` is part
  of the launch contract the refresh compares (`chainedFields`): a restarted plugin that keeps one
  more key reopens the idle session at its next prompt, and the key comes back after a daemon
  restart.

**Why upstream does not give it.** Upstream's create hook sees `config`, `env` and `metadata`, so it
cannot tell who creates or settle the finish notice; upstream keeps a create's env (`launchEnv`) but
none of an opening's, and its refresh replays a plugin's open from the request the session was
opened with, without the env the open kept. Upstream's rule that a result may leave fields out (`PluginHookRequestResults`)
took the place of S5's own read-only fields: S5 puts its fields under that rule and adds none beside it.
Upstream strips a create result's unknown keys (#12874, `.strip()`); S5's fields are in that schema,
so they are kept.

**Upstream files:** `packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
and under `packages/server/src/server`: `plugins/lifecycle/index.ts` (the create and open entries of
`validateBeforeResult`), `agent/agent-manager.ts`, `agent/agent-prompt.ts`, `agent/agent-storage.ts`,
`agent/agent-projections.ts`, `agent/create-agent/create.ts`, `agent/tools/paseo-tools.ts`,
`agent/mcp-server.test.ts`, `plugins/session-attachments.ts` (the refresh base and `persistEnv` in
the launch contract), `plugins/agent-tools.ts` and `plugins/index.ts` (`sessionLaunched` hands the
base on); `public-docs/plugins/hooks.md`. New: `plugins/lifecycle/session-env.ts`,
`agent/create-agent/prompt-source.ts`, `plugins/lifecycle/agent-create-results.test.ts`,
`plugins/agent-create-hook.e2e.test.ts`.

## S6: an agent with background work still running is not finished

A turn that ends with work it started still running leaves the agent `running`, and plugins get one
`agent.finish.after` when it is at rest. The work is Claude's background shells, Monitors,
sub-agents or workflows; on a Codex provider whose options set `holdBackgroundCommands`, a command
that outlived its turn, or ended in it unread by its model; on a custom ACP provider whose options
set `holdRunningTools`, a tool call its turn left running.

The contract: `PluginHookEvents["agent.finish.after"]` (legacy name `agent.finished`) and
`PluginFinishOutcome` in `packages/plugin/src/server/lifecycle.ts`; for a plugin's author,
`public-docs/plugins/hooks.md`, "agent.finish.after". The daemon's side: `AgentSession`'s optional
`hasPendingBackgroundWork()` (absent: never pending) and `AgentStreamEvent`'s
`background_work_settled`, in `packages/server/src/server/agent/agent-sdk-types.ts`. The two
provider keys: `CodexBackgroundCommandsOptionsShape` in
`packages/server/src/server/agent/providers/codex/background-commands.ts`, which Codex's strict
options schema takes, and `ACPRunningToolsOptionsShape` in
`packages/server/src/server/agent/providers/acp-running-tools.ts`, which the ACP options schema and
S10's check take.

- **The hold.** Where the manager would make an agent idle after a turn, it keeps it `running`
  while `hasPendingBackgroundWork()` is true (`agent/finish-hold.ts`). So everything that means done
  waits: the creator's finish notice, the `idle` state and `finished` attention, S3 `idle`
  deliveries, `wait_for_agent`. `agent.turn.after` still comes for every turn. A failed turn, and a
  turn whose timeline write failed (`historySaveError`), are not held.
- **The release.** The turn the work wakes ends with nothing pending; or the session sends
  `background_work_settled` and nothing is pending when the manager reads it (the session's events
  wait their turn, and new work may have started since); or the runtime exits (outcome `error`; on
  Claude a clean exit at rest that comes after the last notification and before Claude's `idle`
  report releases it as that report would, through upstream's early return in `handleRuntimeExit`); or
  a person stops the agent, which releases it at once (outcome `stopped`). That Stop reaches the
  manager's stop listeners as a Stop of a running turn does, so upstream's queue of agent messages
  holds what waits for the agent; what opens it again is upstream's (`hold`, `admit`, `sendDirect`
  and `close` in `agent/agent-messages/delivery.ts`). An agent's message
  that interrupts (or steers on a provider that supports steering, such as Claude or Codex; on a
  non-steering provider such as ACP, upstream #11915 downgrades `steer` to `queue`) is no Stop: a
  held agent has no turn to join or cut, so its turn
  starts at once and the hold carries on past it; one sent to `queue` waits for the whole hold.
  Upstream (#12571) has a turn's end claim a queued message that is ready (`pendingTurnClaim`); a
  turn end S6 holds claims nothing, and the release claims it as a turn's end would
  (`releaseHeldAgent`), so it starts with no finish between; a Stop holds the queue first and leaves
  no claim behind.
  The receipt upstream gives the sender (`describeAgentMessage`) reads a held agent as in a running
  turn: a steer's says it steers the running turn, and a queued message's offers a steer that
  "joins the running turn"; neither is so. Known, and left: making it true needs a third fact in
  upstream's admission and a branch in its text. A rewind or a forced provider switch
  (`interruptRunning`) stops a held agent first, as it stops a running turn, so the agent
  comes to rest `stopped` before the provider retires the process that ran the work.
- **A Stop**, and a reload, a rewind or a forced provider switch, which cancel first, mark the
  agent's next finish `stopped`
  and hold nothing past its turn; a turn sent now in its place does not. A Stop that a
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
  The count resets at each query start, on runtime exit and on close; a settlement the count owed
  when the runtime exits is still announced (`exited()` in `pending-work.ts`).
- **Codex and a custom ACP provider** hold when their provider entry's options ask: "S6 on Codex"
  and "S6 on ACP" below. Without the key, each holds nothing, as upstream has it.
- **A daemon of an earlier tag** advertises the same `S6` and holds Claude alone: its strict Codex
  options schema refuses `holdBackgroundCommands` when a Codex agent is created, and its ACP options
  schema passes `holdRunningTools` through and holds nothing. The id does not tell the two apart, so
  a plugin that writes the keys is installed after the daemon that knows them.
- **Other providers hold nothing.** A session without `hasPendingBackgroundWork` is never pending.
  Upstream from 0.16.0 keeps a background-work inventory for every provider (`agent/background-work/`,
  the `background_work` stream event) and holds nothing with it. Codex's lists one kind, a shell
  process that outlived its turn (`thread/backgroundTerminals/list`, polled while not empty); it is
  read by a request the turn's end starts, so it is not current at that end, and nothing in it starts
  a turn to report a terminal's end. S6 on Codex counts from the app-server's own item events
  instead.
- The finish notice and S3 read the release: an idle state after a held turn end is the finish, and
  S3 looks again at a turn's end event.
- Upstream's idle runtime release and stale plugin-session reopen (#11938) both skip a held agent
  (`running`) and any idle session where `hasPendingBackgroundWork()` or `canStopRuntime()` reports
  pending background work.
- **Upstream's following of a creator** (`hasPendingWakeup` on `AgentSession`;
  `finish-subscriptions/internal/following.ts`): each turn end of a child reports `finished` to its
  creator at once; when work will start the child's next turn by itself, the notice names it and the
  subscription follows the child, reporting each later turn end, until the child settles with
  nothing pending or a follow limit passes, which sends a final `finished`. On Claude the work is a
  live background task (`liveTasks`), a task notification not yet delivered
  (`awaitingNotifications`) or delivered with its turn not yet opened (`notificationTurnId`), or a
  one-shot `ScheduleWakeup`; a recurring cron is left out. It holds nothing: the agent goes idle at
  its turn's end, and no `agent.finish.after` waits for it. With S6 a held turn end reaches no
  creator (`internal/observation.ts` keeps it for the release, and clears it on `turn_started` so a
  later turn's cancel or end never replays it), and a follow limit that passes while
  the child is held waits for the child's own outcome (`held`), a following kept from before a
  restart included: the creator hears `finished` at the hold's release. At that release a one-shot
  `ScheduleWakeup` or a notification whose turn has not opened still makes upstream's notice name
  pending work and follow on. The counts stay apart in `runtime-safety.ts`: S6's quiet tasks beside
  upstream's one-shot wakeups. Tested in `agent/mcp-server.test.ts` and
  `plugins/agent-finished.e2e.test.ts`.

**Why upstream does not give it.** Upstream's Claude provider reports its background tasks as an
inventory, and the agent still goes idle, and its creator hears it finished, while work it started
still runs. Upstream's Claude inventory also differs from what holds: it leaves out sub-agent and
workflow tasks (they are its sub-agent track), keeps `ambient` and `awaited` ones, and drops a task
once it leaves the roster, before its notification arrives.

**Why a provider file changes.** Only the Claude provider sees the SDK's messages. Its edit is a
field, one method, five one-line calls, and in `runtime-safety.ts` a set of quiet tasks with its
reader and `hasPendingWork()`; the logic is in `pending-work.ts`.

**Upstream files**, under `packages/server/src/server` unless named: `agent/agent-manager.ts`,
`agent/agent-sdk-types.ts`, `agent/provider-registry.ts`, `agent/plugin-delivery/index.ts`,
`agent/finish-subscriptions/internal/observation.ts`, `agent/finish-subscriptions/internal/following.ts`,
`agent/finish-subscriptions/index.ts`, `agent/mcp-server.test.ts`, `agent/providers/claude/agent.ts`,
`agent/providers/claude/agent.runtime-exit.test.ts`, `agent/providers/claude/runtime-safety.ts`,
`plugins/lifecycle/turns.ts`, `plugins/lifecycle/handlers.test.ts` (the legacy name),
`packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
`docs/agent-lifecycle.md`, `public-docs/plugins/hooks.md`. New: `agent/finish-hold.ts`,
`agent/providers/claude/pending-work.ts`, `plugins/agent-finished.e2e.test.ts`,
`agent/providers/claude/agent.background-work.test.ts`,
`agent/providers/claude/runtime-safety.pending-work.test.ts`, and the Claude 2.1.283 captures in
`agent/providers/claude/test-fixtures/claude-2.1.283/` (from a project by sting8k, MIT, `NOTICE` beside them).

### S6 on Codex

A Codex provider's options may set `holdBackgroundCommands: true`.

- **The count.** The session keeps its own map of the root thread's `commandExecution` items, by
  item id, from `item/started` to any `item/completed`, whatever its status. One still open when its
  turn ends outlived it and holds the agent. Codex's interrupt does not end a turn's commands: the
  recorded Codex ran them on, one whose tool call was running and one that had outlived its call,
  and sent their end later under the interrupted turn's id. The session ends them as upstream ends
  the commands of any turn it interrupts: once Codex accepts the interrupt, it sends
  `thread/backgroundTerminals/terminate` for each process the turn started, by the process id Codex
  gave in the command's item, and for one that starts after as soon as it is seen; their end is
  then owed to no one. A command Codex gave no process id cannot be ended so: it stays counted, and
  its end is told. A person's Stop of a running turn is such an interrupt. On the recorded Codex
  the terminate ended the process, which Codex then reported failed. Sub-agent threads are not
  counted (Claude's count takes sub-agents in).
- **An end its model did not read.** A command whose tool call yielded while it ran (a model step
  of its turn ended, `thread/tokenUsage/updated`, or the model wrote: a message or reasoning, or a
  terminal interaction naming it) and that ends before its turn's end is owed at that end as one
  still open then, unless a later step read it: two steps of the turn ended after it, or a terminal
  interaction named it after, by its item id or process id. The step that ends the turn counts once,
  so an end that came during the last step is owed. On an interrupted turn, such an end with a
  process id is owed to no one, as above. Each is the turn's own: what Codex sends under another
  turn's id, a given-up wake's late steps included, marks none of the session's turn's commands,
  and a command an earlier turn left running is owed whatever steps follow its end. The wire does
  not tell a call that waited on its command from one that yielded, but by when a step ended: a
  quick command a step's end outran, as the last call of its turn, is owed and wakes one turn more.
- **The wake.** Each time counted commands have ended and no turn is open, the session starts one
  turn of its own, whatever else still runs, with the session's own model, mode and instructions,
  whose input is a notice of facts: each command that ended since the last notice, its exit code
  and the tail of its output (how much: `BACKGROUND_COMMANDS_NOTICE_LIMITS`). It shows on the
  timeline as a task notice, a tool item; the notice Codex echoes back as the turn's user message is
  kept off it, so no person's message appears. Ends that come while a turn is open, a wake turn
  included, wait for that turn's end and go in one notice. While other commands still run, the
  agent stays held after the wake turn, and the next end wakes it again, as a Claude seat is woken
  at each task's end. The wake does not read the hold: after a Stop released the agent, a command's
  end still wakes one turn, which is a finish of its own; an end owed when the Stop came wakes it
  once the Stop's interrupt has had its bound (see "The slot").
- **A prompt that races the wake.** The session marks the wake as a running turn before it sends
  `turn/start`, so a prompt takes the manager's replace path. Whenever the prompt's own start comes,
  it cuts the wake, and starts once the wake has left the slot, so one turn is open at a time on
  the wire. A Stop of a wake Codex has not started cuts it too, and its run ends at once. A cut wake
  holds nothing; Codex's turn of it is interrupted once Codex has announced it, and what it sends,
  a refusal of its start included, reaches no run: the run it was announced as is over. Its end
  is known as the cut wake's before the session clears the turn it was, as upstream (#12505)
  clears a turn's fields before it tells an interrupted end. An agent's
  message sent to interrupt as the wake is announced is such a prompt (upstream #11915 keeps an
  agent's steer queued when the active turn cannot be steered).
- **A wake's ends, told once.** Codex records a turn's input as a user message item under the
  turn's id, just after it announces the turn. The recorded Codex, interrupted within about two
  milliseconds of announcing a wake, sometimes ended that turn interrupted with no such item, and
  no later model request held the notice. So the ends a wake carries are told once Codex has
  recorded its notice: a user message item under the wake's turn id, seen before that turn's end,
  whether the session reads it as its own turn's or drops it as a cut wake's. A wake whose turn
  Codex ends interrupted with no such item gives its ends back: they are owed again, ahead of any
  that came since, go in the next notice with them, and hold the agent as any owed end does. A
  wake whose turn ends otherwise was answered by its model, or failed, and its ends are not told
  again: only a cut, by a prompt's start or a Stop, leads to a second telling, so a Codex that
  records no item never wakes the agent twice for one end. After a Stop, ends given back are told
  in a wake of their own once the Stop's interrupt has had its bound, a finish of its own, as any
  end owed at a Stop is. By the way the wake
  leaves the slot:
  - its turn's end, as the session's turn or by its id while it is not: told, or given back as
    above;
  - given up at the bound, named: kept by its id, and its late end settles its ends as above; if
    that end never comes, nothing is given back, since nothing is inferred from silence;
  - given up unnamed: a late name, its answer's or its announcement's, makes it known by that id
    as above; once a later wake starts, it is no longer known, and its ends are gone;
  - its start refused: the run's failure is told and its ends are gone;
  - the app-server's exit, its retire after an interrupt (#12505), or close: everything counted is
    cleared, at an exit and a retire by one function (`clearBackgroundCommands`). The recorded
    Codex ends the commands an app-server ran when it exits, by SIGTERM or SIGKILL alike; it
    answered every interrupt within milliseconds, so an exit before that answer was not seen.

  Where the answer carries no id, the wake is named at its announcement and the item is read by its
  turn id; an item that carries none is read as the wake's while the wake is the session's turn.
  That shape cannot tell a given-up wake's late end from a later turn's.

- **The bound.** Every cut starts one bound, an interrupt's time (`WAKE_INTERRUPT_BOUND_MS`, in
  `codex/background-commands.ts`: upstream's interrupt has no bound of its own, and the manager gives
  an acknowledged interrupt the same time to settle, `INTERRUPT_SETTLEMENT_TIMEOUT_MS`), whether
  or not a start waits on it; a later cut of the same wake starts none. When the bound passes with
  the wake still in the slot, or a person's Stop ends a start's wait, the wake is given up: it
  leaves the slot and holds nothing, and a start inside the bound waits only for its rest. A start
  past the bound may go over a wake turn Codex still has open. The recorded Codex answers a start
  over an open turn with that turn's own id, announces no turn for it, and adds its text to that
  turn, which one end then closes: the prompt would wait for a turn of its own that does not come.
  Known and left: in the recorded run every interrupt Codex accepted ended its turn well inside the
  bound, and every start with no turn open was announced.
- **The slot.** One wake at a time. Whenever a wake leaves it (it ends, as the session's turn or
  by its id while it is not; it is given up; its start is refused; a cut wake's end is dropped),
  and after every notification, the session looks for the next notice owed, so an end that waited
  behind the wake wakes the agent; but not while an interrupt waits for its start.
- **After an interrupt.** Once the session is asked to interrupt (by any of the manager's paths,
  whatever turn is open), it takes no wake until a start comes, or until the interrupt's bound
  (counted from that call; a later interrupt counts it again) has passed
  with none, and then looks for the notice owed. The manager follows an interrupt that replaces a
  turn with the prompt's start, and refuses a start that finds a run: a wake taken in between, for
  an end owed when the interrupted turn ended, a wake's given-back ends or a command's end that came
  during a prompt's turn, would have the prompt refused. A start that comes is pending, and the wake
  waits for that prompt's turn's end. With no start (a person's Stop; a prompt's start that waited
  on the wake and was stopped), the owed ends are told when the bound passes, in a wake after the
  Stop's finish. While the wake waits, the owed ends hold the agent as any owed end does, so a
  prompt's turn that ends in the wait is not a finish. The session's close, the app-server's exit
  and its retire after an interrupt end the wait. Known and left: a start that comes later than
  the bound after its interrupt can still find a wake's run; the manager then refuses it with
  `Agent <id> already has an active run`, the sender's call fails, and the wake tells the ends. Where a prompt's start that waited on the
  wake is refused by Codex, opening no turn, a notice that waited behind the wake is told at Codex's
  next notification or at the agent's next turn's end, since the session cannot tell when the
  manager has settled a start that opened no turn. And where the terminates sent for an interrupted
  turn's commands are still unanswered when the interrupt's bound passes, the wake then taken waits
  on them before its start; a prompt that cuts it in that wait, once the cut's bound has given the
  wake up, waits on the same terminates with its start already built and writes it first, so the
  wake's start goes over the prompt's open turn and joins it: the notice reaches the model inside
  the prompt's turn, once.
- **How Codex names the wake.** The recorded Codex is the real program, run against a stand-in
  model on 2026-11-24 (the Maintainer's proof `codex-wake-1`); its version is the one its own
  `initialize` answer gives there. By the answer to the wake's own `turn/start`, the only answer
  read beyond what upstream reads of a prompt's, in two cases:
  - The answer carries the turn's id, as the recorded Codex's does, and Codex announces the turn
    (`turn/started`, the same id) after it, most often in the same read; once, under load, the
    announcement came first, in the same millisecond, and either then names the wake. Codex refuses
    an interrupt that reaches it before that announcement ("no active turn to interrupt"), and the
    turn then runs on until its model ends it; an interrupt after it ends the turn, interrupted. So
    a cut wake is interrupted only once Codex has announced it: a cut before the announcement,
    before the answer or after it, sends nothing then, and the interrupt goes when the announcement
    is read; a cut after it, at once. A refused interrupt ends nothing and is not taken as sent. The
    answer's id tells the wake's notifications from a later prompt's: whatever Codex sends under the
    id of a cut or given-up wake while it is not the session's turn (its announcement, which sends
    the interrupt, its items, its deltas, its end) reaches no run and is not read as the session's
    turn, so a given-up wake announced while a later prompt's turn is starting or open is not read
    as that turn. The count and the record of the turn's processes still read its commands, and its
    end by that id settles that turn's commands only: if it was interrupted they are ended as "The
    count" says, and otherwise they outlive it.
  - The answer carries no id, as upstream's fake app-server's does, or as a Codex may that answers
    otherwise. The wake is named by its announcement alone, and a cut wake is interrupted then; a
    given-up wake that Codex announces while a later prompt's turn is starting or open cannot be
    told from that turn, and is read as it; one announced after a later wake was taken is read as
    that wake.
- **A cut wake's id** is forgotten when its turn's end is seen, as the session's turn or by its
  id, and at close and the app-server's exit: Codex sends an outlived command's end under its ended
  turn's id, which then reaches the session as any such end does.
- **The release.** A wake turn's end with nothing counted; a person's Stop; the app-server's exit
  while held, which emits a turn failure with no turn open and clears the count. While commands or
  an owed end are pending, `canStopRuntime` answers no, so upstream's idle runtime release and
  stale plugin-session reopen (#11938) leave the app-server alive until they settle. Close clears it.
- The key never reaches Codex's thread config.

**Why upstream does not give it.** Upstream finishes a Codex agent at its turn's end while a
command it left running still runs, and nothing starts a turn when that command ends: the agent
hears of it only if a person writes to it.

**Why a provider file changes.** Only the Codex provider reads the app-server's notifications and
can start a turn. In `codex-app-server-agent.ts`: an import, a field, `hasPendingBackgroundWork()`,
one-line calls where a notification is read, where a turn starts, where an event is emitted, where
a user message item is read, in `interrupt`, `close`, the app-server's exit and the thread config,
and the methods that start and cut the wake turn, because they use the session's own turn-start
and interrupt paths. In `codex/options.ts`: the
schema entry. The logic is in `codex/background-commands.ts`.

**Upstream files**, under `packages/server/src/server`: `agent/providers/codex-app-server-agent.ts`,
`agent/providers/codex/options.ts`, `agent/providers/codex/test-utils/fake-app-server.ts`,
`agent/providers/codex-app-server-agent.test.ts`. New:
`agent/providers/codex/background-commands.ts`; tested in
`plugins/codex-background-commands.e2e.test.ts`, on a real Codex session over the fake app-server,
agents' messages to a held agent included.

### S6 on ACP

A custom ACP provider (`extends: "acp"`) may set `holdRunningTools: true` in its `options`, beside
S10's key. It serves any ACP agent; whether an agent behaves as the rule below expects is that
agent's, so an entry turns it on only for a program seen to.

- **The count.** The session keeps its own set of tool calls, from live frames only: a call enters on
  `pending` or `in_progress` after the session's first prompt, and leaves on `completed` or
  `failed`. A history replayed at a load comes before any prompt and never counts.
- **The hold.** A turn whose response is `end_turn` while a call is counted leaves the agent held. A
  turn that ends any other way drops the calls it opened, which hold nothing, and keeps the calls of
  earlier turns: a turn cut by a new prompt does not end the hold on an earlier build.
- **Wire order.** The SDK hands the session a prompt's response and the frames after it without
  waiting between them, so a frame sent just after the response could be read inside the turn it
  ended. Frames that follow a prompt's response reach the session only once it has taken that
  response.
- **The agent's own turn.** After the session's first prompt, with no prompt open, a frame of the
  agent's work (a reply or a thought, a plan, a tool call opened or still open, and while the agent
  is held any tool call) or a permission request opens a turn of the session's own (`turn_started`
  with no foreground turn, which the manager takes as it takes Claude's), held or not, so an agent
  that wakes itself (a timer, a sub-agent) after its turn ended is in a turn again; its frames, and
  a permission request in it, belong to it. A frame of session state (a usage update, the session's
  title, its commands, options or mode) opens none. It ends by upstream's settle rule for a
  deferred ACP turn, with upstream's own times (`RUNNING_TOOLS_TURN_TIMES` names them): the settle
  delay after a usage update that follows a reply, else the quiet time after the last frame, so the
  finish of an agent that says nothing after its work ends is that late. A usage update settles a
  reply even while calls it opened run, and a call that ends after it takes the turn back to the
  quiet time, as upstream's own rule does. At its end the agent is
  held while a counted call is open, a call that turn opened included, and released otherwise.
- **A prompt or a cancel** during that turn ends it in the session and sends the agent nothing
  (`session/cancel` is sent only with a prompt open), so the prompt goes at once.
- **The release.** That turn's end with nothing counted; a person's Stop; the agent's exit while
  held, which emits a turn failure with no turn open and clears the count; upstream's retirement of a
  hung turn after its cancel, which kills the process, clears it too, before the retirement's end is
  handled. While a counted call is
  open, `canStopRuntime` answers no, so upstream's idle runtime release does not stop a process
  whose work still runs after a Stop. Close clears everything.

**Why upstream does not give it.** Upstream's ACP provider finishes the agent at the prompt's
response, and what the agent sends with no prompt open reaches the timeline in no turn. Upstream's
plugin-package ACP connection can keep a turn open past `end_turn` instead
(`deferTurnOnRunningTools`); this shape differs on purpose: there, an interrupt of the kept turn
retires the session, and an agent that ends its task when its session closes loses its work to a
word meant to steer it; a held agent here is in no turn, so a word, a Stop or a prompt leaves the
work alive. The settle rule for the agent's tail is upstream's.

**Why a provider file changes.** Only the ACP provider reads the agent's frames and owns its
stream. In `acp-agent.ts`: an import, a field built in the constructor, `hasPendingBackgroundWork()`,
one-line calls where a prompt is sent and its response taken, where a frame and a permission request
are read, in `interrupt` with no prompt open, in `canStopRuntime`, `close` and the process's exit,
and the stream passed through the session's tap. In `acp-options.ts`: the schema entry; in S10's
`acp-session-options.ts`: the key in the check by the provider's id. The logic is in
`acp-running-tools.ts`.

**Upstream files**, under `packages/server/src/server`: `agent/providers/acp-agent.ts`,
`agent/providers/acp-options.ts`. The fork's own: `agent/providers/acp-session-options.ts`,
`agent/providers/test-utils/fake-acp-session-agent.mjs`. New:
`agent/providers/acp-running-tools.ts`; tested in `plugins/acp-running-tools.e2e.test.ts`, on the
stub agent, with the frame kinds and order an ACP agent was seen to send, and the retirement in
`agent/providers/acp-agent.running-tools.test.ts`.

## S7: an agent tool may load up front, and on Codex run without approval

A plugin's agent tool may be marked to load up front and, on Codex, to run without asking. The
contract: `alwaysLoad` and `preapproved` on `AgentToolDefinition` in
`packages/plugin/src/server/agent-tools.ts`; for a plugin's author, `public-docs/plugins/hooks.md`,
"Attach tools to agents".

- **`alwaysLoad`.** The tool is listed on Paseo's MCP server with `_meta["anthropic/alwaysLoad"]`,
  to a client of either protocol version the endpoint serves (see "What the fork leaves to
  upstream"), so Claude Code loads it up front instead of deferring it behind its tool search, while Paseo's
  other tools stay deferred. Codex chooses exposure per MCP server only: when a session opens with a
  marked tool, Paseo hands the provider `eagerPaseoTools` in the launch context and Codex gets
  `omit_tools_from = ["code_mode"]` on the injected `paseo` server, so every tool of that server,
  Paseo's own included, is listed directly instead of in code mode's deferred tools.
- **`preapproved`, Codex only.** Paseo collects the marked tools' names when a session opens
  (`preapprovedPaseoTools` in the launch context) and Codex gets
  `mcp_servers.paseo.tools.<name>.approval_mode = "approve"`, one entry per marked tool, merged with
  any existing entries on `mcp_servers.paseo.tools` (such as upstream #11161's `speak` approval for
  voice mode), so the tool
  runs without Codex's approval prompt, and under approval policy `never` runs at all. Paseo's own
  unmarked tools and unmarked plugin tools keep Codex's rules. Other providers ignore it.
- Both are taken when a session opens, and both are part of the launch contract upstream's refresh
  compares (`launchContract` in `plugins/session-attachments.ts`; see "After ready"): a plugin
  restarted to mark a tool reopens the idle session at its next prompt with the new grants, and a
  busy agent's MCP lists the new mark at its next listing without reopening.

**Why upstream does not give it.** Claude Code defers every tool of the injected `paseo` server,
and Codex in code mode lists them only inside `exec`; Codex asks before every call to that server's
tools, and `toolPolicy.preapproved` cannot name it.

**Why a provider file changes.** What S7 carries on Codex lives in the Codex provider alone: it
turns the injected `paseo` server into a Codex `mcp_servers` entry of the thread's config, and only
it receives the launch context when it makes a session. In `codex-app-server-agent.ts`: two imports,
two fields of the session's deps, two calls around the config where the session builds it
(`buildCodexInnerConfig`), and the launch context's two fields handed on where the client makes a
session, at both places. The logic is in `preapproved-tools.ts` and `eager-tool-meta.ts`. Upstream
gives Codex each server under a dotted key, `mcp_servers.<name>`, and a whole `mcp_servers` table
only where a server's name holds a dot or the config already carries one; both edit the `paseo`
entry where it is (`codex-paseo-server.ts`).

**Upstream files:** `packages/plugin/src/server/agent-tools.ts`, and under
`packages/server/src/server`: `plugins/agent-tools.ts`, `agent/agent-manager.ts` (marked tools to the
launch context), `agent/agent-sdk-types.ts`, `agent/mcp-server.ts`, `agent/tools/plugin-tools.ts`,
`plugins/session-attachments.ts` (the two marks in the launch contract),
`agent/tools/types.ts`, `agent/providers/codex-app-server-agent.ts`,
`agent/providers/codex-app-server-agent.test.ts`, `plugins/agent-tools.e2e.test.ts`;
`public-docs/plugins/hooks.md`. New: `agent/tools/eager-tool-meta.ts`,
`agent/tools/preapproved-tools.ts`, `agent/tools/codex-paseo-server.ts`, `plugins/agent-tool-approval.e2e.test.ts` and, with S8,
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
`cloud_credential_error` (the SDK the server pins, `@anthropic-ai/claude-agent-sdk` in
`packages/server/package.json`; 0.3.246 named the same less
`verification_required` and `cloud_credential_error`). A kind the SDK adds reaches the code with no
change. The test that lists every kind (`satisfies Record<SDKAssistantMessageError, true>`) is not
type-checked: the server's typecheck leaves test files out, so its list is read against `sdk.d.ts` at
each SDK change.

The contract is S1's `PluginTurnOutcome` (`packages/plugin/src/server/lifecycle.ts`): a turn Claude
Code ended on an API error has `outcome.kind` `failed` and the kind as `outcome.error.code`, else
upstream's code; for a plugin's author, `public-docs/plugins/hooks.md`, the Seatwork fork's
paragraph under "Hooks".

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

**Upstream files:** `agent/providers/claude/agent.ts`, `plugins/agent-finished.e2e.test.ts` (with S6);
`public-docs/plugins/hooks.md`. New: `agent/providers/claude/api-error-kind.ts`,
`agent/providers/claude/agent.api-error-kind.test.ts`.

## S10: a custom ACP provider's system prompt

An ACP provider may set one more key in its `options` (or the older `params`), beside upstream's
`auto_accept`, `supportsMcpServers` and `clientCapabilities`: a custom provider that
`extends: "acp"` (tested), and, read and not run, the built-in `copilot` and `cursor` providers and a
provider that extends one of them, because the registry hands every provider's configured options to
its sessions. It serves any ACP agent; Paseo's code names none.

The key and what it accepts: `ACPSessionOptionsShape` in
`packages/server/src/server/agent/providers/acp-session-options.ts`, which `acp-options.ts` takes
into the ACP options schema. It goes under a provider entry's `options`, as upstream's keys do.

- `systemPromptMeta`: the agent's system prompt goes at that path in the `_meta` of the agent's
  `session/new`, `session/load` and `session/resume`: the agent's `systemPrompt`, then the daemon's
  appended prompt, a blank line between (tested on all three at the provider; that the daemon puts
  its appended prompt in a reopened session's config is read, `prepareSessionConfig` in
  `agent-manager.ts`). A plugin's `appendSystemPrompt` from `agent.open.before`, which upstream's
  `composeAgentSystemPrompt` adds for the providers that take a system prompt, is left out. An agent
  with no system prompt gets nothing at the path. No probe (the catalog's, the draft controls', the
  import list's, the diagnostic's) carries it, nor does any other request. Whether the agent reads it
  there is the agent's: ACP names no field for a system prompt.
- S2 then works for such an agent as for any: an open, idle agent's session is closed and loaded (or
  resumed) with the new prompt at the path; one that is not open takes it at its next open; a running
  one is refused with `agent_running`. Without `systemPromptMeta` a reload still answers as S2 says,
  but nothing the ACP agent reads changes.
- Without `systemPromptMeta`, every request is upstream's to the byte (no `_meta`), before and after
  a reload (tested). Upstream's ACP tests stand untouched. A key of the wider S10 that the tags on
  0.16 read (`sessionMeta`, `failOnStopReasons`, `additionalDirectories`) passes the check and does
  nothing.
- A plugin lays such a provider through the config patch: `ProviderOverrideSchema` takes `options`
  as a record of unknown values, so no protocol change. The key is checked where it is used, in the
  registry, which knows the provider's id: a bad value is accepted by the patch and refused with
  `ACP provider "<id>": option "<key>" is not valid: <the validator's message>`. The provider's
  configured value is checked wherever it is read, so the providers snapshot shows that error and a
  create is refused with it before any session opens; an agent's own value is checked at its create.
  Upstream's own keys keep upstream's error.

**Why upstream does not give it.** Upstream's ACP provider opens sessions with `cwd` and `mcpServers`
alone: an agent's system prompt never reaches an ACP agent, so S2's reload changes nothing it reads.

**Why a provider file changes.** What S10 carries lives in the ACP provider alone: it builds the
session requests. In `acp-agent.ts`: an import and `_meta` spread into the agent's own three
requests that open a session. In `acp-options.ts`: the schema entry. The logic is in
`acp-session-options.ts`.

**Upstream files:** under `packages/server/src/server`: `agent/providers/acp-agent.ts`,
`agent/providers/acp-options.ts`, `agent/provider-registry.ts` (S10's option checked by the
provider's id). New: `agent/providers/acp-session-options.ts`; tested in
`agent/providers/acp-session-options.test.ts` and `plugins/acp-session.e2e.test.ts`, on a stub
agent, `agent/providers/test-utils/fake-acp-session-agent.mjs`.

## S11: a custom ACP provider may declare its modes; a plugin may list an ACP program once

A provider that `extends: "acp"` may give its modes in its config, beside `models`. With both given,
its catalogue is what the config says, and nothing of a lay, a listing, a warm-up or a refresh starts
its program, however many folders the daemon knows. Paseo's code names no agent.

The key: `modes` of `ProviderOverrideSchema`, its entries `ProviderProfileModeSchema`, in
`packages/protocol/src/provider-config.ts`; for a provider's author, `public-docs/custom-providers.md`,
"ACP providers".

- **What upstream does.** A provider whose config gives replacement `models` skips model discovery,
  but a provider with no static modes still has its catalogue made by the client's `fetchCatalog`
  ("if modes are dynamic, probe for modes"), which for an ACP client starts the program, sends
  `initialize` and `session/new`, and closes it. A custom ACP provider is built with `modes: []`
  and its config had no way to give any, so it was always probed. Upstream's ACP client is
  `catalogRefresh: "on_demand"` (#10992): its catalogue is kept under one key for every folder (the
  command, its arguments and env: `getCatalogCacheKey` in `providers/acp-agent.ts`) and left out of
  the background refresh, and it is read again when a config change lays the provider and at each
  Refresh.
- **With `modes` and `models`:** the provider's modes are the declared ones, `{ id, label }` plus
  `description` when given; its default mode is the first marked `isDefault`, else none. The
  registry takes the static-modes path it already has for providers with static modes: the
  catalogue is the config's models (with `additionalModels` merged, as upstream) and these modes,
  and the default mode is asked of the client's `resolveDefaultModeId`, which an ACP client does not
  have. Nothing else on the way starts the program as an agent: the availability check runs the
  command with `--version` (upstream's `findExecutable` probes each candidate on the PATH so) and
  nothing more, and the ACP client gives no catalogue key. Proven by a stand-in
  program that counts its starts as an agent, through a test daemon and the config patch a plugin sends: 0 starts
  at the lay, the listings and models and modes of six folders, a refresh of one folder and one of
  the settings; the same provider without `modes` is started at the lay and again at each refresh.
- **With `modes` and no `models`:** the program is still probed, for its models, as upstream; the
  catalogue's modes are then the probe's, as for any provider with static modes and no replacement
  models, and the default mode shown is the declared one.
- **With `modes: []`:** the config declares that the agent has none. With `models` too, nothing
  starts the program, as above; the catalogue's modes are empty, and a create that names a mode is
  refused (`Invalid mode`), as for any mode not declared. Upstream's create already reads an empty
  list as "none" and an absent one as "unknown". Proven on the same stand-in: 0 starts, where the
  same provider without `modes` is started.
- **Upstream's background refresh** (every enabled provider's catalogue, at an interval) leaves out
  every custom ACP provider, declared or not, by `catalogRefresh: "on_demand"`; S11 adds nothing to
  it. Proven at the snapshot manager with upstream's injected timers and stand-ins that are the
  providers' commands themselves, so their `--version` counts too: no start of a custom ACP
  provider over several intervals, at construction and after a config change lays one, while a
  provider derived from a built-in beside them is read at each.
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
ACP program once and answers what one session of it gives. The contract:
`PaseoProviderActions.probeAcp` with `PaseoAcpProbeInput` and `PaseoAcpProbeResult` in `packages/client/src/index.ts`, from
`ProviderAcpProbeRequestMessageSchema` and `ProviderAcpProbeResponseMessageSchema` in
`packages/protocol/src/messages.ts` (`env` goes over the daemon's environment; `options` are checked as
an ACP provider's are, S10's key among them, and upstream's own keys shape the probe's `initialize`
as they do a provider's; S10's `systemPromptMeta` reaches no agent, a probe having no system prompt);
for a plugin's author, `public-docs/sdk/reference.md`, its row.

- **What it does.** The ACP client's own catalogue read, as `fetchCatalog` makes it: the program
  started once, `initialize`, one `session/new` in the folder, the session's models and modes read,
  the session and program closed; no prompt. The program is looked up as its spawn finds it, not
  by the client's availability check, which runs it with `--version`: a probe runs the program
  exactly once. `defaultModeId` is the mode the agent opened the session in; a model's default is
  its `isDefault`. The request is `provider.acp_probe.request` (permission `daemon.manage`),
  answered by `provider.acp_probe.response`.
- **It takes the program, not a provider id**, so it holds for an agent no provider is laid for. A
  provider laid without its lists, to be read, is started at the lay and at each Refresh, which is
  what S11 exists to stop. What any provider's config declares does not change the answer.
- **It keeps nothing.** No catalogue of the snapshot manager is read, written or dropped, no
  `providers_snapshot_update` is sent, the config is not touched.
- **Bounds.** The limit is the daemon's catalogue refresh limit (`catalogRefreshTimeoutMs`; its
  default and its environment variable are `DEFAULT_REFRESH_TIMEOUT_MS` and
  `PROVIDER_REFRESH_DEADLINE_ENV` in `agent/provider-snapshot-manager.ts`). The program is ended on
  every path: the answer, a refusal, the limit, the daemon's shutdown, which waits for a running
  probe as for the catalogue's own; a probe asked after the shutdown starts nothing. One probe runs at a time in a daemon; a second call waits for the first to
  end, then has its own limit.
- **Failures come back in the answer**, with empty lists: `invalid_input` (no program, a folder not
  absolute, options a create would refuse), `program_not_found` (the command not found; nothing started),
  `timed_out` (the limit, named in `error`), `failed` (a refused `initialize` or `session/new`, with
  the agent's own message in `error`).
- **Nothing of Paseo's sends it**: the app, the CLI and the MCP tools never do; it runs only on a
  client's or plugin's request. A daemon without S11 leaves the request unanswered (the client's
  call times out), so a plugin checks `S11` first.

**Why upstream does not give it.** A custom ACP provider's config can give its models but not its
modes, and a provider with no modes is probed for them: each lay and each Refresh of such a
provider starts the agent's program, and an agent that signs in to a service does so at every
start. Upstream lists an agent only through a provider's catalogue, kept by the snapshot manager and
sent to the app; no call reads a program once on request without laying a provider and touching
that catalogue.

**Upstream files:** `packages/protocol/src/provider-config.ts` (the schema entry and its type);
`packages/server/src/server/agent/provider-registry.ts` (a field on the resolved provider, the
declared modes and default set where a custom ACP provider is built, and the static-modes path of
`fetchRawCatalog` and `applyCatalogConfig` reading them); `docs/custom-providers.md` (a row of the field table) and
`public-docs/custom-providers.md` (a paragraph under "ACP providers");
`packages/website/public/schemas/paseo.config.v1.json` (the entry in the published config schema).
For the listing:
`packages/protocol/src/messages.ts` (the request and response and their types, in the session's
unions); `packages/client/src/daemon-client-core.ts` and `packages/client/src/index.ts` (the call and
`paseo.providers.probeAcp`); `packages/server/src/server/session.ts` (one case of the provider
dispatch); `authorization/operation-permissions.ts` (its permission);
`agent/provider-snapshot-manager.ts` (the probe it owns, beside the catalogue limit it shares and
the shutdown it joins);
`agent/providers/acp-agent.ts`, a provider file, because the catalogue read the probe reuses lives
in the ACP client alone: `fetchCatalog`'s body moves to `readCatalog`, which also gives the mode the
session opened in, and `fetchCatalog` calls it; `public-docs/sdk/reference.md` (a row). New:
`agent/acp-declared-modes.ts` and `agent/acp-probe.ts`; tested in
`daemon-e2e/acp-declared-modes.e2e.test.ts` on a stand-in program,
`agent/providers/test-utils/fake-acp-modes-agent.mjs`, and `agent/acp-declared-modes.snapshot.test.ts`
(upstream's background refresh leaving custom ACP providers out, and the shutdown).

## S12: a provider may disallow in-chat provider switching

A provider entry under `agents.providers` (built-in or custom) may set `allowProviderSwitch: false`
(default `true` when omitted). When set, the daemon refuses in-chat switches both out of and into
that provider before queueing, interrupting a running turn, resuming a dormant session, or opening
a target session, and refuses pre-existing persisted queued switches on dispatch, promotion, or
restart.

The key: `allowProviderSwitch` of `ProviderOverrideSchema` in
`packages/protocol/src/provider-config.ts`; the guard: `assertProviderSwitchAllowed` and
`ProviderSwitchNotAllowedError` in `packages/server/src/server/agent/provider-switch-guard.ts`.

- **Enforced at both boundaries.** `Session.handleAgentProviderSwitchRequest` checks the agent's
  current provider (live or stored) and requested target before `resolveAgentPrompt`,
  `queueProviderSwitch`, `messageReceipts.send`, and `agentMessages.sendDirect`, so direct and
  queued switch requests fail without writing queue rows, receipts, or releasing Stop-held items,
  and leave the live session open and uninterrupted. `AgentManager.switchAgentProviderUnlocked`
  checks again after reconciling any committed crash intent and before `interruptRunForSwitch`, so
  queued switches already persisted in SQLite before protection took effect (or promoted with
  `interrupt` or restored across a daemon restart) fail without cutting the running turn or
  switching providers, and are held cleanly by the queue.
- **Same-provider controls stay untouched.** Switching to the same provider id is a no-op for this
  guard, and in-chat model, mode, thinking, option, and reload controls on the existing provider
  keep working as upstream. Providers that omit `allowProviderSwitch` (or set it to `true`) keep
  full in-chat switching.
- **Applies even while plugins are stopped or reloading.** Because the policy lives in persisted
  provider config (`config.json`, updated live through `paseo.config.patch`), it holds immediately
  on daemon startup and across plugin reloads without a plugin round-trip.
- **App UI limit (unmodified official app).** The official Paseo app gates its composer provider
  picker solely on daemon-wide `serverInfo.features.providerSwitching` and the shared per-`cwd`
  provider snapshot; it does not read `allowProviderSwitch`. Users on an unmodified app can still
  stage another provider in the composer, and the daemon's refusal rejects the submit cleanly
  without altering the live session or draft.
- **Startup barrier (`server.beforeReady`)**: a plugin may register async startup work via
  optional `server.beforeReady?.(task)` during `contribute(server)`
  (`packages/plugin/src/server/contracts.ts`,
  `packages/server/src/server/plugins/plugin-process.ts`). Tasks registered there settle over the
  plugin's `local_ipc` session before the plugin announces `ready`, before persisted agent message
  queues drain, and before the daemon begins accepting external client connections — allowing a
  plugin upgrading an existing daemon config to apply `allowProviderSwitch: false` on pre-existing
  providers before any client can switch them. `beforeReady` shares the plugin initialization
  timeout (`REQUEST_TIMEOUT_MS`, 30 s), runs before the daemon settles providers registered by the
  plugin itself (`settlePluginProviders`), validates its callback at registration time, finishes
  bounded once-only plugin cleanup before reporting `fatal` on startup failure (preserving the
  original error), and never emits `ready` after `shutdown`. At that teardown and at a stop, the
  plugin's own cleanup runs before its subscriptions' release is awaited, as upstream's shutdown
  orders them; each step of the teardown is bounded.
- **A daemon without S12** strips `allowProviderSwitch` on `config.patch`, omits `server.beforeReady`,
  and allows switches as upstream; a plugin checks `S12` before counting on the seam.

**Why upstream does not give it.** Upstream's `switchAgentProvider` moves any agent to any enabled
provider without running `agent.create.before` / `agent.create.after`, copying `systemPrompt` and
re-running `agent.open.before` for the target. Plugins or configurations whose providers bind
per-agent identity, isolation, or tool authority at creation need a per-provider opt-out that does
not disable `features.providerSwitching` globally for ordinary providers, plus a startup barrier so
upgrading existing provider configs takes effect before external clients connect.

**Upstream files:** `packages/protocol/src/provider-config.ts`,
`packages/protocol/src/messages.ts`,
`packages/plugin/src/server/contracts.ts`, `packages/plugin/src/boundaries.test.ts`,
`packages/server/src/server/plugins/seams.ts`,
`packages/server/src/server/plugins/plugin-process.ts`,
`packages/server/src/server/plugins/runtime.posix.test.ts`,
`packages/server/src/server/agent/provider-registry.ts`,
`packages/server/src/server/agent/provider-snapshot-manager.ts`,
`packages/server/src/server/agent/agent-manager.ts`,
`packages/server/src/server/session.ts`,
`packages/server/src/server/test-utils/session-stubs.ts`,
`docs/custom-providers.md`, `public-docs/custom-providers.md`,
`packages/website/public/schemas/paseo.config.v1.json`. New:
`packages/server/src/server/agent/provider-switch-guard.ts`; tested in
`packages/server/src/server/daemon-e2e/provider-switch-guard.e2e.test.ts` and
`packages/protocol/src/messages.provider-switching.test.ts`.

## Carried fixes

Not seams: no id in `server.seams`, and a plugin checks nothing for them.

**A push that could not connect is sent again.** Upstream posts a batch of pushes once and logs a
failure, so a push lost to a connection that timed out never reaches the person. The fork sends it
again after 5 s and then 15 s, three tries at most, only when `fetch` threw because its connection
failed: a connect timeout, a refused connect, a failed name lookup, or Node's error for a connect
whose every address attempt failed (whatever code that copies from its first attempt). Nothing else
is sent again: not `ENETUNREACH`, `EHOSTUNREACH` or a bare `ETIMEDOUT`, which the dispatcher hands
with the same codes to a request already written, nor another throw, an HTTP status or a ticket
error, after which the service may hold the push already. What it does not bound: each batch is
tried by itself, so a batch already sent is not sent again; two pushes can arrive out of order;
nothing bounds how many sends wait at once but their callers' own rate; a waiting try is lost when
the worker exits; and the waits come on top of each try's own time. Fork only: nothing of it is
sent upstream. Upstream files: `push/push-service.ts`, `push/push-service.test.ts`. New:
`push/connect-retry.ts`, tested in `push/push-service.test.ts`, also through the daemon's own
`fetch` against loopback servers.

**An ACP agent's `session/set_model` failure is reported, not passed over.** Upstream swallows any
rejection of `session/set_model` and goes on to the model select in `configOptions`, or to the
provider's default model with a warning, so a session opens on a model nobody chose. The fork goes
that way only when the agent answers JSON-RPC `-32601` (`Method not found`); any other failure
rejects with the agent's message, a session being created or resumed closes its process, and a live
model switch fails. A resume that only replays an archived session's history releases its process
before the configured mode, model and options are applied, so it does not fail on them. Upstream
files: `agent/providers/acp-agent.ts`, `agent/providers/acp-agent.test.ts`.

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
load and clears each variable of its list, so that each home falls back to a folder under it (on
Windows it sets `APPDATA` and `LOCALAPPDATA` under that folder).
`test-utils/isolated-home.ts` gives a test that folder, failing if it is the account's own. Upstream
files: `vitest.config.ts`, `packages/server/vitest.config.ts`, `packages/server/package.json`,
`docs/testing.md`, `daemon-e2e/models.e2e.test.ts` (the real agy test runs only with
`PASEO_REAL_E2E=1`), `test-utils/paseo-daemon.test.ts`.
