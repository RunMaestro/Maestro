<!-- Verified 2026-04-10 against origin/rc (06e5a2eb3) -->

# Process System Guide

Covers process spawning, output event routing, and the web server for remote access.

Source directories:

- `src/main/process-manager/` - Process spawning and lifecycle
- `src/main/process-listeners/` - Event routing from processes to renderer/web
- `src/main/web-server/` - HTTP/WebSocket server for mobile/remote access

---

## 1. Process Manager

**Entry point:** `src/main/process-manager/ProcessManager.ts`

### ProcessManager Class

`ProcessManager` extends `EventEmitter` and is the central orchestrator for all spawned processes - both AI agents and terminal shells.

**Internal state:**

- `processes: Map<string, ManagedProcess>` - All active processes keyed by session ID
- Delegates to specialized subsystems: `PtySpawner`, `ChildProcessSpawner`, `DataBufferManager`, `LocalCommandRunner`, `SshCommandRunner`

**Public methods:**

| Method                                 | Purpose                                              |
| -------------------------------------- | ---------------------------------------------------- |
| `spawn(config)`                        | Spawn a new process (routes to PTY or child_process) |
| `write(sessionId, data)`               | Write to a process's stdin                           |
| `resize(sessionId, cols, rows)`        | Resize a PTY terminal                                |
| `interrupt(sessionId)`                 | Send SIGINT/Ctrl+C with kill escalation              |
| `kill(sessionId)`                      | Force-kill a process (taskkill on Windows)           |
| `killAll()`                            | Kill every managed process                           |
| `get(sessionId)`                       | Get a ManagedProcess by ID                           |
| `getAll()`                             | Get all active ManagedProcess entries                |
| `getParser(sessionId)`                 | Get the output parser for a session's agent          |
| `parseLine(sessionId, line)`           | Parse a JSON line using the session's parser         |
| `runCommand(sessionId, cmd, cwd, ...)` | Run a one-off command (local or SSH)                 |
| `cancelCommand(sessionId)`             | Kill an in-flight `runCommand` (local or SSH)        |

**Emitted events** (defined in `ProcessManagerEvents`):

- `data` - stdout output (buffered)
- `stderr` - stderr output
- `exit` - process exited
- `command-exit` - one-off command exited (separate from PTY exit)
- `usage` - token/cost usage stats
- `session-id` - agent's internal session ID discovered
- `agent-error` - structured error (auth, rate limit, crash)
- `thinking-chunk` - partial streaming text from agent reasoning
- `tool-execution` - tool use events (OpenCode, Codex)
- `slash-commands` - available slash commands from agent init
- `query-complete` - batch query finished (flushes buffered data and thinking text, WakaTime heartbeat)

### Spawning Strategy: PTY vs child_process

The `shouldUsePty()` decision is simple:

- **PTY** (`PtySpawner`): Used when `toolType === 'terminal'` OR `requiresPty === true`, AND there is no prompt. PTY gives full terminal emulation with ANSI codes, resize support, and shell aliases.
- **child_process** (`ChildProcessSpawner`): Used for AI agents in batch/interactive mode. Provides clean stdout/stderr separation and JSON stream parsing.

### PtySpawner (`spawners/PtySpawner.ts`)

Spawns via `node-pty`. For terminal mode, it opens the user's configured shell with `-l -i` flags (login + interactive). For AI agents needing PTY, it spawns the agent command directly.

Key behaviors:

- Environment built via `buildPtyTerminalEnv()` (terminal) or `buildChildProcessEnv()` (AI agent in PTY)
- Output goes through `stripControlSequences()` then `DataBufferManager.emitDataBuffered()`
- On exit, buffer is flushed before emitting `exit` event

#### node-pty version pinning

`node-pty` is currently pinned at exact `1.2.0-beta.12` (no caret) in `package.json`. The pin is deliberate, not drift:

