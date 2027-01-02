# Seatwork seams

This fork is upstream Paseo plus additive plugin-API changes. A plugin checks a seam by its id in
`server.seams`, never by version. Each section says what the seam is, the upstream files it
touches and why upstream alone does not give it.

This stack is released from branch `seatwork-023`, the fork's branch for upstream's 0.23 releases.
Git says the rest, in a checkout of the stack:
`git describe --tags --abbrev=0 --exclude='*-*' HEAD` prints the upstream tag it sits on;
`git log --oneline --reverse <that tag>..HEAD` lists the stack, kept squashed by seam: one commit
for each seam, one for each carried fix and one for what belongs to no seam, then any commit made
on top since the last squash;
`git describe --tags --abbrev=0 HEAD` names the newest tag on it, and
`git tag --contains <a seam's commit>` every release that carries that seam. Each section's contract is its type file, named under it, and the `public-docs/` page
where there is one. Hook names are upstream's
(`agent.turn.after`, `agent.open.before`, …); the names a plugin registers through the deprecated
`server.on`/`server.before` still reach the same hooks.

## Ids

An id names what its seam carries. A plugin checks each seam by its id, not by the daemon's version,
so an id once given keeps its meaning.

## The seam list

`server.seams: readonly string[]` on `PluginServerContext` lists the ids this build carries, from
`packages/server/src/server/plugins/seams.ts`, one line per id (`packages/plugin/src/server/contracts.ts`
holds the type, `plugins/plugin-process.ts` hands it over). Upstream Paseo has no `seams`, so a
plugin reads `server.seams?.includes("agent.reload")`. Each has its section below:

- `turn.result`
- `agent.reload`
- `agent.deliver`
- `agent.hooks`
- `tools.eager`
- `acp.pluginSystemPromptOnLoad`
- `plugins.rpc`

## What the fork leaves to upstream

