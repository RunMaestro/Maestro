<!-- Verified 2026-04-10 against origin/rc (06e5a2eb3) -->

# CLI & Playbooks

Command-line interface, playbook system, batch processing, and agent spawning for headless Maestro automation.

Before adding a command that mirrors something a user does by clicking, read
[CLI-UI-PARITY.md](CLI-UI-PARITY.md): it records which UI actions are already
scriptable, which are not, and the one write path (`update_session_config`) that
new per-agent and per-tab state should go through.

---

## Overview

The Maestro CLI (`maestro-cli`) provides command-line access to agents, playbooks, and session data without requiring the desktop Electron app to be running. It reads Electron Store JSON files directly from disk and spawns agent CLIs (Claude Code, Codex, OpenCode, Factory Droid) as child processes.

### Architecture

```text
src/cli/
├── index.ts                # Entry point (Commander.js program)
├── commands/               # Command implementations
│   ├── auto-run.ts
│   ├── clean-playbooks.ts
│   ├── create-agent.ts       # Create agent via WebSocket (requires running app)
│   ├── create-worktree.ts    # Create worktree agent off a parent via WebSocket (requires running app)
│   ├── create-ssh-remote.ts  # Create SSH remote via disk I/O
│   ├── goal-run.ts            # Goal-Driven Auto Run (free-text objective)
│   ├── goal-verify.ts         # Try a goal run's verify command (the dialog's Test button)
│   ├── list-agents.ts
│   ├── list-groups.ts
│   ├── list-playbooks.ts
│   ├── list-sessions.ts
│   ├── list-ssh-remotes.ts   # List SSH remotes via disk I/O
│   ├── open-file.ts
│   ├── refresh-auto-run.ts
│   ├── refresh-files.ts
│   ├── remove-agent.ts       # Remove agent via WebSocket (requires running app)
│   ├── update-agent.ts       # Move agent to group / change cwd via WebSocket (requires running app)
│   ├── update-ssh-remote.ts  # Edit an SSH remote via disk I/O
│   ├── remove-ssh-remote.ts  # Remove SSH remote via disk I/O
│   ├── run-playbook.ts
│   ├── run-doc.ts            # Run raw Auto Run docs headlessly (no saved playbook)
│   ├── send.ts
│   ├── settings-agent.ts
│   ├── settings-get.ts
│   ├── settings-list.ts
│   ├── settings-reset.ts
│   ├── settings-set.ts
│   ├── show-agent.ts
│   ├── show-playbook.ts
│   └── status.ts
├── services/               # Business logic
│   ├── agent-busy.ts        # Shared busy-state check (desktop + CLI activity)
│   ├── agent-sessions.ts    # Read Claude Code session files
│   ├── agent-busy.ts        # Busy-state checks + --wait loop (shared by playbook/run-doc)
│   ├── agent-spawner.ts     # Spawn agent CLIs
│   ├── batch-processor.ts   # Playbook (Spec-Driven) execution engine
│   ├── goal-runner.ts       # Goal-Driven Auto Run engine (shared goalDriven core)
│   ├── goal-verify.ts       # Runs a verify command for an agent; Ctrl+C cancels it
│   ├── maestro-client.ts    # IPC client to running Maestro desktop app
│   ├── session-command.ts   # Shared helpers for desktop-driving commands (see below)
│   ├── playbooks.ts         # Playbook file management
│   └── storage.ts           # Electron Store file reader + SSH remote helpers
├── utils/                  # Argument parsing shared by commands
│   └── parse.ts             # parseCliBool / isInheritValue (one vocabulary for every verb)
└── output/                 # Output formatting
    ├── formatter.ts         # Human-readable terminal output (incl. SSH remote tables)
    └── jsonl.ts             # Machine-parseable JSON Lines
```

Note: `run-playbook.ts` is the file name, but the command is registered under the `playbook` verb (see entry point). Additional commands (`auto-run`, `open-file`, `refresh-*`, `settings-*`, `status`) are lightweight wrappers over `maestro-client.ts` for talking to a running desktop app.

**Adding a desktop-driving command? Reuse `services/session-command.ts` first.** Most commands that mutate a running app follow one shape: resolve an agent, send a single `{ type, sessionId, ... }` WS message, expect a `{ success, error? }` reply, then report it (JSON or human-readable) and exit non-zero on failure. `session-command.ts` centralizes that:

- `runAgentCommand(agentId, options, build)` - the one-liner path: resolves the agent (partial IDs), sends the message `build()` describes, reports the result. Used by `rename-agent`, `auto-run-control` (stop/resume/skip/abort/reset), `remove-playbook`, `agent-control` (focus/switch-mode).
- `sendSimpleCommand(payload, responseType)` + `reportResult(result, opts)` + `failCommand(msg, json)` - the building blocks, for commands that don't key off an agent ID (e.g. `rename-group` uses `resolveGroupId`; `set-theme`/`encore` send `set_setting`).
- `resolveAgentOrFail(agentId, json)` - resolve-or-exit helper.
- `resolveAgentOrActive(agentHint, whose)` - `--agent` when given, else the agent the desktop has selected (`readActiveAgentId()`), never the first stored agent; throws `No active agent recorded. Pass --agent <id> to say <whose>.` when neither names one. Use it for a verb that acts on what the user is looking at (a composer, the tab on screen): `browser-pick`, `browser-picks`, `browser-viewport`, and the `active` keyword of `resolveTabEntry`.
- `resolveTabEntry(tabId, agentHint?)` - resolve one desktop tab via `list_desktop_sessions` and return its whole `DesktopTabEntry` (`src/shared/desktopTabs.ts`). Accepts an exact ID, a unique prefix, or the literal `active` - the tab that `agentHint`'s agent has selected, or the desktop's focused agent (`readActiveAgentId()`) when no hint is given. Use it rather than matching IDs yourself: a verb that has to read before it writes (`tab show`, `tab thinking cycle`) gets the current settings from the same call that resolved the tab, instead of a second round trip or a value the caller guessed.
- `resolveTabOwner(tabId, agentHint?)` - thin wrapper over `resolveTabEntry` for the verbs that only need `{ agentId, tabId }`.

