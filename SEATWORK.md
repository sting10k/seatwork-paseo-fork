# Seatwork seams

This fork is upstream Paseo plus additive plugin-API changes. A plugin checks a seam by its id in
`server.seams`, never by version. Each section says what the seam is, the upstream files it
touches and why upstream alone does not give it.

This stack is released from branch `seatwork-022`, the fork's branch for upstream's 0.22 releases.
Git says the rest, in a checkout of the stack:
`git describe --tags --abbrev=0 --exclude='*-*' HEAD` prints the upstream tag it sits on;
`git log --oneline --reverse <that tag>..HEAD` lists the stack, a commit or more per seam
beside the carried fixes and the test and document commits;
`git describe --tags --abbrev=0 HEAD` names the newest tag on it, and
`git tag --contains <a seam's commit>` every release that carries that seam. Each section's contract is its type file, named under it, and the `public-docs/` page
where there is one. Hook names are upstream's
(`agent.turn.after`, `agent.open.before`, …); the names a plugin registers through the deprecated
`server.on`/`server.before` still reach the same hooks, the fork's `agent.finished` included.

## Ids

This stack carries nine seams, `S1` to `S9`. `S1` to `S7` have the ids they have on `v0.21.6-sw.1`
and on `v0.21.1-sw.2`. `S8` of `v0.21.6-sw.1` (Claude Code's kind of an API error) is gone on the
owner's word: upstream (#13216) sets a failed Claude turn's `code` itself. The seams after it each
took the id before theirs: `S8` is a custom ACP provider's `systemPromptMeta` (`S9` of
`v0.21.6-sw.1`), `S9` declared modes and `probeAcp` (`S10`). So `S8` and `S9` name another seam on a
daemon of `v0.21.6-sw.1`, and on one of `v0.21.1-sw.2`, whose ids the first column gives. `S8` of
`v0.21.1-sw.2` (Codex provider options taking `features.goals`) is gone on the owner's word (see
"Codex goals"), and so is its `S12` (a provider's `allowProviderSwitch: false`, and a plugin's
`server.beforeReady`, the barrier its start held): an in-chat switch of a seat's provider is
upstream's to carry out again (see "In-chat provider switching"). The subjects of this stack's
commits made before a renumbering carry the earlier ids; this table maps them.

| v0.21.1-sw.2                                               | v0.21.6-sw.1                                                                 | This stack                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| S1                                                         | S1                                                                           | S1                                                                |
| S2                                                         | S2                                                                           | S2                                                                |
| S3                                                         | S3                                                                           | S3                                                                |
| S4                                                         | S4, without `delete` (see S4)                                                | S4                                                                |
| S5                                                         | S5, without `notifyOnFinish`, `finishReportedBy` and `promptSource` (see S5) | S5                                                                |
| S6                                                         | S6                                                                           | S6, on upstream's agent subscriptions (see S6)                    |
| S7                                                         | S7                                                                           | S7                                                                |
| S8, Codex provider options taking `features.goals`         | gone: the owner's word; Codex goals are upstream's (see "Codex goals")       | gone                                                              |
| S9, Claude Code's kind of an API error                     | S8                                                                           | gone: the owner's word; upstream sets a failed Claude turn's code |
| S10, a custom ACP provider's `systemPromptMeta`            | S9                                                                           | S8                                                                |
| S11, declared modes and `probeAcp`                         | S10                                                                          | S9                                                                |
| S12, `allowProviderSwitch: false` and `server.beforeReady` | gone: the owner's word; in-chat provider switching is upstream's again       | gone                                                              |

## The seam list