- The `1.2.0-beta` line carries an upstream fix for a ptmx file-descriptor leak that surfaces under sustained terminal use; stable `1.1.0` does not have it.
- Beta channels of native modules don't follow semver predictably (e.g., `1.2.0-beta.13` could ship a build-script change that breaks `electron-rebuild`), so the caret would be a stealth risk we don't want.
- Move back to a caret range (`^1.2.0` or whatever the next stable major is) once the leak fix lands in a non-beta release.

This pin was paired with the removal of `patches/node-pty+1.1.0.patch`, a local-fork of the same FD-leak fix that Maestro carried while waiting on the upstream beta. The upstream `1.2.0-beta.12` ships those fixes (rich error reporting, proper FD close on error paths, and the corrected close-low-fds loop bound) directly, so the patch became redundant. If a future bump replaces 1.2.0-beta.12 with a different node-pty version, audit `node_modules/node-pty/src/unix/pty.cc` against the deleted patch to confirm the FD-leak guards are still upstream before removing them again.

Any change to this pin must rebuild the native module against the current Electron version (`npm run postinstall` does this automatically) and validate with the targeted PTY/process-manager test set.

### ChildProcessSpawner (`spawners/ChildProcessSpawner.ts`)

Spawns via Node's `child_process.spawn()`. This is the workhorse for AI agent interactions.

Key responsibilities:

- Builds final args from config: prompt, images (stream-json or file-based), custom args
- Determines `isStreamJsonMode` from args patterns or SSH stdin script
- Gets the correct `AgentOutputParser` for the agent type
- Wires up `StdoutHandler`, `StderrHandler`, `ExitHandler`
- Handles stdin writing: SSH script, raw prompt, stream-json message, or close for batch
- Windows-specific: auto-enables shell for `.exe` basenames and shell scripts, escapes args for cmd.exe or PowerShell

### Shared turn cleanup and provider probes

Use `startTurn()` in `src/shared/maestro-lib/run/start-turn.ts` for agent turns
and `runProviderProbe()` in `src/main/agents/grok-probe.ts` for exec-style
provider discovery. `startTurn` and bounded probe runs use the canonical
`stopProcess()` ladder. Do not add a second probe runner.

`startTurn` supports opt-in `trackDescendants: true`. The canonical
`trackProcessTree(child)` observes owned POSIX descendants from spawn through
pipe close, preserving recorded children after their parent exits. It verifies
the root PID/start time before following new children and each recorded
survivor before signaling. A reused PID must not become a new root; a legacy
snapshot without root identity can follow only recorded descendants. Missing
ownership and Windows provide no tracker. The tracker merges pending reads with
the stop snapshot, avoids duplicate timers and joins the last observation/sweep
before the turn settles. Normal trailing output still drains on `close`. A
post-spawn signal error requests stopping while retaining ownership; it is not
treated as a failed spawn.

A probe that passes `limits` or `signal` runs through `startTurn` with that
tracking: an absolute time budget, a combined UTF-8 stdout/stderr cap, and
cancellation through the shared stop ladder. Failures discard partial output
and use fixed diagnostics (`ETIMEDOUT`, `ENOBUFS`, `ECANCELED`). Invalid
limits throw a `RangeError` and a pre-aborted request returns cancellation
without starting anything. A probe without controls runs through
`execFileNoThrow` exactly as discovery always did and does not opt into
continuous tracking.

Observation does **not** prove finite lifetime containment. A rapid fork/exit
can occur between snapshots, tools can leave process groups, and Windows
`taskkill /t` cannot recover an exited parent's orphan. The 5,000 ms taskkill
and 2,000 ms asynchronous process-table helper timeouts bound those helpers,
not every descendant's lifetime. Do not race completion against a timeout,
destroy inherited pipes, claim group ownership, or add another runner.