Do NOT re-implement the withMaestroClient + sendCommand + JSON/text + `process.exit(1)` boilerplate in a new command file; extend `session-command.ts` if your case needs a new shape.

**Parsing an argument? Use `utils/parse.ts`.** `parseCliBool(value, flag)` is the one boolean vocabulary (`true/false`, `1/0`, `yes/no`, `on/off`, case-insensitive) - three near-identical copies had already drifted on whether they accepted `on`/`off`. `isInheritValue(value)` recognizes the words that clear an override (`inherit`, `default`, `none`, `clear`, `unset`, empty) so a per-tab or per-agent value falls back to what it inherits. Clearing is not the same as `false`: `tab enter-to-send <id> false` pins the tab to Cmd+Enter, while `inherit` returns it to the global `enterToSendAI` setting.

### Shared Code with Desktop

The CLI imports directly from `src/shared/` and some `src/main/` modules:

- **Shared types**: `src/shared/types.ts` (SessionInfo, Group, Playbook, UsageStats)
- **Agent definitions**: `src/main/agents/definitions.ts` (binary names, capabilities)
- **Output parsers**: `src/main/parsers/` (Claude, Codex, OpenCode, Factory Droid)
- **Template variables**: `src/shared/templateVariables.ts`
- **Prompt templates**: `src/prompts/` (auto-run prompts)
- **Goal-Driven core**: `src/shared/goalDriven/` (marker parsing + exit evaluation shared by the CLI `goal-runner` and the desktop `useGoalRunner` hook)

The CLI avoids Electron-specific imports (no `electron`, no `electron-store`, no IPC).

---

## Entry Point

File: `src/cli/index.ts`

Built with [Commander.js](https://github.com/tj/commander.js). The CLI reads its version from `package.json` at runtime.

```bash
maestro-cli [command] [options]
```

---

## Commands

### `list groups`

List all session groups.

```bash
maestro-cli list groups [--json]
```

### `list agents`

List all agents (sessions in Maestro terminology).

```bash
maestro-cli list agents [-g, --group <id>] [--json]
```

Options:

- `--group <id>` - Filter by group ID (supports partial IDs)
- `--json` - Output as JSON Lines

### `list playbooks`

List playbooks, optionally filtered by agent.

```bash
maestro-cli list playbooks [-a, --agent <id>] [--json]
```

### `list sessions <agent-id>`

List agent provider sessions (Claude Code sessions, etc.) with pagination and search.

```bash
maestro-cli list sessions <agent-id> [-l, --limit <count>] [-k, --skip <count>] [-s, --search <keyword>] [--json]
```

Options:

- `--limit <count>` - Max sessions to show (default: 25)
- `--skip <count>` - Pagination offset (default: 0)
- `--search <keyword>` - Filter by name or first message content

For a hosted agent the rows are its host's open tabs (`readFromHost()`), with `hostedOn`, `source`, and `hostError` in the JSON. A conversation closed on the host is not listed.

### `image list` / `image save`

Reach the images a user pasted into a chat. An agent sees a pasted screenshot as pixels in its context and has no path to it, so writing one into the repo used to be a right-click only the human could perform (`ImageContextMenu` -> Save to Project).

```bash
maestro-cli image list [-a, --agent <id>] [-t, --tab <tab-id>] [--limit <n>] [--json]
maestro-cli image save [target] [-a <id>] [-t <tab-id>] [-o, --output <path>] [--all] [--force] [--json]
```

`target` is a 1-based index from `image list`, a content handle (leading hex of the sha256), or `latest` (the default).

Implementation notes:

- After writing, it calls `nudgeFileTreeForPaths()` so the Files panel picks the new file up instead of waiting for its next timed refresh. Best-effort by contract: the bytes are already on disk, so a closed desktop must not turn a good save into a failure. `--json` reports which agents were nudged as `refreshedAgents`.
- Reads the sessions file directly (`readSessions()`), not the running app, so it works with the desktop closed. Pasted images are relocated into the content-addressed store on persistence, so the transcript holds `maestro-image://store/<sha>.<ext>` refs that `resolveToBytesSync()` turns back into bytes. The cost is the renderer's 2s persistence debounce: an image pasted this instant may not be on disk yet.
- The written extension is derived from the resolved media type, never from the requested filename - the same rule `saveImageToProject()` follows in the renderer.
- `--all` always treats `--output` as a folder, so the same command cannot produce a directory on one conversation and a file on another.

### Shared CLI helpers worth reusing

Two things several verbs need, written once rather than per-command:

- **`resolveOwningAgent(absolutePath)`** in `src/cli/utils/owning-agent.ts` - which agent's workspace a path lives in. Every agent whose `cwd` contains the path is a candidate, the deepest `cwd` wins (nested worktrees), and a genuine tie goes to the most recently active by history-file mtime. It returns the losers as `others` so the caller can name what it picked and how to override. `open-file`, `open-graph`, and the `image save` refresh nudge all ride it; it had already been written out twice, byte for byte, before it was extracted.
- **`nudgeFileTreeForPaths(paths)` / `refreshFileTreeFor(sessionId)`** in `src/cli/services/file-tree-refresh.ts` - tell the desktop's Files panel to re-read a workspace. The quiet form never throws and never prints (the caller's write already succeeded); the loud form is what `refresh-files` reports on. Any new verb that writes a file into an agent's workspace should call the quiet one.

### `show agent <id>`

Show detailed agent information including history and usage stats.

```bash
maestro-cli show agent <id> [--json]
```