`server.seams: readonly string[]` on `PluginServerContext` lists the ids this build carries:
`S1` to `S9`. The list is `packages/server/src/server/plugins/seams.ts`, one line per id; upstream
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
  opening the target with `reason: "create"`: the target's `agent.open.before` runs, and
  `agent.create.before` and `agent.create.after` do not. The fork has no guard of its own against
  it, on the owner's word: a switch the app or a client asks for is carried out for any provider, and
  a plugin that gives a seat its provider learns of the switch only from the agent's new provider and
  that opening. The fork keeps S1/S5/S6 invariants across the switch and its crash recovery
  (`closeLiveSessionForSwitch`, `reconcilePendingProviderSwitchUnlocked`, and
  `interruptRunForSwitch`).
- **ACP MCP capability filtering.** Upstream (`acpMcpServers` in `agent/providers/acp-agent.ts`)
  withholds HTTP MCP servers from `session/new` / `session/load` / `session/resume` when the ACP
  agent reports `mcpCapabilities.http === false`. The fork adds nothing.
- **Codex goals.** Paseo starts every Codex app server with `--enable goals` when the Codex
  version takes it (`codex-app-server-agent.ts`), which outranks the Codex home's own
  configuration, so every Codex agent runs with goals on. A provider whose options hold a
  `features.goals` key is laid and loaded unchecked, but every create and every resume of an agent
  on it is refused when the Codex session is built (`validateProviderOptions` against upstream's
  strict schema, `agent/providers/codex/options.ts`, in `codex-app-server-agent.ts`), and an agent
  whose own stored options hold the key is refused at every resume, whatever its provider holds.
- **Deleting an agent.** A plugin's client deletes no agent: an agent is deleted by upstream's
  `paseo delete` (`delete_agent_request`), which closes it, removes its record and drops its
  timeline, archived or not, or from the app. The CLI's `--json` answer names the agents it deleted.