Grok exec discovery requires a guaranteed deadline. No proven host containment
mechanism is available on this route, so `runProviderProbe` throws
`ProviderProbeRefusedError` (state `unavailable`, code `runtime-unavailable`)
for a Grok probe before anything starts. This also applies when a caller omits
limits; invalid limits are rejected first and pre-aborted requests still
return cancellation. No unbounded retry runs. Callers keep their fallback
instead of treating the refusal as an empty catalog: `grok-inspect-probe.ts`
reports `probe-refused`, and the detector's Grok discovery never probes at
all (it reads an owned ACP observation or the account's `models_cache.json`,
else returns `configured-fallback` with the selected model). Native
containment and end-to-end deadline qualification remain open; the
observation option is no substitute.

### Handler Classes

**DataBufferManager** (`handlers/DataBufferManager.ts`):
Batches `data` events to reduce IPC frequency. Flushes every 50ms or when buffer exceeds 8KB.

**StdoutHandler** (`handlers/StdoutHandler.ts`):
The largest handler. Processes stdout in three modes:

1. **Stream-JSON mode**: Splits on newlines, parses each JSON line, extracts usage/session-id/errors/results
2. **Batch mode**: Accumulates all output into jsonBuffer (parsed at exit)
3. **Pass-through**: Emits directly via DataBufferManager

Also handles:

- Error detection via `outputParser.detectErrorFromParsed()` and `matchSshErrorPattern()`
- Usage normalization for cumulative reporters (Claude Code, Codex) via `normalizeUsageToDelta()`
- Thinking chunks, tool execution events, slash commands
- Agent-specific result handling (Codex multi-step, OpenCode step resets)

**StderrHandler** (`handlers/StderrHandler.ts`):

- Accumulates stderr for exit-time analysis (capped at 100KB)
- Detects errors via parser and SSH patterns
- Filters known SSH info messages and Codex tracing lines
- Re-emits Codex content from stderr as regular data

**ExitHandler** (`handlers/ExitHandler.ts`):

- Flushes remaining data buffers
- Processes remaining jsonBuffer content (handles missing trailing newline)
- Handles batch mode JSON parsing at exit
- Runs error detection on exit code + stderr/stdout buffers
- SSH error detection on combined output
- Cleans up temp image files
- Emits `query-complete` (buffer flushes, WakaTime)

### Runner Classes

**LocalCommandRunner** (`runners/LocalCommandRunner.ts`):
Runs one-off terminal commands. On Unix, uses a transient PTY for shell alias support. On Windows, uses `child_process.spawn` with shell. Sources shell config files (`.zshrc`, `.bash_profile`).

**SshCommandRunner** (`runners/SshCommandRunner.ts`):
Runs terminal commands on remote hosts via SSH. Builds SSH args (key, options, port, destination), wraps command with `cd` and env exports, and spawns the SSH binary directly.

Both runners keep a `sessionId -> kill` registry of in-flight commands so `cancelCommand()` can terminate one that never exits on its own (a program waiting on stdin, `tail -f`, a runaway build). These children are deliberately NOT in the ProcessManager's process map, so `kill(sessionId)` cannot reach them - `cancelCommand()` is the only way to stop one. The registry entry is removed on exit/error.

### Utility Modules

| File                         | Purpose                                                                                                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `utils/envBuilder.ts`        | Builds process environments. `buildChildProcessEnv()` strips Electron vars, expands paths, merges global + session env vars. `buildPtyTerminalEnv()` builds terminal env. `buildUnixBasePath()` detects Node version manager paths. |
| `utils/bufferUtils.ts`       | `appendToBuffer()` - append with 100KB size cap                                                                                                                                                                                     |
| `utils/imageUtils.ts`        | Save base64 images to temp files, build prompt prefixes, cleanup                                                                                                                                                                    |
| `utils/pathResolver.ts`      | Resolve shell paths (cached), build wrapped commands with config sourcing, build interactive shell args                                                                                                                             |
| `utils/shellEscape.ts`       | Shell selection logic to avoid cmd.exe's 8KB limit; re-exports the cmd.exe and PowerShell escapers from maestro-lib's `launch/windows-shell-escape.ts`                                                                              |
| `utils/streamJsonBuilder.ts` | Build stream-json messages for Claude Code (images + text as JSON)                                                                                                                                                                  |