For a hosted agent, `stats` and `recentHistory` come from its host (`historySource: "host"`), and the settings from the local record. When the host does not answer they are this computer's (`historySource: "local"`, with `hostError`).

### `show playbook <id>`

Show detailed playbook information.

```bash
maestro-cli show playbook <id> [--json]
```

### `playbook <playbook-id>`

Run a playbook (batch execution of Auto Run documents).

```bash
maestro-cli playbook <playbook-id> [--dry-run] [--no-history] [--json] [--debug] [--verbose] [--wait] [--model <model>] [--effort <effort>] [--ignore-model-hints]
```

Options:

- `--dry-run` - Show what would be executed without running
- `--no-history` - Skip writing history entries
- `--json` - Output as JSON Lines (machine-parseable)
- `--debug` - Detailed debug output
- `--verbose` - Show full prompt sent to agent on each iteration
- `--wait` - Wait for agent to become available if busy
- `--model <model>` / `--effort <effort>` - Run-scoped model/effort override (see [Per-run model override](#per-run-model-override))
- `--ignore-model-hints` - Skip the documents' `MAESTRO:MODEL` markers so every task runs at the run override or the agent default

This command is lazy-loaded to avoid eager resolution of prompt templates.

### `goal-run <agent-id> <goal>`

Launch a Goal-Driven Auto Run: instead of working through a checklist of documents (the `playbook` command), pursue a single free-text objective. Each iteration spawns a FRESH agent that makes one increment of progress, self-reports how far along it is via Maestro markers, and exits, repeating until the goal is reached, a deadlock is declared, the iteration limit is hit, or progress stalls.

```bash
maestro-cli goal-run <agent-id> "<goal>" [--exit-criteria <text>] [--verify <command>] [--max-iterations <n> | --persist <window>] [--no-history] [--json] [--verbose] [--model <model>] [--effort <effort>]
```

Options:

- `--exit-criteria <text>` - What "done" looks like and when to declare a deadlock (guides the agent; not enforced)
- `--verify <command>` - Command Maestro runs when the agent claims completion; only exit code 0 completes the run
- `--max-iterations <n>` - Cap iterations (default: infinite, bounded by `GOAL_RUN_HARD_ITERATION_CAP`)
- `--persist <window>` - Persist for `6h`, `12h`, `18h`, or `1d`-`7d` (stored as `persistHours`, one of `GOAL_PERSIST_HOURS_STEPS`): the run does not stop on a completion, deadlock or stall until the window closes, then ends as `completed` or `persisted`. Has no iteration cap, so it cannot be combined with `--max-iterations`. Helpers in `src/shared/goalDriven/goalPersistence.ts`
- `--no-history` - Skip writing history entries
- `--json` - Output as JSON Lines (events: `goal_start`, `goal_iteration_start`, `goal_iteration_complete`, `goal_verify_start`, `goal_verify_complete`, `goal_complete`)
- `--verbose` - Show full prompt sent to agent on each iteration
- `--model <model>` / `--effort <effort>` - Run-scoped model/effort override (see [Per-run model override](#per-run-model-override))

Implemented by `services/goal-runner.ts` (`runGoal`), a thin adapter over the library engine `src/shared/maestro-lib/autorun/run-goal.ts` and the CLI counterpart to the desktop `useGoalRunner` hook. Both drive the SAME pure engine in `src/shared/goalDriven/*` (marker parsing, exit evaluation, verification) so CLI and desktop behave identically. A verify command runs through `runGoalVerify()` (`src/main/utils/goal-verify-runner.ts`) in both (the engine takes it as the `AutoRunDeps.verify` port); its result is stored on the iteration record, and `evaluateGoalExit()` decides from the record. Like `playbook`, it is lazy-loaded, refuses to start when the agent is busy (`services/agent-busy.ts`), and threads per-agent SSH remote + model/effort/args/env overrides into every spawn.

With `--verify`, a headless run exits 0 only for `exitReason: 'completed'` and 1 for every other ending, except that a stop signal keeps its own code (130 for Ctrl+C). It tests the reason, not the event's `success`, so an ending added later fails until someone decides otherwise. That matters for `persisted`: `isSuccessfulGoalExit()` counts it as a success for History and stats, but no check passed at the end, so with `--verify` it exits 1. Without `--verify` every ending exits 0. With or without it, a run that cannot start or breaks off with an error exits 1, and `--visible` reports only whether the desktop started the run. The command sets `process.exitCode` and never calls `process.exit()` after the run, so `goal_complete` always reaches a piped stdout.

### `goal-verify <agent-id> <command>`

Run a verify command once, the way a goal run would, and say what the result means before a run exists. The CLI side of the dialog's **Test** button. Exits 0 whenever the check was made; `--json` prints one `goal_verify_test` line. A hosted agent's command runs on its host, from the CLI and from the button: an `agent-run` ask with `shell.goalVerify` makes the host use its own `runGoalVerify()`, with its own settings and the agent's environment there.

### `run-doc <docs...>`

Run one or more raw Auto Run `.md` documents without a saved playbook. Mirrors `playbook` but builds an ephemeral `Playbook` on the fly (`src/cli/commands/run-doc.ts`), then drives it through the same `batch-processor` generator. Headless and self-contained - it does **not** route through the desktop renderer (unlike `auto-run --launch`), so it runs whether or not the Maestro window is open. This is the path group-chat participants use to execute a document they just wrote.

```bash
maestro-cli run-doc <docs...> --agent <id-or-name> [--prompt <text>] [--loop] [--max-loops <n>] [--reset-on-completion] [--dry-run] [--no-history] [--json] [--debug] [--verbose] [--no-synopsis] [--wait] [--model <model>] [--effort <effort>] [--ignore-model-hints]
```

- `-a, --agent <id>` (required) - target agent by ID (full/partial) or display name
- Document paths may be relative to the agent's Auto Run folder, relative to cwd, or absolute; all must share one folder, which becomes the run's `folderPath`.
- An empty `--prompt` falls back to the default Auto Run prompt (`PROMPT_IDS.AUTORUN_DEFAULT`), handled inside `batch-processor`.
- Busy-state detection and `--wait` are shared with `playbook` via `src/cli/services/agent-busy.ts` (`checkAgentBusy`, `waitForAgentAvailable`).

Note: `resolveAgentId()` in `src/cli/services/storage.ts` resolves `--agent` by ID first, then falls back to an exact case-insensitive display-name match, so name targeting works across `run-doc`, `playbook` lookups, `list playbooks`, and `auto-run`.

### Per-run model override

`--model <model>` and `--effort <effort>` are registered on all four Auto Run entry points (`playbook`, `run-doc`, `goal-run`, `auto-run` in `src/cli/index.ts`). The value is **run-scoped**: it wins over `session.customModel` / `session.customEffort` for every spawn the run makes, and nothing is ever written back to the session, so the agent's interactive tabs are unaffected and the override dies with the run. Resolution order for an Auto Run spawn is `run override -> session.customModel -> agent default`.

Threading, by entry point:

- **Headless (`playbook`, `run-doc`, `goal-run`)** - the flag rides the command's options object into `services/goal-runner.ts` (`RunGoalOptions`) or `services/batch-processor.ts` (`runPlaybook` options), and both pass `runModel ?? session.customModel` / `runEffort ?? session.customEffort` at every `spawnAgent` call site. `agent-spawner.ts` already accepted `customModel` / `customEffort`, so it needed no change. Note the synopsis and goal-handoff spawns take the override too, so the summary runs on the same model as the work it summarizes.
- **Desktop-routed (`auto-run`)** - the flags travel in the `configure_auto_run` WebSocket message (`commands/auto-run.ts`), are validated as optional non-empty strings in `handleConfigureAutoRun` (`src/main/web-server/handlers/messageHandlers/autoRun.ts`), pass through `ConfigureAutoRunCallback` (`src/main/web-server/types.ts`) and `CallbackRegistry.configureAutoRun`, and land on the `BatchRunConfig` built in `useAppRemoteEventListeners.ts`. From there the desktop runners apply them via `spawnAgentForSession`'s `modelOverride` / `effortOverride` options.

Conventions to preserve when touching this:

- **Spread-when-set everywhere.** Producers use `...(model && { model })` so an unset override is absent, never an empty string. The CLI trims first (`options.model?.trim() || undefined`), so `--model "   "` reads as unset.
- **No CLI-side validation.** Valid model names are provider-specific and only the desktop/provider layer knows them, so the CLI passes the value through. The WebSocket boundary rejects non-strings and blank strings, nothing more.
- **The override is config, not session state.** In particular `buildWorktreeSession` (`src/renderer/utils/worktreeSession.ts`) still copies the PARENT session's `customModel` into a worktree child - do not "fix" that to use the run override. Worktree dispatch gets the override for free because it hands the same `BatchRunConfig` to the same runners.

### `send <agent-id> <message>`

Send a message to an agent and receive a JSON response. Supports multi-turn conversations via session resumption.

```bash
maestro-cli send <agent-id> <message> [-s, --session <id>] [--require-plugin-tools] [--require-tool-receipt <tool-id>]
```

Options:

- `--session <id>` - Resume an existing agent session for multi-turn conversations
- `--require-plugin-tools` - Require the authenticated desktop plugin runner with active tools. If unavailable, fail instead of falling back to a standalone CLI run. Use with a supported local provider; the caller must still verify the specific tool result and any external delivery receipt.
- `--require-tool-receipt <tool-id>` - Also require a host-observed successful call to this exact namespaced plugin tool ID (for Relay, `sh.maestro.relay/send`) with nonempty numeric `messageIds`. Implies the fail-closed desktop path. The JSON response adds `toolReceipts: [{ runId, agentId, toolId, messageIds }]`; exit status is nonzero if the provider fails, the tool is unavailable, or no matching receipt is observed. A failed run may still include receipts from a tool call that completed before the failure, so consumers must inspect them before retrying.
- `--no-history` - Skip writing the History entry
- `--no-synopsis` - Skip the synopsis turn; the History entry carries the response

Every send writes one History entry on the target agent (`recordSendHistory` in `src/cli/commands/send.ts`). `resolveSendOrigin` picks the kind from the environment the command inherited: `CUE` when `MAESTRO_QUERY_SOURCE` is `cue`, `AGENT` (with `sourceAgentName`) when a caller identity is present, `USER` otherwise.

Response format:

```json
{
	"agentId": "agent-abc-123",
	"agentName": "My Agent",
	"sessionId": "session-xyz-789",
	"response": "Agent's response text",
	"success": true,
	"usage": {
		"inputTokens": 1000,
		"outputTokens": 500,
		"cacheReadInputTokens": 200,
		"cacheCreationInputTokens": 100,
		"totalCostUsd": 0.05,
		"contextWindow": 200000,
		"contextUsagePercent": 1
	}
}
```

For an ACP Agent, a `usage` figure that the agent did not send is `null` (`reportedUsage()` in `src/shared/acp/usage-display.ts`), not `0`.

### `clean playbooks`

Remove orphaned playbooks for deleted sessions.

```bash
maestro-cli clean playbooks [--dry-run] [--force] [--json]
```

A playbook is an orphan when its agent is not in the list `readSessions()` returns, so the command refuses (exit 1, nothing removed, `--dry-run` included) when that list cannot be believed: no agents at all (`--force` overrides this one), or a custom Storage Location the bootstrap file names that `resolveSyncDir()` fell back from, which `getSyncDirFallbackReason()` in `src/cli/services/storage.ts` reports (`--force` does not override this one). A command that deletes on the agent list must make the same check.

### `create-agent <name>`

Create a new agent in the running Maestro desktop app via WebSocket (`withMaestroClient`). Sends a `create_session` message with optional config fields that flow through the full IPC pipeline (messageHandlers → CallbackRegistry → web-server-factory → preload → useRemoteIntegration → useAppRemoteEventListeners).

```bash
maestro-cli create-agent <name> -d <cwd> [-t <type>] [-g <group-id>] [--nudge <msg>] [--new-session-message <msg>] [--custom-path <path>] [--custom-args <args>] [--env KEY=VALUE]... [--model <model>] [--effort <level>] [--context-window <size>] [--provider-path <path>] [--ssh-remote <id-or-name>] [--ssh-cwd <path>] [--json]
```

Options:

- `--cwd <path>` - Working directory (required)
- `--type <type>` - Agent type, validated against `AGENT_IDS` (default: `claude-code`)
- `--env KEY=VALUE` - Repeatable environment variable; parsed into a `Record<string, string>`
- `--context-window <size>` - Validated as positive integer
- `--ssh-remote <id-or-name>` + `--ssh-cwd <path>` - Builds `sessionSshRemoteConfig` for remote execution; a name or an ID prefix resolves to the remote's ID, and an unknown remote is refused with exit 1

### `create-worktree`

Create a new agent in a git worktree branched off an existing parent agent, without an Auto Run playbook. Sends a `create_worktree_session` message; the desktop creates the worktree on disk, builds a child session linked to the parent (reusing `spawnWorktreeAgentAndDispatch`), and returns the new agent's session ID. The optional `--message` is then delivered as a plain prompt over the same connection via `send_command`, addressed by the returned ID - it deliberately does NOT route through `dispatch`, which re-resolves the agent against the CLI's persisted sessions file and would race the desktop's debounced persistence.

```bash
maestro-cli create-worktree -a <parent-agent-id> -b <branch-name> [--base-branch <ref>] [-m <message>] [--json]
```

- `-a, --agent <id>` - Parent agent ID, supports partial IDs via `resolveTargetSessionId()` (required)
- `-b, --branch <name>` - Branch name for the worktree, created if it does not exist (required)
- `--base-branch <name>` - Ref the new branch is based on when it does not yet exist; defaults to the parent repo HEAD
- `-m, --message <text>` - Optional initial prompt dispatched to the new agent after creation

### `remove-agent <agent-id>`

Remove an agent via WebSocket (`withMaestroClient`). Sends a `delete_session` message. Supports partial ID matching via `resolveAgentId()`.

```bash
maestro-cli remove-agent <agent-id> [--json]
```

### `update-agent <agent-id>`

Mutate an existing agent in place via WebSocket (`withMaestroClient`). At least one of `--group` or `--cwd` is required; the command fans out one round-trip per flag.

```bash
maestro-cli update-agent <agent-id> [-g <group-id|none>] [-d <new-cwd>] [--json]
```

- `--group <id>` sends a `move_session_to_group` message (reuses the same write path as drag-and-drop in the Left Bar). Pass `none`, `null`, or `""` to ungroup. Supports partial group IDs via `resolveGroupId()`.
- `--cwd <path>` sends the new `update_session_cwd` message. Resolves to absolute via `path.resolve()`. The renderer relocates the agent through `withWorkingDirectory()` (`src/renderer/utils/agentWorkingDirectory.ts`), which moves `cwd`/`fullPath`/`shellCwd`/`projectRoot` together, rebases `autoRunFolderPath` when it lives under the old root, and clears the file tree and git state so they reload from the new directory. Moving `cwd` alone left the Files panel and the Edit dialog on the old folder (#1565). Provider conversations stored under the old path are not carried over.
- The renderer refuses cwd updates while the agent is busy or `aiPid > 0` (`workingDirectoryChangeBlocker()`; the PTY's cwd is fixed at spawn time) and returns `{ success: false, error: '...' }`; the CLI surfaces that error and exits non-zero.

### `list ssh-remotes`

List all configured SSH remotes. Reads directly from `maestro-settings.json` via `readSshRemotes()` - no running app required.

```bash
maestro-cli list ssh-remotes [--json]
```

### `create-ssh-remote <name>`

Create a new SSH remote configuration. Direct disk I/O via `readSshRemotes()`/`writeSshRemotes()`.

```bash
maestro-cli create-ssh-remote <name> -H <host> [-p <port>] [-u <user>] [-k <key-path>] [--env KEY=VALUE]... [--ssh-option KEY=VALUE]... [--ssh-config] [--disabled] [--set-default] [--json]
```

Options:

- `--host <host>` - Hostname or IP (required)
- `--port <port>` - Validated range 1-65535 (default: 22)
- `--ssh-config` - Use `~/.ssh/config` mode; host becomes the Host pattern
- `--set-default` - Writes `defaultSshRemoteId` to settings
- `--env KEY=VALUE` - Repeatable remote environment variable
- `--ssh-option KEY=VALUE` - Repeatable extra `ssh -o` option, validated by
  `validateSshOption()` in `src/shared/sshOptions.ts`

Generates a UUID via `crypto.randomUUID()` for the remote ID.

### `update-ssh-remote <remote-id>`

Edit an existing SSH remote in place. Same direct disk I/O and partial ID
matching as the other two.

```bash
maestro-cli update-ssh-remote <remote-id> [-n <name>] [-H <host>] [-p <port>] [-u <user>] [-k <key-path>] [--env KEY=VALUE]... [--clear-env] [--ssh-option KEY=VALUE]... [--clear-ssh-options] [--ssh-config <bool>] [--enabled <bool>] [--set-default] [--json]
```

`--env` and `--ssh-option` MERGE into the existing maps rather than replacing
them, so setting one option cannot silently drop the others; `--clear-env` and
`--clear-ssh-options` empty the respective map first. An empty string to `-u` or
`-k` clears that field.

`--json` (and `list ssh-remotes --json`) reports `resolvedSshOptions` alongside
the stored `sshOptions`: the full merged set `ssh` receives once
`resolveSshOptions()` has folded the overrides over Maestro's defaults. That is
the field that answers "did my override take effect?" - the stored map alone
cannot, since a reserved key is dropped and a default may already hold the slot.

### `remove-ssh-remote <remote-id>`

Remove an SSH remote configuration. Supports partial ID matching via `resolveSshRemoteId()`. Clears `defaultSshRemoteId` if the removed remote was the default.

```bash
maestro-cli remove-ssh-remote <remote-id> [--json]
```

---

## ID Resolution

All commands that take agent, group, playbook, or SSH remote IDs support **partial ID matching**:

1. Try exact match first
2. Try prefix match - if exactly one ID starts with the input, use it
3. If multiple prefix matches, show the ambiguous list and exit
4. If no match, show "not found" error

```bash
# Full ID
maestro-cli show agent abc12345-def6-7890-abcd-ef1234567890

# Partial ID (if unambiguous)
maestro-cli show agent abc1
```

---

## Storage Service

File: `src/cli/services/storage.ts`

Reads Electron Store JSON files directly from disk. No Electron dependency.

### Config Directory Paths

```text
macOS:   ~/Library/Application Support/Maestro/
Windows: %APPDATA%/Maestro/
Linux:   $XDG_CONFIG_HOME/Maestro/ (or ~/.config/Maestro/)
```

### Store Files

| File                         | Content                          |
| ---------------------------- | -------------------------------- |
| `maestro-sessions.json`      | Agent sessions                   |
| `maestro-groups.json`        | Session groups                   |
| `maestro-settings.json`      | User settings                    |
| `maestro-agent-configs.json` | Per-agent custom paths/args      |
| `maestro-history.json`       | History entries (legacy format)  |
| `history/*.json`             | Per-session history (new format) |
| `playbooks/*.json`           | Per-session playbook definitions |

### Key Functions

```typescript
readSessions(): SessionInfo[]
readGroups(): Group[]
readSettings(): SettingsStore
readAgentConfigs(): Record<string, Record<string, unknown>>
readHistory(projectPath?, sessionId?): HistoryEntry[]
addHistoryEntry(entry: HistoryEntry): void

resolveAgentId(partialId: string): string   // throws on ambiguous/not found
resolveGroupId(partialId: string): string
resolveSshRemoteId(partialId: string): string  // throws on ambiguous/not found
getSessionById(sessionId: string): SessionInfo | undefined
getSessionsByGroup(groupId: string): SessionInfo[]
getAgentCustomPath(agentId: string): string | undefined
getConfigDirectory(): string
readSshRemotes(): SshRemoteConfig[]
writeSshRemotes(remotes: SshRemoteConfig[]): void
```

### History Migration

The CLI supports both legacy (single `maestro-history.json`) and new (per-session `history/*.json`) formats. It checks for a `history-migrated.json` marker file to determine which format to use.

---

## Agent Spawner

File: `src/cli/services/agent-spawner.ts`

Spawns agent CLIs as child processes and parses their output.

### Supported Agents

| Agent         | Binary     | Output Format                              |
| ------------- | ---------- | ------------------------------------------ |
| Claude Code   | `claude`   | `stream-json` (newline-delimited JSON)     |
| Codex         | `codex`    | Custom parser (`CodexOutputParser`)        |
| OpenCode      | `opencode` | Custom parser (`OpenCodeOutputParser`)     |
| Factory Droid | `droid`    | Custom parser (`FactoryDroidOutputParser`) |

### Agent Detection

`detectAgent(toolType)` resolves the agent binary path:

1. Check cached path (resolved once per session)
2. Check custom path from user settings (`maestro-agent-configs.json`)
3. Fall back to `which`/`where` PATH detection (with expanded PATH including common install locations)

```typescript
const result = await detectAgent('claude-code');
// { available: true, path: '/usr/local/bin/claude', source: 'path' }
```

### Spawning

```typescript
const result = await spawnAgent(
	'claude-code',
	'/path/to/project',  // cwd
	'Write a function that...',  // prompt
	'session-uuid'       // optional: resume existing session
);

// AgentResult:
{
	success: boolean;
	response?: string;
	agentSessionId?: string;
	usageStats?: UsageStats;
	error?: string;
}
```

### Claude Code Spawn Details

Claude Code uses `--print --verbose --output-format stream-json --dangerously-skip-permissions`:

- Fresh sessions get `--session-id <new-uuid>` to prevent context bleeding
- Session resumption uses `--resume <session-id>`
- Output is newline-delimited JSON with `type: 'result'` for final response
- Usage stats are aggregated from `modelUsage` / `usage` / `total_cost_usd` events

### Non-Claude Agents

Codex, OpenCode, and Factory Droid use the shared `AgentOutputParser` interface from `src/main/parsers/`. The spawner detects the agent type, selects the correct parser, and parses stdout/stderr into an `AgentResult`.

### CLI vs Desktop Spawning

The CLI spawner is simpler than the desktop process manager but honors the same
per-agent/per-session overrides that users configure in the desktop app:

- **Honored**: custom binary path, custom CLI args, custom env vars, custom model,
  custom effort/reasoning - all resolved via `applyAgentConfigOverrides()` just
  like the desktop (`session` wins over `agent config` wins over defaults).
  Env vars REPLACE rather than layer: an agent with any vars of its own gets
  none of the provider-level set, so usage attribution can read the same
  single set back (`effectiveAgentCustomEnvVars()` in `shared/providerProfiles.ts`).
- **Honored**: SSH remote execution - when `sessionSshRemoteConfig.enabled` is
  true, the spawn is wrapped via `wrapSpawnWithSsh()` (dynamic import so the
  SSH chain stays out of the local hot path). If the configured remote can't
  be resolved, the CLI returns a clear error instead of silently falling back
  to local - users who opt into SSH don't want their prompt leaking locally.
- **Not applicable**: PTY (CLI uses plain `child_process.spawn`), real-time
  output streaming to UI.

See `src/cli/services/agent-spawner.ts` - the `resolveAgentOverrides()` helper
and `maybeWrapSpawnWithSsh()` are the CLI-side equivalents of the desktop
`process:spawn` IPC handler's override + SSH wrapping logic.

---

## Playbook System

### What is a Playbook?

A playbook is a saved Auto Run configuration: an ordered list of Markdown documents with a prompt template. Running a playbook iterates through each document's tasks, sending each to the agent.

### Playbook Storage

File: `src/cli/services/playbooks.ts`

Playbooks are stored in `<config-dir>/playbooks/<session-id>.json`:

```json
{
	"playbooks": [
		{
			"id": "uuid-string",
			"name": "Backend Migration",
			"documents": [
				{ "path": "phase-01-setup.md", "enabled": true },
				{ "path": "phase-02-migrate.md", "enabled": true }
			],
			"prompt": "Complete the tasks in this document...",
			"loopEnabled": false,
			"maxLoops": null,
			"createdAt": 1700000000000,
			"updatedAt": 1700000000000
		}
	]
}
```

### Playbook Resolution

```typescript
import { readPlaybooks, findPlaybookById, listAllPlaybooks } from './playbooks';

// Read all playbooks for a session
const playbooks = readPlaybooks(sessionId);

// Resolve an ID across all agents, exact or unique prefix (for `maestro-cli playbook <id>`);
// throws on an ambiguous or unknown ID
const { playbook, agentId } = findPlaybookById('abc123');

// Every playbook, each tagged with its sessionId
const all = listAllPlaybooks();
```

---

## Batch Processor

File: `src/cli/services/batch-processor.ts`

The core execution engine for running playbooks. It yields JSONL events as an async generator.

### Execution Flow

```text
1. Register CLI activity (notifies desktop app)
2. For each document in playbook:
   a. Read document content
   b. Parse tasks (markdown checkboxes)
   c. For each unchecked task:
      i.   Build prompt (template variables + task content)
      ii.  Spawn agent with prompt
      iii. Parse response
      iv.  Mark task as complete in document
      v.   Yield task_complete event
   d. Yield document_complete event
3. Optional: loop back to first document
4. Generate synopsis (summary of all work done)
5. Write history entry
6. Yield complete event
7. Unregister CLI activity
```

### Template Variables

Prompts support template variables substituted at runtime via `src/shared/templateVariables.ts`:

- `{{document}}` - Current document content
- `{{task}}` - Current task text
- `{{gitBranch}}` - Current git branch
- `{{groupName}}` - Agent's group name
- `{{projectPath}}` - Working directory

### JSONL Event Types

The batch processor outputs machine-parseable JSON Lines events (defined in `src/cli/output/jsonl.ts`):

| Event               | Fields                                                                     | Description                                          |
| ------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------- |
| `start`             | `playbook`, `session`                                                      | Batch run started                                    |
| `document_start`    | `document`, `index`, `taskCount`                                           | Starting a document                                  |
| `task_start`        | `document`, `taskIndex`                                                    | Starting a task                                      |
| `task_complete`     | `document`, `taskIndex`, `success`, `summary`, `elapsedMs`, `usageStats`   | Task finished                                        |
| `document_complete` | `document`, `tasksCompleted`                                               | All tasks in document done                           |
| `loop_complete`     | `iteration`                                                                | One loop iteration finished                          |
| `synopsis`          | `text`, `sessionId`                                                        | AI-generated summary                                 |
| `history`           | `entry`                                                                    | History entry written                                |
| `complete`          | `documentsProcessed`, `tasksCompleted`, `totalElapsedMs`, `totalCost`      | Batch run finished                                   |
| `error`             | `message`, `document?`, `taskIndex?`                                       | Error occurred                                       |
| `skipped`           | `reason`                                                                   | Task or document skipped                             |
| `waiting`           | `reason`                                                                   | Waiting for agent                                    |
| `model_resolution`  | `document`, `taskIndex`, `model`, `effort`, `notes`, `warnings`, `message` | A `MAESTRO:MODEL` hint was applied (or could not be) |

`model_resolution` is deliberately NOT gated on `--verbose`. A hint the provider could not honor (non-empty `warnings`) is exactly the case the feature exists to make visible, and an operator who never sees it concludes tier hints are broken rather than unmapped. `model`/`effort` are `null` when the agent's own default was used.

### Synopsis Generation

After all tasks complete, the batch processor spawns the agent one more time to generate a synopsis (summary of work done). This uses a special prompt from `src/prompts/` and the same agent session for context continuity. The synopsis is parsed for structured data (title, description, files changed).

The turn is `requestCliSynopsis()` in `src/cli/services/synopsis.ts`, the one synopsis spawn on the CLI: Auto Run and `maestro-cli send` both record their turns through it. It is pinned to the bottom of both ladders via `cheapResumeTurnSettings()` (`src/shared/modelTiers.ts`) regardless of what the tasks ran at - it summarizes work that already happened, so paying premium rates for it is one wasted turn per task. The one exception is a task that ran on a larger context window than the cheap model has (`opus[1m]`): the synopsis resumes that transcript, so it keeps the task's model and only drops effort. Safe only because the synopsis is a leaf: its returned `agentSessionId` is discarded, so the downgrade cannot follow the conversation into a later real turn.

The helper returns `null` when there is nothing usable - the turn failed, printed only a provider error, or answered NOTHING_TO_REPORT - and the task keeps its default `[<document>] Task completed` label rather than recording an error line as the summary of the work.

### CLI Activity Registration

The batch processor registers its activity via `src/shared/cli-activity.ts` so the desktop app knows the session is busy:

```typescript
registerCliActivity({
	sessionId: session.id,
	playbookId: playbook.id,
	playbookName: playbook.name,
	startedAt: Date.now(),
	pid: process.pid,
});

// ... after completion:
unregisterCliActivity({ sessionId: session.id });
```

---

## Agent Sessions Service

File: `src/cli/services/agent-sessions.ts`

Reads Claude Code session files directly from disk (JSONL format) without Electron dependencies. Used by `list sessions` command.

### Session Info Extracted

```typescript
interface AgentSessionInfo {
	sessionId: string;
	sessionName?: string;
	projectPath: string;
	timestamp: string;
	modifiedAt: string;
	firstMessage: string;
	messageCount: number;
	sizeBytes: number;
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheCreationTokens: number;
	durationSeconds: number;
	origin?: string;
	starred?: boolean;
}
```

The service reads the Origins Store (`claude-origins.json`) to retrieve session names, starred status, and origin metadata set by the desktop app.

---

## Output Formatting

### Human-Readable (`formatter.ts`)

File: `src/cli/output/formatter.ts`

ANSI-colored terminal output with:

- Color support detection (`process.stdout.isTTY`)
- Bold, dim, and colored text helpers
- Truncation for long strings
- Formatted tables for groups, agents, playbooks

### JSON Lines (`jsonl.ts`)

File: `src/cli/output/jsonl.ts`

Machine-parseable output format. Each line is a complete JSON object. Used when `--json` flag is passed. Enables piping to `jq`, scripting, and integration with other tools.

---

## Key Files Reference

| Concern             | Primary Files                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| CLI entry point     | `src/cli/index.ts`                                                                                             |
| Storage reader      | `src/cli/services/storage.ts`                                                                                  |
| Agent spawner       | `src/cli/services/agent-spawner.ts`                                                                            |
| Batch processor     | `src/cli/services/batch-processor.ts`                                                                          |
| Playbook management | `src/cli/services/playbooks.ts`                                                                                |
| Agent sessions      | `src/cli/services/agent-sessions.ts`                                                                           |
| Desktop IPC client  | `src/cli/services/maestro-client.ts` over `src/shared/maestro-lib/client/bridge-connection.ts`                 |
| Human output        | `src/cli/output/formatter.ts`                                                                                  |
| JSONL output        | `src/cli/output/jsonl.ts`                                                                                      |
| Send command        | `src/cli/commands/send.ts`                                                                                     |
| Run playbook        | `src/cli/commands/run-playbook.ts`                                                                             |
| Create agent        | `src/cli/commands/create-agent.ts`                                                                             |
| Remove agent        | `src/cli/commands/remove-agent.ts`                                                                             |
| Update agent        | `src/cli/commands/update-agent.ts`                                                                             |
| SSH remote CRUD     | `src/cli/commands/create-ssh-remote.ts`, `list-ssh-remotes.ts`, `update-ssh-remote.ts`, `remove-ssh-remote.ts` |
| SSH `-o` resolution | `src/shared/sshOptions.ts`                                                                                     |
| Shared types        | `src/shared/types.ts`                                                                                          |
| Template variables  | `src/shared/templateVariables.ts`                                                                              |
| Agent definitions   | `src/main/agents/definitions.ts`                                                                               |
| Agent IDs           | `src/shared/agentIds.ts`                                                                                       |
| CLI activity        | `src/shared/cli-activity.ts`                                                                                   |
| Prompt templates    | `src/prompts/`                                                                                                 |

## Commonly-reimplemented functions: maestro-cli verbs

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Paths, files, and strings

- **A path the user typed on the CLI:** `resolveCliPath(input)` in `src/cli/utils/parse.ts`
- **An image file the user named on the CLI:** `readCliImageFile(input, maxBytes)` in `src/cli/utils/imageFiles.ts`

#### Main process: stores, persistence, platform

- **A CLI verb that needs the desktop app, when the app is absent:** `exitIfMaestroNotRunning(error, options)` / `failFromError()` in `src/cli/services/session-command.ts`, over `MaestroNotRunningError`
- **An explicit data directory on a CLI verb (`--data-dir`):** `applyDataDirOption()`, `requireDataDirOrExit()` in `src/cli/services/data-dir-option.ts` (sets `MAESTRO_USER_DATA` so every reader agrees; never creates the folder)
- **Clearing every error an agent shows (Left Bar Clear Error, `maestro-cli clear-error`):** `clearAgentErrors()`, `countAgentErrors()` in `src/renderer/services/agentErrors.ts`
- **A maestro-cli verb that belongs to an Encore Feature:** `encoreCommand()`, `requireEncore()`, `requireEncoreForOptions()` in `src/cli/utils/encore-gate.ts`

#### Composer, queue, and transcript

- **A tab's transcript as CLI messages, and the id of its last one (`session show`, `dispatch --if-last-message`):** `toSessionHistoryMessages()`, `lastSessionMessageId()` in `src/shared/sessionHistoryMessages.ts`.

#### Notifications, modals, and surfaces

- **A report or form an agent puts on screen (`maestro-cli modal`):** `createAgentModalController()` in `src/main/agent-modals/controller.ts`, `respondToAgentModal()` in `src/renderer/services/agentModals.ts`, wire in `src/shared/agentModal.ts`
- **Asking for values with JSON blocks (fields, `when`, validation):** `collectFields()`, `validateForm()`, `lintBlockSpec()` in `src/shared/blockSpec.ts`, `BlockFormContext` in `src/renderer/components/BlockView/blockForm.ts`
- **Printing text the CLI did not write (no terminal escape sequences):** `terminalSafeLine()` in `src/cli/output/formatter.ts`