- **The finish notice and the creator's name in an agent's own create.** An agent creating another
  through `create_agent` is subscribed to it by upstream's agent subscriptions
  (`agent/agent-subscriptions/`, kept in the daemon's database across a restart) unless it passes
  `detached: true` or `subscribe: false` (`subscribe` defaults to the opposite of `detached`); it
  hears the child finished, errored, asking a permission, or closed while active, and
  `subscribe_agent` subscribes it to any agent. The child's first prompt is upstream's message from
  its creator (`source` in `agent/create-agent/create.ts`). The create hook neither reads nor
  settles either.
- **The skill selection.** Nothing in the fork lets a plugin change which of Paseo's orchestration
  skills are installed. The generic config patch (`paseo.config.patch`, `set_daemon_config_request`)
  ignores `skills.selection`: upstream's patch schema passes an unknown key through and the config
  store keeps only the fields it supports (`pickSupportedPatchFields` in `daemon-config-store.ts`),
  so the request succeeds, answers with the selection as it was and changes nothing on disk.
  `config.get` (`get_daemon_config_request`) still reports `skills.selection`. The selection is set
  from the app's skill settings (`agent.skills.save_selection.request`) or in `config.json`.
  Upstream's own case in `orchestration-skills/internal/selection-store.test.ts` ("does not expose
  selection through the generic config patch path") stands as upstream wrote it.
- **The agent tools' endpoint.** Upstream serves `/_internal/mcp/agents` (`bootstrap.ts`: `createMcpHandler`
  of `@modelcontextprotocol/server`, through `toNodeHandler` of `@modelcontextprotocol/node`) to a
  client of protocol `2026-07-28` by that version's per-request envelope, and to a client of a 2025
  version statelessly, the library's `legacy` serving. Each request builds the caller's server afresh
  from its `callerAgentId`, so the tools it is offered, S7's `_meta` and its provider's tool policy are
  the same in both. A call of a tool the caller is not offered is an error of the MCP call
  (`Tool <name> not found`). Every request is authenticated first, before any MCP processing
  (#12599, `resolveAgentMcpCaller` in `auth.ts`): the capability token the daemon gives each agent it
  launches with Paseo's tools makes the caller that agent, and a `callerAgentId` naming another agent
  is refused with 403; a request with no authorization header on the daemon's owner socket
  (`owner-ipc.ts`: a Unix socket under `$XDG_RUNTIME_DIR/paseo` or the temp folder's
  `paseo-<uid>`, named by a hash of the Paseo home; on Windows a named pipe, new at each start), or
  one with the daemon's password, makes an owner caller, which `callerAgentId` names; any other
  request is refused with 401, whether or not the daemon has a password. Upstream (#13415) removed
  the `$PASEO_HOME/local-credential` file that made an owner caller before.
  Agents reach it at a loopback address the daemon owns (`loopback-agent-endpoint.ts`, #11144): the
  primary listener when it is TCP on a loopback or wildcard address, else a server of its own on
  `127.0.0.1` that serves only `/_internal/mcp/agents` and `/api/terminal-activity` to a loopback peer naming a
  loopback host.
  Which agents reach it is decided at each launch (`resolveSessionToolSupport` in
  `agent/agent-manager.ts`). Paseo's tools go to an agent only where they are wanted: the session
  is not internal, its config names no `paseo` MCP server of its own, and Paseo's tools are on for
  the daemon and the provider's tool policy, or voice is on. Then a provider whose client declares
  `supportsNativePaseoTools` (Claude; OMP; OpenCode with its bridge) is handed the caller's tool
  catalog in the launch context, by the daemon's catalog factory (`bootstrap.ts` sets it), and
  serves Paseo's tools from a server in its own process, with no token; any other provider (Codex
  and the ACP agents among them) reaches this endpoint with a token, where the daemon serves it.
  An agent for which they are not wanted gets neither.
  The fork adds nothing; its proofs that a client of either version gets the same, and is refused
  the same without a credential, are in `plugins/agent-tools.e2e.test.ts`, which calls as the owner
  over the test daemon's owner endpoint and as an agent with its own launch token.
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
    at its next tool listing, plugin tool call or prompt, and swap in that instance's tools at once.
    An agent that reaches Paseo's tools at the endpoint (see "The agent tools' endpoint") lists them
    at its next listing, busy or held by S6, without reopening. An agent served in its own process
    lists the tools and schemas its launch was handed until its session reopens; a call it makes
    runs the restarted plugin's tool of that name, and one the new instance no longer has answers a
    tool result with an error ("Plugin tool is not available: <name>"). An agent's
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
  a queued delivery's prompt (an agent's message, a notice) before it publishes `turn_started`, and
  (#13555) every accepted prompt that carries a client message id, a plugin's direct send among
  them, so `turns.ts` keeps rows of a turn not started yet, one turn per agent and bounded, for that
  turn; a runtime's close drops them, since no turn of that runtime starts after it.
- A tool call item in `items` whose command failed carries its exit code in `detail.exitCode`: from
  the provider, else read from Claude's "Exit code N" failure text. App timelines are unchanged.
- A prompt's `plugin` source comes from the plugin's daemon session: `send_agent_message_request`
  from a `plugin:<id>` client notes its `messageId` (the latest `PLUGIN_PROMPTS`, `turns.ts`). A text
  a plugin delivers through S3 is a `plugin` prompt with its delivery `messageId`. A prompt Claude
  Code submits for a Claude Code plugin of its own reaches the timeline as a user row with no client
  message id (`routeSdkMessageFromPump` in `agent/providers/claude/agent.ts`), so S1 gives it the
  source `person`.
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
  none; S8's `systemPromptMeta` makes it send one (see S8).
- **On Claude**, upstream (#13170) keeps the system prompt Claude Code recorded for a conversation
  while the composed append (the agent's system prompt with what the daemon and plugins append) is
  the one a receipt in the session's persistence names (`planPromptSnapshot` in
  `agent/providers/claude/agent.ts`); a resume without a matching receipt sends
  `systemPrompt.snapshot: false`, and that conversation sends it at every later launch. So: a live
  reload with a changed prompt resumes with `snapshot: false` and the new prompt; a live reload with
  the same prompt keeps the record; a stored reload sends nothing and the next open does the same
  by the same rule, as the record keeps its persistence. A conversation whose persistence holds no
  receipt, and one already detached, sends `snapshot: false` at every launch, whatever the text.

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
`PaseoAgentHandle.update` (`PaseoAgentUpdateOptions`), `PaseoProjectActions.remove`,
and `PaseoProviderActions.listUsageReports` (`PaseoUsageReportsOptions`, `PaseoUsageReportsResult`)
in `packages/client/src/index.ts`.

- `update` sets the name and adds labels as given.
- `listUsageReports` sends upstream's `usage.list_reports.request` and answers its reports: one
  agent's session (`agentId`; an agent the daemon does not know is refused) or the reports named by
  `reportIds`, not both; `forceRefresh` fetches again inside the cache time; `onReport` gets each
  report as it comes.

**Why upstream does not give it.** Upstream gives a plugin its client only inside hooks and
handlers, and its SDK has no agent update, project removal or the newer usage listing. An agent is
deleted by upstream's CLI (see "Deleting an agent").

**Upstream files:** `packages/plugin/src/server/contracts.ts`,
`packages/server/src/server/plugins/plugin-process.ts`, `packages/client/src/index.ts`,
`public-docs/sdk/reference.md` (a row). New: `plugins/seams.ts`; tested in
`plugins/plugin-sdk-seams.e2e.test.ts`.

## S5: the create hook knows the new agent; an opening keeps env

`agent.create.before` sees the new agent's id, its creator (from the `paseo.parent-agent-id` label)
and its labels; `agent.open.before` may name keys of its env that Paseo keeps. The
contract: `PluginAgentCreateRequest` and `PluginSessionOpenRequest` (`persistEnv`) in
`packages/plugin/src/server/lifecycle.ts`; for a plugin's author, `public-docs/plugins/hooks.md`,
the Seatwork fork's paragraph under "Hooks" and the field table of "agent.open.before".

- A hook's result follows upstream's rule for these hooks: a field it leaves out is unchanged. A
  result may be the whole request with its changes, or only the fields it sets; the next hook and
  the create read the request with those changes. It may leave out any field. `agentId`,
  `parentAgentId` and `labels` it may only read: one that changes any of them refuses the create
  ("agent.create.before hooks cannot change the agent id, parent or labels"). `config`, `env` and
  `metadata` it leaves out keep what it was handed, an earlier hook's change among them. Throwing
  refuses the create; an agent creating through `create_agent` gets the error as the tool's error.
- The finish notice of an agent's own create and how its first prompt names the creator are
  upstream's (see "The finish notice and the creator's name in an agent's own create").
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
cannot tell which agent it makes, who creates it or with which labels; upstream keeps a create's env (`launchEnv`) but
none of an opening's, and its refresh replays a plugin's open from the request the session was
opened with, without the env the open kept. Upstream's rule that a result may leave fields out (`PluginHookRequestResults`)
took the place of S5's own read-only fields: S5 puts its fields under that rule and adds none beside it.
Upstream strips a create result's unknown keys (#12874, `.strip()`); S5's fields are in that schema,
so they are kept.

**Upstream files:** `packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
and under `packages/server/src/server`: `plugins/lifecycle/index.ts` (the create and open entries of
`validateBeforeResult`), `agent/agent-manager.ts`, `agent/agent-storage.ts`,
`agent/agent-projections.ts`, `plugins/session-attachments.ts` (the refresh base and `persistEnv` in
the launch contract), `plugins/agent-tools.ts` and `plugins/index.ts` (`sessionLaunched` hands the
base on); `public-docs/plugins/hooks.md`. New: `plugins/lifecycle/session-env.ts`,
`plugins/lifecycle/agent-create-results.test.ts`, `plugins/agent-create-hook.e2e.test.ts`.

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