### Types (`types.ts`)

**ProcessConfig** - Input to `spawn()`. Key fields: `sessionId`, `toolType`, `command`, `args`, `prompt`, `images`, `requiresPty`, `shell`, `customEnvVars`, `sshStdinScript`, `sendPromptViaStdin`.

**ManagedProcess** - Internal tracked state. Includes PTY or child process handles, buffers (json, stderr, stdout, data, streamed text), parser, usage totals, timing, and SSH context.

**ProcessManagerEvents** - TypeScript interface documenting all emitted events.

---

## 2. Process Listeners

**Entry point:** `src/main/process-listeners/index.ts`

`setupProcessListeners()` wires up all ProcessManager events to the renderer (via IPC) and to the web server (via WebSocket broadcast). Each listener is in its own file.

### Dependency Injection

All listeners receive a `ProcessListenerDependencies` object containing:

- `safeSend` - IPC send function
- `getWebServer`, `getProcessManager`, `getAgentDetector` - lazy getters
- `powerManager` - sleep prevention
- `groupChatEmitters`, `groupChatRouter`, `groupChatStorage` - group chat integration
- `sessionRecovery`, `outputBuffer`, `outputParser` - support utilities
- `usageAggregator` - token counting
- `patterns` - compiled regex patterns for session ID parsing

### Listener Modules

**forwarding-listeners.ts** - Simple pass-through forwarding:

- `slash-commands` -> `process:slash-commands`
- `thinking-chunk` -> `process:thinking-chunk`
- `tool-execution` -> `process:tool-execution`
- `stderr` -> `process:stderr`
- `command-exit` -> `process:command-exit`

**data-listener.ts** - Output data routing:

- Group chat moderator sessions: buffers output (routed on exit)
- Group chat participant sessions: buffers output (routed on exit)
- Regular sessions: forwards via `safeSend('process:data', ...)`
- Web broadcast: extracts base session ID, generates message ID, broadcasts `session_output` to subscribed clients
- Skips PTY terminal output and batch/synopsis output for web broadcast

**group-chat-liveness-listener.ts** - Proof that a group chat turn is still working:

- Subscribes to `AGENT_LIVENESS_EVENTS` (`src/main/utils/agent-liveness.ts`) plus `raw-stdout`
- Filters on the `group-chat-` session prefix, then calls `noteGroupChatActivity(sessionId)`, which re-arms the router's per-turn silence budget (`createIdleWatchdog`)
- Exists so `IProcessManager` stays a spawn/write/kill interface: the router never observes output directly, and widening it would put a second output path beside the buffering one in `data-listener.ts`
- Miss an event here and the budget silently degrades into a wall-clock deadline that kills working agents

**usage-listener.ts** - Token/cost statistics:

- Group chat participants: calculates context usage percentage, updates participant storage
- Group chat moderator: emits moderator usage events
- Regular sessions: forwards via `safeSend('process:usage', ...)`
- Uses `FALLBACK_CONTEXT_WINDOW` when agent doesn't report one

**session-id-listener.ts** - Agent session ID tracking:

- Group chat participants: stores `agentSessionId` on participant, emits `participantsChanged`
- Group chat moderator: stores `moderatorAgentSessionId`, emits `moderatorSessionIdChanged`
- All sessions: forwards via `safeSend('process:session-id', ...)`

**error-listener.ts** - Agent error handling:

- Logs error details (type, message, recoverability)
- Forwards via `safeSend('agent:error', ...)`

**Query stats** are recorded by the renderer through `stats:record-query`, which carries the turn's tokens and cost. No main-process listener writes rows from `query-complete`: the former `stats-listener.ts` did, and every Auto Run turn landed twice, once without cost.

