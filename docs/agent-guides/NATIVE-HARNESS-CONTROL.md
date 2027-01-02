# Native Harness Control

**Native** is an explicit per-agent transport selection in the agent configuration (`harnessControlMode`), offered to the providers that `supportsNativeControl()` in `src/shared/maestro-lib/providers/native-control.ts` accepts. Every one of them defaults to the current CLI/PTY transport. Native is local-only: selecting it for an SSH session is rejected before spawn, so SSH sessions must use the current transport. The ACP Agent (`acp`) is the exception to both rules: it has no other transport, so it is always native and has no Drive with choice, and it runs [on an SSH remote](#an-acp-agent-on-an-ssh-remote) too.

Two providers have a protocol transport with its own switch, and Native does not apply to them:

- **Codex** runs interactive turns on `codex app-server` by default. `codexTransport` (`app-server` or `exec`) selects it per agent, and it also works over SSH.
- **OpenCode** uses `opencode serve` only while the `opencodeServer` Encore Feature is on (off by default), for local turns with a prompt and no images.

Kilo has no native transport.

## Control plane

`ProcessManager` owns turn lifecycle. A `HarnessControlHandle` exposes only negotiated capabilities and control operations. `InteractionBroker` owns permission, question, and elicitation requests and settles each request once, including cancellation, withdrawal, timeout, and competing responses.

- Desktop requests go to the window that owns the session.
- Web-desktop requests go only to authorized clients subscribed to the owning session; bridge list/respond calls verify the same client/session ownership.
- CLI native turns accept an `onHarnessInteraction` callback with a stable `nativeSessionId`.
- CLI `standard` mode without an owner denies immediately. It never waits for a prompt that nobody owns.
- CLI non-readonly native turns preserve the existing full-access default. `standard` and `readonly` must be selected explicitly per turn.
- Group-chat and background turns use the same session ownership; requests are not broadcast to unrelated sessions.

`delivered` means the native transport accepted a steering request, not that the model consumed it. `queued` means a later user turn was accepted. `absorbed` requires provider-specific evidence.

## When native setup fails

A native turn that fails before its prompt is sent runs on the current transport instead, with a warning in the log. In Standard permission the turn ends with the error instead, because the CLI could not ask for approval. Claude Code is the exception there: its CLI has a permission relay, so it still falls back. After the prompt is sent there is no fallback, so no prompt runs twice. The rules are `spawnWithStandardFallback()` and `handleRunError()` in `src/main/process-manager/spawners/NativeTurnBase.ts`.

The `acp` provider never falls back: it has no other transport (`isNativeOnlyProvider()`). Every failure ends the turn, stops the agent's process, and shows one message from `describeAcpFailure()` in `src/shared/maestro-lib/harness/acp/failure.ts`. The CLI uses the same function.

- It names these causes: no command set, executable not found, ordinary text instead of protocol messages, an unsupported protocol version, no answer in time, sign-in required, and an agent that stopped early.
- `initialize` may take 60 seconds and `session/new`, `session/load` or `session/resume` 120 seconds of awake time. Only `acp` has these limits.
- Text from the agent is cleaned, redacted, shortened and quoted. Maestro never runs a command the agent sent. Install and login hints come from the preset.
- A sign-in failure is an `auth_expired` error, so it opens the usual login dialog. The dialog runs a login only when the preset names a provider Maestro can sign in to (`agentLoginProvider()`). One signed-out `acp` agent does not mark other `acp` agents, unless they share its launch settings.

## Provider support

| Provider      | Native transport                                                                                                                                 | Approval and interaction path                                                                                                                         | Steering                                                                                                | Lifecycle and qualification                                                                                                                                                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code   | Claude Agent SDK streaming input                                                                                                                 | `canUseTool`, including `AskUserQuestion`                                                                                                             | Follow-up user messages only; `maestro-p` remains the observed in-turn TUI path                         | Resume, images, system prompts, additional directories, model and permission modes are mapped. Local live startup reached the SDK but the installed account returned `auth_expired`; full live tool approval remains unverified.                                             |
| Codex         | `codex app-server` (`codexTransport`, the default; not the Native switch)                                                                        | Server approval, user-input, and MCP elicitation requests                                                                                             | Native `turn/steer`; later `userMessage` confirms absorption                                            | Existing per-turn app-server lifecycle and focused/live approval tests.                                                                                                                                                                                                      |
| OpenCode      | `opencode serve` HTTP/SSE (`opencodeServer` Encore Feature; not the Native switch)                                                               | Permission reply endpoint                                                                                                                             | No in-turn steering claim from asynchronous prompt submission                                           | Shared server lifecycle; the live probe verifies the provider permission protocol rather than the production spawner end to end.                                                                                                                                             |
| Copilot CLI   | Official Copilot SDK JSON-RPC                                                                                                                    | `onPermissionRequest`, `onUserInputRequest`, `onElicitationRequest`                                                                                   | `send({ mode: 'immediate' })`, accepted as delivered; `abort()` is separate                             | Two live turns reused one retained provider session. The keyed lease pool also passed a mocked 100-turn sequential lifecycle smoke run.                                                                                                                                      |
| Grok CLI      | ACP over `grok agent stdio`. Standard permission turns always use Grok's own ACP client (`GrokAcpSpawner.ts`), in either mode                    | ACP permission requests                                                                                                                               | None in ACP v1                                                                                          | Stable ACP client and provider launch descriptor.                                                                                                                                                                                                                            |
| Qwen3 Coder   | ACP over `qwen --acp`                                                                                                                            | ACP permission requests                                                                                                                               | None in ACP v1                                                                                          | Required ACP session fields are covered. Live now reaches the provider but stops at `Authentication required`; approval is not live-qualified.                                                                                                                               |
| Factory Droid | ACP over `droid exec --output-format acp`                                                                                                        | ACP permission requests                                                                                                                               | None in ACP v1                                                                                          | Configurations requiring JSON-RPC-only restrictions must not use this ACP path.                                                                                                                                                                                              |
| Hermes        | `python -m tui_gateway.entry`                                                                                                                    | `approval.request`/`approval.respond`, `clarify.request`/`clarify.respond`, matching secret/sudo events, expiry withdrawal, and pending resume replay | `session.steer`; `queued` remains queued across the first completion and runs as Hermes' follow-up turn | Live clarification and queued follow-up verified. The local Hermes terminal environment stalled before tool execution, so shell approval was not live-qualified. Read-only falls back to the current transport because the gateway has no enforceable read-only restriction. |
| Pi            | `pi --mode rpc`                                                                                                                                  | Native extension UI requests                                                                                                                          | Native `steer`; `follow_up` remains distinct                                                            | Native RPC conformance tests.                                                                                                                                                                                                                                                |
| OMP           | `omp --mode rpc-ui`                                                                                                                              | Native extension/tool dialogs                                                                                                                         | Native `steer`, abort, and queue controls                                                               | Live steering and file effects verified. Approval mapping is covered by protocol tests; this environment auto-approves tested commands, so live approval is not claimed.                                                                                                     |
| ACP Agent     | ACP over the command the user supplies (`acpAgents` Encore Feature). Always native: no Drive with choice, no CLI fallback. Also on an SSH remote | ACP permission requests, answered by the rules in [Permissions](#permissions-of-an-acp-agent)                                                         | None in ACP v1                                                                                          | One process per chat tab, a process per background turn. Handshakes checked live against OpenCode 2.5.1 (session opened) and Copilot-CLI 1.0.95 (session refused with a 403). No live prompt was sent: prompts, approvals and resume are checked against a fake agent only.  |
| Antigravity   | ACP over `agy acp --stdio`. Read-Only always uses the CLI                                                                                        | ACP permission requests                                                                                                                               |
| OpenCode      | ACP over `opencode acp`. Read-Only always uses the CLI                                                                                           | ACP permission requests, when OpenCode asks                                                                                                           | None; no SDK resume claim                                                                               | Fake-SDK protocol test verifies approval request/response. Requires a Python environment with `google-antigravity` and provider credentials. This machine has neither, so live SDK behavior is unverified. Current CLI transport remains available.                          |

ACP v1 does not define portable mid-turn steering. No provider gains that capability merely by appearing in the ACP catalog.

ACP turns share one client: `src/shared/maestro-lib/harness/acp/client.ts` holds the protocol steps (connect, `initialize`, version check, new or load, prompt, cancel, stop reason). `AcpServerSpawner.ts`, `WarmAcpSessionManager.ts` and `src/cli/services/native-sdk-agent.ts` call it, and each keeps its own process ownership. Grok's own client (`src/shared/maestro-lib/grok/acp-*.ts`) stays separate. The shared client advertises no client file system and no client terminal, needs `loadSession` to resume (`acp` also accepts `session/resume`), and sends images only when the agent advertises them. Only `acp` passes MCP servers and additional directories. With the OMP Workbench on, a warm process per tab (`WarmAcpSessionManager.ts`) replaces the process per turn. An `acp` chat tab always has one: see [Persistent `acp` processes](#persistent-acp-processes).

The `acp` provider runs any ACP agent from a command or a preset. For when an agent should get its own provider instead, see [Protocol Providers](../../PROVIDER-SUPPORT.md#protocol-providers). The user page is [acp-agents.md](../acp-agents.md).

Antigravity is the one exception, through `agy acp` (used when the turn is native, local, and not read-only: `antigravityRunsOnAcp()`). A second `session/prompt` steers its running turn. Checked live on agy 1.6.7: the first prompt closes with `end_turn` at once, a running command finishes, a background wait is cancelled, and the second prompt carries the answer. `AcpServerSpawner` reports that early close as `absorbed` and ends the turn on the newest prompt. Add a provider to `steersByAcpPrompt()` only after the same live check. Print mode takes no steer, and OpenCode refuses a second prompt (checked on 2.5.1).

The reply of an `agy acp` turn is its last message. agy writes a status note as its own message each time it waits for background work, and names each message (`messageId: "step-9"`, checked live on agy 1.6.7), so `AntigravityAcpEventTranslator` starts the reply at the newest id. Every other provider keeps all the text of the turn.

Hermes, Copilot, and Antigravity native transports currently accept text-only prompts; image-bearing turns fail explicitly or use the current transport before submission. No attachment is silently dropped.

## What an `acp` agent sends

The `acp` provider handles every ACP v1 session update (`AcpAgentEventTranslator` in `src/shared/maestro-lib/harness/acp/events.ts`). The other ACP providers keep the older `AcpEventTranslator`.

| The agent sends                              | Maestro shows                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------------- |
| Answer and thought text                      | The answer and the thinking text. A new `messageId` starts a new paragraph    |
| Image, audio, resource, resource link        | Its name, type and size, as a link when it has an address. Never its raw data |
| Tool call and its updates                    | One tool card with the whole call: status, input, locations, diff and output  |
| Plan                                         | The agent task list                                                           |
| Commands                                     | The slash commands of the agent                                               |
| Usage and cost                               | The context gauge, tokens and cost. Only new cost counts                      |
| Mode, config options, session title          | Nothing in the transcript. The live state of the tab keeps them               |
| Notice, finished or failed compaction        | A notice in the transcript. Maestro does not ask agents for these             |
| The user's own message, a compaction summary | Nothing                                                                       |
| Old messages, sent again by `session/load`   | Nothing. State that arrives with them counts                                  |

A turn that ends with `max_tokens`, `max_turn_requests`, `refusal`, an unknown reason, or a cancel that nobody asked for keeps its answer. The desktop adds a notice that says why it stopped. `maestro-cli` returns a failed turn with the same text.

## What an `acp` agent receives

A prompt is one text block, then one image block for each image. New and resumed turns, one-shot and persistent processes, and `maestro-cli` build it the same way (`acpImageBlocks()` in `src/shared/maestro-lib/harness/acp/prompt.ts`).

- **System prompt:** on the first turn of a session, at the top of the text (`embedSystemPromptInPrompt()`). A resumed turn does not send it again. `transcriptMessagesToLogEntries()` strips it from a conversation that is read back.
- **Images:** only when the live agent advertises `promptCapabilities.image`. Otherwise, or when an image cannot be read, the turn ends with the reason before a session opens. Nothing is sent, so the next message is still a first turn and gets the system prompt.
- **Files the user mentions with `@`:** the path stays in the text as the user typed it, as for every provider. The agent reads the file with its own tools.

A session is opened with its directories and MCP servers, on `session/new`, `session/load` and `session/resume` (`workspace.ts` in the same folder):

- **Additional directories:** in `additionalDirectories`, only when the live agent advertises that capability. ACP cannot hold an agent to read-only access, so a read-only grant stops the turn and names the directory. Without the capability, any grant stops the turn and names the setting. Both stop it before a session opens. When the grants change while a persistent process runs, Maestro reopens the conversation in a new process. An agent that cannot reopen one gets no prompt, and the user is told to open a new tab.
- **MCP servers:** the plugin tool bridge, and Coworking when the user installed it for ACP agents (`openAcpMcpServers()` in `src/main/agents/acp-mcp-servers.ts`; `maestro-cli` passes the bridge only). Nothing is written to the agent's own configuration. An HTTP or SSE server goes only to an agent that advertises that transport. When the agent refuses the list, Maestro asks once more with an empty list and shows a notice with the names of the servers. The notice never repeats the agent's error, which can contain what Maestro sent. Access to plugin tools ends with the process.
- **A run that requires plugin tools** is refused for `acp`, because an agent may refuse the servers.

## Permissions of an `acp` agent

An `acp` agent is started without knowing the permission mode, so Maestro applies the mode of each turn over the protocol. `decideAcpPermission()` in `src/shared/maestro-lib/harness/acp/interactions.ts` answers a request, and `applyAcpTurnMode()` in `session-mode.ts` beside it sets the session mode. The other ACP providers are started in their mode and do not use these rules.

| Turn                       | A permission request gets                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| Standard, a person watches | The exact option the user picks                                                             |
| Standard, nobody watches   | The one `reject_once` option at once, or a cancel when there is not exactly one             |
| Full Access                | The one `allow_once` option, or the one `allow_always` option when there is no `allow_once` |
| Full Access, no single way | The user's choice. A cancel when nobody watches                                             |
| Read-Only                  | A denial, the same as an unwatched Standard turn                                            |
| Stopped, closed or ended   | A cancel, at once, also for a request that the user already sees                            |
| Taken back by the agent    | Nothing. The prompt disappears                                                              |

On the desktop a turn is watched unless its `querySource` is `auto` or it runs outside a chat (see below). In `maestro-cli` it is watched when the caller passed `onHarnessInteraction`.

**Read-Only** needs a mode that the preset names (`readOnlyModeId`) and the session offers. Maestro sets it before every Read-Only prompt with `session/set_mode`. An agent can offer its modes only as a config option of category `mode`, as OpenCode does, and then Maestro sets that option (`requestAcpMode()`). The answer confirms it, unless the agent reports another mode with it. When the mode cannot be set, the turn ends with the reason and the prompt is not sent. When the agent leaves the mode during the turn, Maestro stops the process. ACP has no stronger fence: the mode is the agent's own promise.

The next turn of the same process that is not Read-Only goes back to the earlier mode first, and does not run when the agent refuses. Maestro never changes a mode that it did not set. A conversation that is reopened in a new process keeps the mode that the agent reports.

## Background turns of an `acp` agent

`planAcpBackgroundTurn()` in `src/main/agents/acp-background-turn.ts` plans every `acp` turn outside a chat: context grooming, tab names, AI commands, Director's Notes, group chat and consults. `process:spawn` uses `acpTurnFields()` from the same file for its own turns (chat, Auto Run, synopsis, wizards). Each background turn starts a new process and a new ACP session, and the process stops when the turn ends, times out or is cancelled. It never opens the session of a chat, and it gets no MCP servers.

A turn whose audience is not `user` fails (exit code 1 and an `agent-error`) when the agent ends it early: a token or request limit, a refusal, or a stop reason that Maestro does not know. In a chat the same end is a notice. A Cue run uses `runAcpBackgroundTurn()` in `src/main/agents/acp-background-run.ts`, which starts the process through the `ProcessManager` and waits for its end. The Cue engine of `maestro-cli` has no `ProcessManager`, so it uses `runCueAcpTurn()` in `src/cli/services/cue-acp-run.ts`.

`ProcessConfig.acpTurnAudience` says who the turn runs for:

| Audience     | Turns                                                                             | Permission requests  | Read-Only with no known mode                    |
| ------------ | --------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------- |
| `user`       | A chat turn                                                                       | See the table above  | The turn ends, and the prompt is not sent       |
| `background` | Auto Run, Cue, synopsis, group chat participants, consults                        | As if nobody watches | The turn ends, and the prompt is not sent       |
| `maestro`    | Grooming, tab names, AI commands, Director's Notes, group chat moderator, wizards | As if nobody watches | The turn goes on. Every request is still denied |

- **The exception for `maestro` is narrow.** It holds only when no read-only mode is known (`read-only-unknown`). An agent that offers the mode and does not enter it ends the turn (`read-only-unavailable`). An agent that acts without asking is not stopped, so read the exception as best effort.
- **A synopsis** does not resume the session of a tab, because a prompt would then land in the user's conversation. It reads the transcript of the tab in its prompt (`synopsisConversation()`).
- **Grooming** refuses an `agentSessionId`. A group chat participant and a consult start a new session for each turn, so they get what they must know in the prompt.
- **On an SSH remote** a background turn runs there, by the rules of [An `acp` agent on an SSH remote](#an-acp-agent-on-an-ssh-remote).

## Persistent `acp` processes

Some ACP agents can reach a conversation only while the process that holds it runs. So each `acp` chat tab keeps its process, here or on an SSH remote, between turns, whether the OMP Workbench is on or off (`persistentNativeProcess` in `handle-spawn.ts`, `WarmAcpSessionManager.ts`). Auto Run, synopsis and forced-parallel turns get a process of their own. An `acp` process never feeds the Workbench, and switching the Workbench off does not close it.

- **Reuse:** the next turn uses the process while its command, arguments, folder and environment are the same. The permission mode does not count. It is not a launch setting: the client answers permission requests.
- **Idle limit:** 30 minutes, or 24 hours when the agent cannot reopen the conversation, because closing that process ends it.
- **Maximum:** 10 processes. The idle ones that can be reopened close first, then the longest idle. A running turn is never closed to make room, so more can run while that many turns run.
- **Closed on:** tab close, agent deletion, a change of launch settings (`acpLaunchChanged()`; a running turn finishes first), a sign-in failure, switching off ACP Agents, and app quit.
- **After the process is gone:** the next turn reopens the conversation with `session/resume`, or with `session/load` when the agent does not advertise a resume. A load sends the whole conversation again. When the agent has neither, the turn starts a new session, sends the system prompt again, and the transcript says that the earlier context is gone. The renderer says so when the session id changes, and an `acp.notice` event says so when the agent gave the new session the old id.
- **Caller run proof:** issued as the process starts and revoked when it ends, not per turn (`issueProcessCallerProof`). With it the host knows that a `maestro-cli` call from the agent's shell comes from an agent. When no proof can be issued, the caller is unverified, as for every provider. The next turn asks again and replaces the process, unless the agent cannot reopen the conversation.

## Earlier sessions of an `acp` agent

Only the agent knows its earlier conversations. The Agent Sessions browser asks a short-lived process of it (`AcpSessionStorage` in `src/main/storage/acp-session-storage.ts`): `session/list` for the list, `session/load` for one conversation.

- **Needs both methods.** Without them, before the first turn, and for an agent that runs on another machine, the browser says why the list is empty (`acpHistoryGap()`). A running tab does not need either method.
- **On an SSH remote** the short-lived process runs there, and the remote names its own real directory.
- **Scope:** the agent's own command, arguments, variables and directory. A session of another directory is dropped, also when the agent sends it. At most 1,000 sessions are listed.
- **Cache:** in memory, for five minutes. The end of a turn in the directory drops it.
- **Search:** titles in the whole list, message text in the newest 30 sessions, all read by one process.
- **Not told by ACP:** the time of a message, the message count and the size. Messages get the time of the last change of the session. The browser hides the rest.
- **The process** gets no MCP servers and no caller proof, its permission requests are cancelled, and it is stopped after the answer.

## Testing the connection of an `acp` agent

"Test Connection" in the agent's settings starts the agent once with the settings on screen (`checkAcpConnection()` in `src/main/agents/acp-connection-check.ts`). `maestro-cli acp check` runs the same service, and `show agent <id> --json` shows what was saved, under `acp`.

- **Sends** `initialize` and `session/new`, never a prompt. The session opens in an empty temporary directory, which is removed afterwards. On an SSH remote, the remote makes the directory and removes it.
- **Limits:** the same as for a turn, 60 seconds for `initialize` and 120 seconds for `session/new`. Then it listens for 4 seconds, because agents send their commands and some of their models late.
- **Shows** the agent's name and version, the protocol version, what Maestro can and cannot do with it, how many models and modes it offers, and its sign-in methods. Token usage and cost show only in a conversation, so they are "not known" and not "no".
- **Saves** the capabilities when it succeeds, as a turn does. A failure saves nothing, and keeps the name of the agent when `initialize` was answered.
- **The process** gets no MCP servers and no caller proof, its permission requests are cancelled, and it is stopped after the answer.

## An `acp` agent on an SSH remote

`acp` is the only native provider that runs over SSH. The others are refused before anything starts. Every start goes through `planAcpSshLaunch()` in `src/shared/maestro-lib/harness/acp/ssh-launch.ts`, on the desktop and in `maestro-cli`.

`buildSshProtocolCommand()` keeps stdin and stdout for the protocol:

1. The remote command is an argument of ssh. There is no TTY and no script on stdin.
2. The remote shell records its process id, enters the working directory, then reads one line from stdin. That line holds the environment, so no value is in a process argument on either machine.
3. It prints a marker, its home and its real directory, then becomes the agent (`exec`). `createRemoteStartFilter()` drops what a login shell printed before the marker.

- **Command and directory** are the remote's, as the user typed them. Maestro does not look for the command on this computer. The session gets the real directory that the remote reported, and `~` in an additional directory means the remote's home.
- **An unknown remote** ends the turn with `sshUnresolvedRemoteMessage()`. Nothing runs here.
- **A host that cannot be reached, or a lost connection,** is a `network_error`. The desktop reports it with `noteSshExit()`. Other causes have their own text: no such directory, command not found on the remote, sign-in needed on the remote.
- **Capabilities** are recorded for each remote. What the agent can do here says nothing about the agent there.
- **Left out, by name:** the plugin tool bridge and Coworking, because both are commands of this computer. A notice names them. A Cue secret of this computer is not sent, and the run names it. An image that is only a path here, and cannot be read, ends the turn before the prompt.
- **Stop:** the end of ssh does not end the agent. `stopAcpRemote()` ends it on the remote by the recorded process id.

## Persistent Copilot connections

`CopilotConnectionManager` keys retained sessions by tab, provider session, cwd, executable, model, effort, system prompt, and environment identity.

- A lease is rejected if the previous turn is still active.
- Every lease replaces interaction handlers and every turn unsubscribes its event listener.
- Natural completion releases the lease without disconnecting the session.
- Natural process exit, identity change, agent deletion, and app shutdown close the owned SDK runtime; closing a busy tab leaves its orphaned turn alive.
- A retained session is never shared across tabs, workspaces, accounts, or remote hosts.

The 100-turn smoke test covers repeated lease/release and shutdown with a fake SDK. It is not a claim that 100 live provider turns were run.

## CLI-native scope

An agent's mode is set with `maestro-cli create-agent` / `update-agent --control-mode cli|acp|rpc|sdk` (Drive with in New Agent and Edit Agent; `current` and `native` also work) and read back by `show agent <id> --json` as `harnessControlMode`. `spawnAgent` resolves `harnessControlMode` against provider support before routing. Stale or imported native values on unsupported providers use the current transport, matching desktop behavior. Native SSH fails explicitly before spawn, and so does a native turn with images: the CLI native path takes text only. An `acp` agent has neither limit. One supervisor applies `timeoutMs` and external cancellation through startup, provider settlement, and teardown.

Useful API fields on `SpawnAgentOptions`:

- `harnessControlMode: 'native'`
- `permissionMode: 'full' | 'standard' | 'readonly'`
- `onHarnessInteraction(request)`
- `nativeSessionId` and optional `nativeTabId`

## Runtime requirements

- Copilot's optional platform runtime package is used when no executable override exists. Packaged builds unpack that package and resolve it explicitly under `app.asar.unpacked` or `app.asar`; `MAESTRO_COPILOT_RUNTIME` is an optional direct override.
- Claude SDK launches the configured Claude executable and must use a compatible authenticated installation.
- Hermes native mode derives `venv/.../python` from the resolved Hermes installation/profile and sets `HERMES_HOME` and `PYTHONPATH` for `tui_gateway.entry`.
- Antigravity and OpenCode take no model, effort or custom argument on their `acp` command. `applyAcpTurnSelection()` sets the model and effort over the protocol, and an OpenCode `--agent <name>` becomes the session mode. What the agent does not offer is told in the transcript. Other custom arguments apply only on the CLI.
- Their Read-Only turns always run on the CLI, because the write fence is in that launch (`controlModeForTurn()`).
- One conversation moves between the CLI and ACP in both directions, with the same session id (checked on agy 1.6.7 and OpenCode 2.5.1).

## Verification entry points

Live tests are opt-in and do not run as ordinary CI tests:

```bash
COPILOT_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/copilot-native-live.integration.test.ts
COPILOT_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/cli-copilot-native-live.integration.test.ts
HERMES_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/hermes-native-live.integration.test.ts
HERMES_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/cli-hermes-native-live.integration.test.ts
QWEN_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/acp-qwen-live.integration.test.ts
QWEN_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/cli-acp-native-live.integration.test.ts
CODEX_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/codex-app-server-live.integration.test.ts
OPENCODE_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/opencode-permission-live.integration.test.ts
OMP_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/omp-native-rpc-live.integration.test.ts
CLAUDE_LIVE=1 bunx vitest run --config vitest.integration.config.ts src/__tests__/integration/claude-native-live.integration.test.ts
```

Focused lifecycle tests:

```bash
bunx vitest run src/__tests__/main/process-manager/CopilotConnectionManager.test.ts src/__tests__/cli/services/native-sdk-agent.test.ts
```