- **Agent messages the fork wrote raw.** While the fork carried upstream's PR #7523, it wrote an
  agent's message into the leading envelope marked `body="raw"`. Upstream's own form of that fix
  (#11175, a trailing marker) does not read that mark: where a timeline is rebuilt from a provider's
  history, such a message holding `<`, `>` or a bare `&` shows as a person's message holding the
  envelope. No compatibility reader is carried for it.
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
  `sandbox`. Tested at the CLI's arguments in `agent/providers/claude/agent.settings-route.test.ts`.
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
  `agent.create.before` and `agent.create.after` do not. The fork adds no guard against
  it: a switch the app or a client asks for is carried out for any provider, and
  a plugin that gives a seat its provider learns of the switch only from the agent's new provider and
  that opening. The fork keeps the `turn.result` and `agent.hooks`
  invariants across the switch and its crash recovery (`admitProviderSwitch`,
  `closeLiveSessionForSwitch` and `reconcilePendingProviderSwitchUnlocked`).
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
- **What a plugin does outside a hook.** Upstream gives a plugin its client from its start
  (`server.paseo`), on which it renames and labels an agent (`agents.ref(id).update({ title, labels })`),
  deletes one, removes a project (`projects.remove`, whose answer says when it is blocked) and lists
  usage reports (`usage.list`). The fork adds only `seams` beside it.
- **Deleting an agent.** A plugin deletes an agent by its handle, `agents.ref(id).delete()`
  (`delete_agent_request`): the daemon closes it, removes its record and drops its timeline, running,
  at rest or archived, and refuses none for its state. `paseo delete` and the app send the same
  request. `archive()` keeps the record and the history.
- **The finish notice and the creator's name in an agent's own create.** An agent creating another
  through `create_agent` is subscribed to it by upstream's agent subscriptions
  (`agent/agent-subscriptions/`, kept in the daemon's database across a restart) unless it passes
  `detached: true` or `subscribe: false` (`subscribe` defaults to the opposite of `detached`); it
  hears the child finished, errored, asking a permission, or closed while active, and
  `subscribe_agent` subscribes it to any agent. From 0.23.3 (#15338) it also hears `finished` when a
  Pi child at rest has compacted on a `/compact` another agent sent: no turn ran, so plugins get no
  `agent.turn.after` for it. The child's first prompt is upstream's message from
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
  from its `callerAgentId`, so the tools it is offered, `tools.eager`'s `_meta` and its provider's
  tool policy are the same in both. A call of a tool the caller is not offered is an error of the
  MCP call (`Tool <name> not found`). Every request is authenticated first, before any MCP
  processing (#12599, `resolveAgentMcpCaller` in `auth.ts`): the capability token the daemon gives
  each agent it launches with Paseo's tools makes the caller that agent, and a `callerAgentId`
  naming another agent is refused with 403; a request with no authorization header on the daemon's
  owner socket (`owner-ipc.ts`: a Unix socket under `$XDG_RUNTIME_DIR/paseo` or the temp folder's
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
  cleared; the running instance is stopped (`shutdown`, then SIGTERM and SIGKILL per the shutdown
  timeouts in `plugins/runtime.ts`); then the source is read, checked and compiled (in a node process of its
  own, `plugins/compiler.ts`, which changes nothing of this order) and the new instance is
  launched and its `contribute` run (`startPlugin`, `loadDirectoryPlugin`); then the plugin is ready.
  - **A source that does not build.** The reload fails with the build's error, and the old instance
    is already gone: the plugin stays down, `paseo plugin ls` shows it `failed` with that error, its
    RPCs answer `Plugin is not available: <id>`, and no hook, event or agent tool of it runs. Its owner
    recovers by putting a source that builds in place (the fix, or the last good checkout) and
    reloading again; the plugin is then `running` with the new instance.
  - **What a reload does in the gap.** Because the build and start happen after the old instance
    stops, the plugin is absent until the new instance is ready: lifecycle events are not delivered (a turn that ends in the gap reaches no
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
    at its next listing, busy or at rest, without reopening. An agent served
    in its own process lists the tools and schemas its launch was handed until its session reopens;
    a call it makes runs the restarted plugin's tool of that name, and one the new instance no
    longer has answers a tool result with an error ("Plugin tool is not available: <name>"). An
    agent's session reopens before its next prompt while it is at rest, and only when the provider
    launch the rerun gives differs from the running one (`launchesMatch`, which compares
    `launchContract`); upstream (#11938) also defers the reopen while provider subagents,
    background work, or `canStopRuntime()` say the runtime is not safe to stop. The gap above stays, so reload a plugin only while
    the room it serves is quiet, with a source that builds.

## turn.result: a turn's result, structured

Plugins get a turn id that is unique for the agent's whole life, what the turn did when it ends, and
a turn end for every turn they saw start, including one cut by a runtime close or a daemon that
stopped without closing it.

The contract: `PluginHookEvents["agent.turn.before"]` and `["agent.turn.after"]`, `PluginTurn`,
`PluginTurnOutcome`, `PLUGIN_TURN_CUT_CAUSE`, `PluginTurnResult` and the types it holds, in
`packages/plugin/src/server/lifecycle.ts`; for a plugin's author, `public-docs/reference/plugins.md`,
"Turns on the Seatwork fork". The result's bounds are the constants at the head of
`packages/server/src/server/plugins/lifecycle/turns.ts` (`RESULT_ITEMS`, `RESULT_CHARS`,
`TURN_PROMPTS`), which also builds `turn.id` and `finalText`.

- A turn the daemon cuts ends with `outcome: { kind: "canceled", reason, cause }`. `cause` is
  `agent_closed` (the runtime closes, as at daemon shutdown or a live session closed for a provider
  switch, with the turn still running),
  `agent_reloaded` (a turn the provider started on its own after a reload refused or canceled the
  running one and before the old session closed), `turn_superseded` (a new turn started without an
  end for the last), or `daemon_restarted`. A provider or person cancel has no `cause`.
  `daemon_restarted` is emitted once at startup, after plugins start and before schedules start and
  connections are accepted, for each agent record that still names a running turn, archived or not
  (an archive is stored before its runtime closes); the record then drops it, and keeps what else was
  written to it meanwhile (`clearActiveTurn` in `agent/agent-storage.ts`). The turn a record names
  tells, never its status, which startup recovery has set by then.
- Each hook names the account its turn ran for, as upstream's do (`DaemonCaller`): a turn superseded
  or cut by a close names its own, and one cut by a restart names the daemon's system account, since
  the daemon that knew went with it.
- The agent record in `paseo.db` keeps `activeTurn: { turnId, startedAt }` while a turn runs (a field
  of `RAW_STORED_AGENT_SCHEMA` in `agent/agent-storage.ts`, which drops, at every read, write and the
  one import of the older JSON records, each key it does not name), so the restart end
  carries the same `turn.id` plugins saw at the start. Reconciling a committed provider switch
  after a crash (`reconcilePendingProviderSwitchUnlocked`) clears any stale `activeTurn` from the
  previous provider's record.
- A turn's prompts include those recorded under its id before it started: upstream (#12571) records
  a queued delivery's prompt (an agent's message, a notice) before it publishes `turn_started`, and
  (#13555) every accepted prompt that carries a client message id, a plugin's direct send among
  them, so `plugins/lifecycle/turns.ts` keeps rows of a turn not started yet, one turn per agent and bounded, for that
  turn; a runtime's close drops them, since no turn of that runtime starts after it.
- A tool call item in `items` whose command failed carries its exit code in `detail.exitCode`: from
  the provider, else read from Claude's "Exit code N" failure text. App timelines are unchanged.
- A prompt's `plugin` source comes from the plugin's daemon session: `send_agent_message_request`
  from a `plugin:<id>` client notes its `messageId` (the latest `PLUGIN_PROMPTS`, `plugins/lifecycle/turns.ts`). A text
  a plugin delivers through `agent.deliver` is a `plugin` prompt with its delivery `messageId`. A
  prompt Claude Code submits for a Claude Code plugin of its own reaches the timeline as a user row
  with no client message id (`routeSdkMessageFromPump` in `agent/providers/claude/agent.ts`), so
  `turn.result` gives it the source `person`.
- A notice about another agent (its finish, error, permission request or close) that opens a turn
  is an `agent` prompt from that agent, by its id. Upstream projects such a notice as a tool call
  named by its event, labelled with the agent's title or id; the fork keeps the agent's id and the
  event on that item as `agentNotice` where it is projected (`agent/agent-messages/notice-source.ts`),
  and `turn.result` builds the prompt from it, never from the label or the text. The field stays in
  the daemon: the wire schema drops it, so clients see upstream's item. A plugin that builds its
  record from a turn's `items` reads such a notice as a tool call by its name and label, without its
  text; the prompt carries the text.

- **`timeline`.** Upstream 0.16.0 took the deprecated `timeline` field out of `agent.turn.after`'s
  type, and `turn.result` does not add it back. The daemon's runtime still adds `timeline: []` to
  every `agent.turn.after` a plugin process receives (`plugins/runtime.ts`,
  `COMPAT(pluginTurnTimeline)`, upstream's, to be removed after 2027-05-31); a plugin reads `result`
  instead.

**Why upstream does not give it.** Upstream's turn events carry the provider's turn id, which
repeats across an agent's sessions, and no history of the turn; a turn cut by a close or a restart
has no end.

**Upstream files:** `packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
`packages/plugin/src/boundaries.test.ts`, and under `packages/server/src/server`:
`plugins/lifecycle/index.ts` (its turn events are published by `PluginTurns` in `plugins/lifecycle/turns.ts` instead), `agent/agent-manager.ts`,
`agent/agent-storage.ts` and `agent/agent-storage-table.ts` (the archived agents whose record names a turn), `agent/agent-storage.test.ts`, `agent/agent-projections.ts`, `bootstrap.ts` (`emitInterruptedTurns`),
`session.ts` (a plugin session's message id), `agent/agent-manager.test.ts`,
`agent/agent-messages/envelope.ts` (the notice's source on its item), `agent/agent-messages/envelope.test.ts`;
`public-docs/reference/plugins.md`. New: `plugins/lifecycle/turns.ts`, `plugins/lifecycle/turns.test.ts`, `agent/agent-messages/notice-source.ts`, `plugins/turns.e2e.test.ts`,
and with `agent.deliver` `plugins/turn-deliveries.e2e.test.ts`.

## agent.reload: reload an agent's system prompt

A plugin gives an agent a new system prompt, which it keeps, and learns whether a live session or
only the stored agent took it. The contract: `PaseoAgentHandle.reload` with
`PaseoAgentReloadOptions`, `PaseoAgentReloadResult` and `PaseoAgentReloadError`, in
`packages/client/src/index.ts`.

- An open, idle agent: its session is closed and resumed with the new prompt. Agent id, provider
  session and timeline stay. Answers `live_session`.
- An agent that is not open: the stored record's `config.systemPrompt` is replaced, and the next
  open resumes with it. Answers `stored_agent`.
- A running agent, a pending permission included, is refused with `code: "agent_running"`: a reload
  never cancels a turn. The check runs inside the agent's lifecycle mutation (`refuseBusyReload` in
  `agent/agent-manager.ts`). A turn the provider starts on its own after the check ends with
  `turn.result`'s `agent_reloaded` cut.
- **An agent at rest whose background work runs** is refused with the same code, because the reload
  would end that work with the provider's process. Upstream makes such an agent `idle`, so the check
  reads upstream's own signals. Every agent is refused while a provider subagent of it runs. Beyond
  that:
  - **A provider with `hasPendingWakeup` (Claude)** is refused while it says a turn will start by
    itself: a live task, an end its model has yet to be told, a one-shot `ScheduleWakeup`.
    - A task Claude marks `ambient` (no activity, such as a watcher) or `awaited` refuses no reload,
      while listed or after: it may run as long as the agent, or leave the list without a
      `task_notification`. A reload ends it. The fork leaves such tasks out of `hasPendingWakeup`
      itself (`isQuietTask` in `agent/providers/claude/runtime-safety.ts`), so upstream's agent
      subscriptions no longer wait on one that left the list so; the inventory they also read, and
      `canStopRuntime()`, still count them.
    - Any other task that leaves the list without a `task_notification` keeps the agent refused until
      its Claude process ends. Claude's SDK says a task can, "as when its process ends".
    - The inventory is not asked, because it lists the marked tasks too; nor is `canStopRuntime()`,
      which also says no for a recurring cron, which never settles, and for a CLI that sends no list
      of tasks: such an agent would never reload. A reload ends a session's recurring cron.
    - After a person stops a task the agent is refused until its next turn has ended
      (`notificationTurnId`).
  - **Any other provider** is refused while its background work inventory lists work, as upstream's
    reopen for a changed plugin has it (`isPluginSessionIdle`), or while `canStopRuntime()`, where it
    has one, does not say yes within its bound. The inventory can lag a turn's end: Codex reads it by
    a request that end starts.
    - A no that comes from such an open request passes, and the caller asks again. One from a provider
      that cannot answer does not: a probe that fails or hangs each time, a Codex app server without
      `thread/backgroundTerminals/list`, an exited provider process. Asking again does not help there:
      the agent keeps its prompt until its session is closed, and a reload asked then is stored.
- The prompt is persisted with the agent record and survives a daemon restart.
- What a reload changes at the model is the provider's: the new prompt reaches the model only where
  the provider sends a system prompt when it opens the session again. Upstream's custom ACP provider
  (`extends: "acp"`) sends none; its bundled Antigravity provider does (see
  `acp.pluginSystemPromptOnLoad`).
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

**Why a provider file changes.** The marks are on Claude's list of tasks, which `runtime-safety.ts`
keeps, and nothing it hands on carries them. Its edit is a set, what fills and empties it, and the test of a mark.

**Upstream files:** `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client-core.ts`,
`packages/client/src/index.ts`, and under `packages/server/src/server`: `agent/agent-manager.ts`
(`refuseBusyReload`), `agent/providers/claude/runtime-safety.ts`, `session.ts`,
`authorization/operation-permissions.ts`, `session/session-scope-guard.ts` (the request is held to
the caller's scope). New:
`agent/agent-reload.ts`, `agent/agent-reload.test.ts`; tested in `plugins/plugin-sdk-seams.e2e.test.ts`.

## agent.deliver: plugin delivery to an agent, by when it should land

A plugin hands the daemon a text for an agent and says when it lands. The daemon keeps it until
then, so the plugin neither polls the agent's state nor steers a running turn.

The contract: `PaseoAgentHandle.deliver` (on `agents.ref(id)`) and `PaseoAgentDeliveryError` in
`packages/client/src/index.ts`, `AgentDeliveryOptions` and `AgentDeliveryReceipt` in
`packages/client/src/daemon-client-core.ts`, and the refusal codes, `AgentDeliveryRefusal`, in
`packages/protocol/src/agent-delivery.ts`.

- `idle` starts a turn when the agent is at rest; while a turn runs, or a prompt is about to replace
  one, it waits for the turn to end and then starts its own. It never steers. Several waiting `idle`
  texts of one plugin go in one turn, joined by a blank line, with the first one's `messageId`.
  - A turn the provider starts by itself is such a turn. Background work with no turn open is not:
    the text starts its turn at once.
  - Behind a replacing prompt it waits whoever started the replaced turn, a prompt or the provider,
    also when that turn fails before its interrupt settles (`isReplacingRun` in
    `agent/agent-manager.ts`).
  - A prompt whose turn never starts, because its start failed or was canceled, lets the text go at
    once (`onStartGivenUp`): the last state event comes while that prompt still holds the agent.
- `now` interrupts the running turn (a stop order) and starts a turn with the text. It goes around
  upstream's queue of agent messages (`agent-messages/delivery.ts`): the agent reads the plugin's text
  alone, never joined with a message waiting there, and the queue delivers those in turns of their
  own after it, unless a Stop holds them.
- A text whose own turn is cut before it starts (by a Stop, an archive, a reload, a rewind or a close
  while the provider starts it, by the provider's own cancel of the start, or by a later prompt once
  the start outlasts the manager's rescue timeout, `replaceRunWhenAdmitted` in
  `agent/agent-manager.ts`) is not counted dispatched: a `now` is answered with an error, and its
  repeat under the same id sends it again (tested); an `idle` batch stays waiting and is tried again
  (tested across a restart; in a running daemon, after its retry wait, read).
- From 0.23.3 (#15431) a Claude whose process could not be made ready refuses the start, as other
  providers do, so a text it was given is not counted dispatched either; `agent.turn.after` tells of it
  as a failed turn with no `result`. Before, it was a turn that started and failed, and the text was
  counted.
- A `now` whose interrupt the provider does not settle in the manager's bound (a Claude stop that
  stays uncertain) is answered with an error: the turn runs on, the text is not counted dispatched,
  and its repeat under the same id tries the interrupt again (tested).
- A turn it starts, `now` or `idle`, runs on the daemon's system account: a waiting text may outlive the
  session and the daemon that took it, so its caller is not kept. The turn's hooks name that account
  (`DaemonCaller`), and `turn.result` names the plugin by the prompt's source instead.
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
  inside `archiveAgentForClient` never dispatches onto an archiving agent). An agent archived while
  the daemon starts, before the file is read, has its texts dropped by the first `flush`, and the
  other agents' stay (tested). A plugin reads a refusal by its `code`.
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
agent messages. Upstream's queue still does not give this seam's contract (`agent.deliver` and typed
`AgentDeliveryRefusal` codes read by `code`), its per-text and per-turn character cap
(`PLUGIN_DELIVERY_LIMITS.textChars`) with same-plugin batching on idle, its remembered dispatched
ids returning the original delivery status across restarts, its refusal without unarchiving an
archived recipient, its Stop-independent idle flushing (upstream's Stop holds its queue until a
person sends), or a `now` delivery that goes around upstream's queue and any queued provider
switches. `agent.deliver` keeps those guarantees on its own store (`plugin-deliveries.json`).

**Upstream files:** `packages/protocol/src/messages.ts`, `packages/client/src/daemon-client-core.ts`,
`packages/client/src/index.ts`, and under `packages/server/src/server`: `agent/agent-manager.ts`
(`isReplacingRun`, `onStartGivenUp`), `agent/agent-sdk-types.ts` and
`agent/providers/codex-app-server-agent.ts` (`promptSource`, which leaves a skill mention literal),
`session.ts`, `websocket-server.ts`, `bootstrap.ts`, `authorization/operation-permissions.ts`,
`session/session-scope-guard.ts`, `authorization/session-scope.test.ts` (with `agent.reload`), and the session
test stubs (`test-utils/session-stubs.ts`, `session.test.ts`, `session.workspace-git-watch.test.ts`,
`session.workspace-resolution-invariants.test.ts`, `session.workspaces.test.ts`,
`snapshot-mutation-ownership.test.ts`, `wire-compat.test.ts`), and the fake provider's
`beforeStartTurn` (`test-utils/fake-agent-client.ts`), for a turn cut while it starts. New:
`packages/protocol/src/agent-delivery.ts`, `agent/plugin-delivery/index.ts`,
`agent/plugin-delivery/index.test.ts`, `agent/plugin-delivery/store.ts`,
`plugins/delivery.e2e.test.ts` and, with `turn.result`,
`plugins/turn-deliveries.e2e.test.ts`.

## agent.hooks: the create hook knows the new agent; an opening keeps env

`agent.create.before` sees the new agent's id, its creator (from the `paseo.parent-agent-id` label)
and its labels; `agent.open.before` may name keys of its env that Paseo keeps. The
contract: `PluginAgentCreateRequest` and `PluginSessionOpenRequest` (`persistEnv`) in
`packages/plugin/src/server/lifecycle.ts`; for a plugin's author, `public-docs/reference/plugins.md`,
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
  secret in `persistEnv`: the record is plain text in `paseo.db`, and an older daemon's JSON records
  stay in the folder upstream's import renames.
- `agent.create.before` runs when an agent is made, never when a stored agent is opened again, one
  with no provider session to resume included; that opening gets the kept env back all the same.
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
took the place of the seam's own read-only fields: the seam puts its fields under that rule and adds
none beside it. Upstream strips a create result's unknown keys (#12874, `.strip()`); the seam's
fields are in that schema, so they are kept.

**Upstream files:** `packages/plugin/src/server/lifecycle.ts`, `packages/plugin/src/server/index.ts`,
and under `packages/server/src/server`: `plugins/lifecycle/index.ts` (the create and open entries of
`validateBeforeResult`), `agent/agent-manager.ts`, `agent/agent-manager.test.ts`, `agent/agent-storage.ts`,
`agent/agent-storage.test.ts`, `agent/agent-projections.ts`, `plugins/session-attachments.ts` (the refresh base and `persistEnv` in
the launch contract), `plugins/agent-tools.ts` and `plugins/index.ts` (`sessionLaunched` hands the
base on); `public-docs/reference/plugins.md`. New: `plugins/lifecycle/session-env.ts`,
`plugins/lifecycle/agent-create-results.test.ts`, `plugins/agent-create-hook.e2e.test.ts`.

## tools.eager: an agent tool may load up front, and on Codex run without approval

A plugin's agent tool may be marked to load up front and, on Codex, to run without asking. The
contract: `alwaysLoad` and `preapproved` on `AgentToolDefinition` in
`packages/plugin/src/server/agent-tools.ts`; for a plugin's author, `public-docs/reference/plugins.md`,
"Attach tools to agents".

- **`alwaysLoad`.** The tool is listed on Paseo's MCP server with `_meta["anthropic/alwaysLoad"]`,
  by either delivery (see "The agent tools' endpoint"): the server a Claude agent runs in its own
  process is built from the catalog its launch was handed by the same function
  (`createPaseoMcpServer` in `agent/mcp-server.ts`) as the endpoint's, which lists it so to a client
  of either protocol version. So Claude Code loads it up front instead of deferring it behind its tool search, while Paseo's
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
  restarted to mark a tool reopens the idle session at its next prompt with the new grants. A busy
  agent at the endpoint lists the new mark at its next listing without reopening; one
  served in its own process (Claude) lists its launch's marks until it reopens.

**Why upstream does not give it.** Claude Code defers every tool of the injected `paseo` server,
and Codex in code mode lists them only inside `exec`; Codex asks before every call to that server's
tools, and `toolPolicy.preapproved` cannot name it.

**Why a provider file changes.** What `tools.eager` carries on Codex lives in the Codex provider
alone: it turns the injected `paseo` server into a Codex `mcp_servers` entry of the thread's config,
and only it receives the launch context when it makes a session. In `codex-app-server-agent.ts`: two
imports, two fields of the session's deps, two calls around the config where the session builds it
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
`public-docs/reference/plugins.md`. New: `agent/tools/eager-tool-meta.ts`,
`agent/tools/preapproved-tools.ts`, `agent/tools/codex-paseo-server.ts`, `plugins/agent-tool-approval.e2e.test.ts` and
`plugins/codex-offered-tools.e2e.test.ts` (both run a real Codex app-server on a stub Responses
endpoint and skip without `codex`).

## acp.pluginSystemPromptOnLoad: a plugin's ACP provider gives a new session its system prompt by session/load alone

Some ACP agents keep what `session/new` metadata carried in the conversation itself and add to it
what a later `session/load` carries, so after `agent.reload` the model reads both prompts. Such an
agent, given its prompt by `session/load` alone, reads only the last one it was loaded with (seen on
`agy` 1.6.4). A provider that a plugin registers with `runAcpProvider` asks for that with one option.
The contract: `systemPromptOnLoadOnly` on `AcpOptions` in `packages/plugin/src/server/acp.ts`; for a
plugin's author, `public-docs/plugins/providers.md`, "Adapt an ACP agent".

- **A new session** is opened by `session/new` without `_meta`, loaded at once with the metadata the
  provider's transformers supply in `sessionOpen`, and only then given the agent's configured model,
  mode, thinking option and settings, because a load may set them back. What the load replays is
  dropped, the session being new. Of the modes and options a load's answer leaves out, or gives
  empty, what `session/new` said stands, with what the agent sent during the load over it. The
  metadata goes whole: the option does not look for a system prompt in it.
- **State sent right behind a load's answer** (options, mode, commands, usage) applies over that
  answer and before the agent's configuration, on a new session and a reopened one. Upstream holds
  it with the replies until the session is open, so on an agent whose replay ends at its answer it
  lands on the configured model and mode, and turns off auto-accept.
- **The MCP servers** go in both requests. ACP requires the field in both and does not say that a load
  of a session already open connects the servers it names, so a `session/new` without them could leave
  the agent without Paseo's tools. Whether an agent starts a stdio server twice for the two requests is
  the agent's; it is not tested on `agy`.
- **On `agy` before 1.5.15**, whose replay may come after its answer, what the agent sends on its own
  between the opening and the first prompt is dropped on a new session too, as upstream drops it on a
  reopened one. Turns are not affected.
- **`agy` was seen to load a session it has just opened, one with no turn, on 1.6.4 only.** The
  provider takes 1.5.1 and later and sets the option for all; on a version that says it takes a system
  prompt and refuses such a load, every new session with a prompt would fail to open.
- **An agent that does not offer `loadSession`** is refused before a session is created: it would run
  without its prompt. A load that fails after `session/new` fails the open too, and leaves the agent
  an empty session of its own that nothing in Paseo names.
- **No metadata**, or the option absent or `false`: every request is upstream's, and no load is sent.
- **A reopened session**, `agent.reload`'s included, is upstream's: one `session/load` with the
  metadata of now.
- The bundled Antigravity provider sets the option, so `antigravity` and every provider that
  `extends: "antigravity"` have it, on an `agy` that says it takes a system prompt. A custom provider
  that `extends: "acp"` runs on another adapter and has neither the option nor a system prompt.

**Why upstream does not give it.** Upstream's adapter sends the metadata in `session/new` and in each
`session/load`, and never loads a session it has just opened.

**Why a provider file changes.** `plugins/antigravity-provider/server/provider.ts` gets the option
alone: which agent keeps its first prompt is that agent's provider's to know. In
`acp-internal/connection.ts`, two calls in `open()` and the methods they call (`openNewSession`,
`applyStateBehindLoad`), and in the gate that holds what follows a load's answer, a lane of its own
for state (`stateLane`): they use the connection's own requests and replay state.

**Upstream files:** `packages/plugin/src/server/acp.ts`,
`packages/plugin/src/server/acp-internal/connection.ts`,
`plugins/antigravity-provider/server/provider.ts`, `public-docs/plugins/providers.md` and its
`.zh-CN.md`. Tested in `packages/plugin/src/server/acp.system-prompt-on-load.test.ts`, and in
`packages/server/src/server/plugins/plugin-acp-system-prompt.e2e.test.ts` on a daemon, with a
stand-in `agy` that keeps its prompts as the real one was seen to.

## plugins.rpc: a plugin calls another plugin's handlers

Every `PaseoApi` carries `plugins.invoke` and `plugins.observe`, which call the RPC and subscription
handlers of a plugin on the host the API is bound to. On `hosts.client(serverId)` that is a linked
host, so a plugin reaches its own kind on another daemon. The contract: `PaseoPluginActions` in
`packages/client/src/plugins/index.ts`; for a plugin's author, `public-docs/reference/sdk.md`,
"client.plugins".

- **Authority.** The call is the ordinary plugin RPC of the API's own account: a handler's declared
  permission is checked by the daemon that runs it, and a host link's grants and its one hop hold.
  The handler sees the account of the link, not which plugin called: what a caller says of itself in
  its input is a claim.
- **Waiting.** A timeout, an abort or a lost connection ends the caller's wait alone. A timeout that
  would leave the wait without a timer is refused.
- **Bytes.** As upstream's byte rule has it: an `invoke` input, an output and an event may be a whole
  `Uint8Array`. The request that opens a subscription has no binary form, so `observe` refuses bytes
  as its input, which would arrive as an object of numbers, unnoticed.
- **Ending.** `closed` comes at most once, for an end this side did not ask for: the far side ended or
  refused it, or an opening, the first or a later one, failed because the host is too old or left it
  unanswered until the request deadline. At that deadline upstream's client also drops the connection, and the API's other
  subscriptions open again. What the caller ends is silent, and a lost connection is no end: the
  handler is opened anew and events in between are missed.
- **A refused subscription is logged** by the client that asked, with its stack, as every refused
  observation upstream: a plugin that tries again spaces its tries.
- **Disposing a linked host's API closes its route at once.** Upstream waited for the host to answer
  each release, and for an acceptance still on its way, up to the request deadline. On a link that
  stalls without closing, that held the route and a stopping plugin past the time its process is
  given. Closing the route ends the routed session on the far daemon with all it observes, so the
  releases are not waited for. An observation on the plugin's own daemon still waits for its
  acceptance; a stop it holds up is ended by the runtime's kill (`SOFT_SHUTDOWN_TIMEOUT_MS`).

**Why upstream does not give it.** The daemon routes these calls and the app makes them, but the only
client that could is internal (`@getpaseo/client/internal/daemon-client`): the API a server plugin is
handed has no way to call a plugin.

**Upstream files:** under `packages/client/src`: `index.ts` (the member and its types),
`daemon-client-core.ts` (`invokePluginRpc` takes a timeout and a signal), `hosts/index.ts` (the
disposal), `index.test.ts` (the API's members); `public-docs/reference/sdk.md`,
`public-docs/reference/plugins.md` and their `zh-CN` pages. New:
`packages/client/src/plugins/index.ts`, `packages/client/src/plugins/index.test.ts`,
`packages/server/src/server/plugins/plugin-rpc-sdk.e2e.test.ts`.

## Carried fixes

Not seams: no id in `server.seams`, and a plugin checks nothing for them.

**A push that could not connect is sent again.** Upstream posts a batch of pushes once and logs a
failure, so a push lost to a connection that timed out never reaches the person. The fork retries
on the schedule in `RETRY_DELAYS_MS` (`push/connect-retry.ts`), only when `fetch` threw because its connection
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

**A turn `agy` was refused ends failed.** When Google's backend refuses a turn, `agy acp` prints a
warning line as assistant text and still answers `end_turn`. Upstream fails such a turn when the line
is an executor error or opens with a status code (`CODE (code NNN): …`), but for a spent quota, spent
credits or an overloaded model `agy` prints a sentence of its own with no code in front, so the turn
counts as completed and `agent.turn.after` tells a plugin it worked. The fork adds those sentences
to upstream's match, a closed list (`refusalSentences`) under upstream's own framing, so that a
reply that quotes one inside its text stays a reply. What it does not catch: a sentence `agy` words
anew, and a notice whose backend message holds a line break, which the one-line frame leaves out for
status codes too. Upstream files: `plugins/antigravity-provider/server/turn-error.ts`,
`plugins/antigravity-provider/server/provider.test.ts`, where it is tested on what `agy` was
recorded to print.

## Tests

Every seam's tests prove an outcome at the boundary that owns it, as a plugin sees it, and are
verified red before the seam or with its guard broken: no production API, option or state exists
only for tests; no test locks private call order, labels or diagnostic prose, or tests a removed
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