**exit-listener.ts** - Process exit handling (most complex):

- Removes power block reason
- Group chat moderator exit: loads chat, parses buffered output via `extractTextFromStreamJson()`, routes response (checks for @mentions), sets state to idle. Includes retry logic for transient chat load failures.
- Group chat participant exit: parses buffered output, handles session recovery (detects `session_not_found`, respawns with recovery context), routes agent response, triggers synthesis when all participants have responded
- Regular sessions: forwards via `safeSend('process:exit', ...)`
- Web broadcast: extracts base session ID, broadcasts `session_exit` with the exit code. A chat tab's turn adds `tabId`; a settled turn adds `outcome` (`completed`, `completed-with-warning`, `interrupted`, `crashed`) and `answerCaptured`. A batch or synopsis run has no `tabId`, and a terminal has no `outcome`

**wakatime-listener.ts** - WakaTime integration:

- Sends heartbeats on `data` and `thinking-chunk` events (debounced by WakaTimeManager)
- Collects file paths from `tool-execution` events for detailed tracking
- Flushes file heartbeats on `query-complete` and `usage` events
- Cleans up on `exit`

### Event Flow

```text
Agent Process
    |
    v
ProcessManager (emits events)
    |
    v
Process Listeners
    |
    +---> safeSend() ---> Electron IPC ---> Renderer
    |
    +---> WebServer.broadcastToSessionClients() ---> WebSocket ---> Mobile/Web
    |
    |
    +---> WakaTimeManager (heartbeats)
    |
    +---> GroupChat router/storage (group chat sessions)
```

---

## 3. Web Server

**Entry point:** `src/main/web-server/WebServer.ts`

### Architecture Overview

The web server provides HTTP and WebSocket access to Maestro for mobile devices and remote browsers. Built on Fastify with `@fastify/websocket`, `@fastify/cors`, `@fastify/rate-limit`, and `@fastify/static`.

**URL structure:**

```text
http://IP:PORT/$TOKEN/                   -> Dashboard (SPA)
http://IP:PORT/$TOKEN/session/$UUID      -> Session view (SPA)
http://IP:PORT/$TOKEN/api/*              -> REST API
http://IP:PORT/$TOKEN/ws                 -> WebSocket
http://IP:PORT/$TOKEN/assets/*           -> Static assets
http://IP:PORT/$TOKEN/manifest.json      -> PWA manifest
http://IP:PORT/$TOKEN/sw.js              -> Service worker
http://IP:PORT/<anything else>           -> 302 to https://runmaestro.ai (no body)
```

### Security

- UUID security token required in all URLs. The two exceptions are unguessable too: the Concerto token prefix and the tunnel monitor's `TUNNEL_PROBE_PATH` (`src/main/tunnel-health.ts`), both random per launch
- Token regenerated per app restart (ephemeral mode) or persisted in settings (persistent web link mode)
- Without a valid prefix every request gets the same 302 to `https://runmaestro.ai`, with `Referrer-Policy: no-referrer` and `Cache-Control: no-store`. The target is a constant, never built from the request. One `onRequest` hook does this (`tokenlessPathHook` in `src/main/web-server/tokenless.ts`), ahead of the origin policy and body parsing. A new route outside the token prefix cannot be reached until its prefix is added to that hook
- Token validated as UUID v4 format when loading from storage
- Session IDs and tab IDs sanitized to alphanumeric+hyphens to prevent XSS injection in HTML responses

### WebServer Class

Composes several extracted subsystems:

- `LiveSessionManager` - tracks which sessions are "live" (visible in web UI)
- `CallbackRegistry` - stores all callback functions for session operations
- `WebSocketMessageHandler` - handles incoming WebSocket messages
- `BroadcastService` - sends outgoing messages to connected clients
- `ApiRoutes`, `StaticRoutes`, `WsRoute` - route handlers

Lifecycle: `constructor()` initializes all components, `start()` registers middleware/routes and listens on port (0 = OS-assigned), `stop()` cleans up.

### Routes

**Static Routes** (`routes/staticRoutes.ts`):

- `TUNNEL_PROBE_PATH` - Answers the tunnel monitor (204)
- `/$TOKEN/manifest.json`, `/$TOKEN/sw.js` - PWA files (cached after first read)
- `/$TOKEN`, `/$TOKEN/` - Dashboard SPA
- `/$TOKEN/session/:sessionId` - Session view SPA (injects config script with token, session ID, tab ID)

**API Routes** (`routes/apiRoutes.ts`):

| Method | Path                         | Purpose                                                   | Rate Limit |
| ------ | ---------------------------- | --------------------------------------------------------- | ---------- |
| GET    | `/api/sessions`              | List all sessions with live info                          | 100/min    |
| GET    | `/api/session/:id`           | Session detail (optional `?tabId=`)                       | 100/min    |
| POST   | `/api/session/:id/send`      | Send command to session                                   | 30/min     |
| GET    | `/api/theme`                 | Current theme                                             | 100/min    |
| POST   | `/api/session/:id/interrupt` | Interrupt session                                         | 30/min     |
| GET    | `/api/history`               | History entries (optional `?projectPath=`, `?sessionId=`) | 100/min    |

All API responses include `timestamp` field. Sessions are enriched with `isLive`, `liveEnabledAt`, and live `agentSessionId`.

**WebSocket Route** (`routes/wsRoute.ts`):

- Path: `/$TOKEN/ws` (optional `?sessionId=` for session subscription)
- On connect: sends `connected`, `sessions_list`, `theme`, `custom_commands`, and all active `autorun_state` messages
- Incoming messages delegated to `WebSocketMessageHandler`

### WebSocket Message Types

Handled by `WebSocketMessageHandler` (`handlers/messageHandlers.ts`):

| Message Type      | Purpose                                                  |
| ----------------- | -------------------------------------------------------- |
| `ping`            | Health check, responds with `pong`                       |
| `subscribe`       | Subscribe to session updates                             |
| `send_command`    | Execute AI or terminal command (validates session state) |
| `switch_mode`     | Switch between AI and terminal mode                      |
| `select_session`  | Select session in desktop (auto-subscribes client)       |
| `get_sessions`    | Request updated sessions list                            |
| `select_tab`      | Select a tab within a session                            |
| `new_tab`         | Create a new tab                                         |
| `close_tab`       | Close a tab                                              |
| `rename_tab`      | Rename a tab                                             |
| `star_tab`        | Star/unstar a tab                                        |
| `reorder_tab`     | Move a tab to a new position                             |
| `toggle_bookmark` | Toggle bookmark state on a session                       |

Command validation: checks session exists and is not busy before executing. Uses client's `inputMode` over server state to avoid sync issues.

### Broadcast Service (`services/broadcastService.ts`)

Sends messages to connected WebSocket clients:

- `broadcastToAll(message)` - sends to every connected client
- `broadcastToSession(sessionId, message)` - sends to clients subscribed to that session (or unsubscribed clients watching everything)

Broadcast message types: `session_live`, `session_offline`, `session_state_change`, `session_added`, `session_removed`, `sessions_list`, `active_session_changed`, `tabs_changed`, `theme`, `custom_commands`, `autorun_state`, `user_input`, `session_output`, `tool_event`, `thinking_chunk`

`tool_event` and `thinking_chunk` go only to clients subscribed to that agent. `thinking_chunk` carries `{ sessionId, tabId, data, answer? }`, batched like the `process:thinking-chunk` IPC event; `answer: true` marks partial answer text, which arrives again in full as `session_output`.

### Live Session Manager (`managers/LiveSessionManager.ts`)

Tracks which sessions are visible in the web interface:

- `setSessionLive(sessionId, agentSessionId)` - marks session as live, broadcasts
- `setSessionOffline(sessionId)` - marks offline, cleans up AutoRun state, broadcasts
- Also manages AutoRun state per session for batch processing progress

### Callback Registry (`managers/CallbackRegistry.ts`)

Centralizes all web-server callback types. Core categories include: session/tab operations (`getSessions`, `getSessionDetail`, `writeToSession`, `executeCommand`, `interruptSession`, `switchMode`, `selectSession`, `selectTab`, `newTab`, `closeTab`, `renameTab`, `starTab`, `reorderTab`, `toggleBookmark`, `renameSession`), UI/config (`getTheme`, `getCustomCommands`, `getSettings`, `setSetting`), history/autorun (`getHistory`, `getAutoRunDocs`, `getAutoRunDocContent`), groups/group chat (`getGroups`, `renameGroup`, `getGroupChats`, `startGroupChat`, `getGroupChatState`), git (`getGitStatus`, `getGitDiff`), and cue/usage (`getCueSubscriptions`, `toggleCueSubscription`, `getCueActivity`, `getUsageDashboard`, `getAchievements`).

### Web Server Factory (`web-server-factory.ts` + `callbacks/`)

`web-server-factory.ts` is a thin orchestrator: it resolves the port (custom or random), resolves the security token (persistent or ephemeral), constructs the `WebServer`, and calls one `registerXCallbacks(server, deps)` per domain to wire up all `server.setXCallback(...)` registrations. It also owns the exported `WebServerFactoryDependencies` interface, which every domain module's `deps` parameter is a `Pick<...>` of.

The actual callback implementations live one directory down, in `web-server/callbacks/`, one file per domain (`sessionCallbacks.ts`, `terminalCallbacks.ts`, `tabCallbacks.ts`, `gitCallbacks.ts`, `cadenzaMovementCallbacks.ts`, `settingsCallbacks.ts`, `marketplaceCallbacks.ts`, etc. - 23 files in total). Each exports `registerXCallbacks(server: WebServer, deps: Pick<WebServerFactoryDependencies, ...>): void`. The `*Callbacks.ts` suffix is deliberate: `handlers/messageHandlers/` has same-named files (`sessions.ts`, `git.ts`, `cadenza.ts`) for a completely different `(ctx, client, message)` dispatch pattern, and the suffix keeps the two from being confused.

Two cross-domain details worth knowing before touching this code:

- `callbacks/remoteRequest.ts` holds the shared main-to-renderer round trip: `requestFromRenderer()` for one request, and `createRendererBridge()` / `createBridgeCallbacks()`, which most callback modules (`autoRunControlCallbacks.ts`, `playbookCallbacks.ts`, `tabCallbacks.ts`, ...) build their requests on.
- `cadenzaMovementCallbacks.ts` owns the only genuine cross-callback mutable state in the module: a `pendingMovementRendererOperation` promise chain that serializes movement updates against designer inspections so a renderer HTML update can't land mid-inspection. It's declared inside `registerCadenzaMovementCallbacks`'s function scope (one instance per `createWebServer()` call), not at module top level.

All callback bodies still forward to the renderer via `mainWindow.webContents.send()` (or the request/reply variant, `requestFromRenderer()`) guarded by `isWebContentsAvailable()`, so forwarding stays safe even while the renderer window is closing.

### Types (`types.ts`)

Central type definitions for the entire web-server module:

- Session types: `SessionData`, `SessionDetail`, `SessionBroadcastData`
- UI types: `AITabData`, `LiveSessionInfo`, `CustomAICommand`, `AutoRunState`
- Client types: `WebClient`, `WebClientMessage`
- Callback type aliases for all web server operations (see `CallbackRegistry.ts` for the full list)
- Usage and response types: `SessionUsageStats`, `LastResponsePreview`
