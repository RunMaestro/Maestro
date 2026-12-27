<!-- Verified 2026-04-10 against origin/rc (06e5a2eb3) -->

# Main Process Lifecycle

This guide documents the Electron main process lifecycle in Maestro: startup sequence, window management, store initialization, auto-updater, power management, WakaTime integration, history manager, IPC handler registration, and shutdown sequence.

## Startup Sequence

The entry point is `src/main/index.ts`. Startup proceeds in distinct phases:

### Phase 1: Pre-Ready (Before `app.whenReady()`)

These operations run at module load time, before Electron's `app` is ready.

#### 1. Data Directory Configuration

Must happen before any `Store` initialization:

```typescript
// Production data path captured first
const productionDataPath = app.getPath('userData');

// Demo mode: use separate data directory
if (DEMO_MODE) {
	app.setPath('userData', DEMO_DATA_PATH);
}

// Development mode: use isolated directory (unless USE_PROD_DATA=1)
if (isDevelopment && !DEMO_MODE && !process.env.USE_PROD_DATA) {
	app.setPath('userData', path.join(app.getPath('userData'), '..', 'maestro-dev'));
}
```

#### 2. Store Initialization

```typescript
const { syncPath, bootstrapStore } = initializeStores({ productionDataPath });
```

The `initializeStores()` function from `src/main/stores/instances.ts` creates all `electron-store` instances. See the Settings Store section below for details.

#### 3. Early Settings

Read before Sentry init for crash reporting and GPU configuration:

```typescript
const { crashReportingEnabled, disableGpuAcceleration, useNativeTitleBar, autoHideMenuBar } =
	getEarlySettings(syncPath);
```

#### 4. GPU Acceleration

Disabled before `app.ready` if user opted out or running in WSL:

```typescript
if (disableGpuAcceleration) {
	app.disableHardwareAcceleration();
}
```

#### 5. Installation ID

Generated once on first run (UUID), stored in settings, used for Sentry error correlation:

```typescript
let installationId = store.get('installationId');
if (!installationId) {
	installationId = crypto.randomUUID();
	store.set('installationId', installationId);
}
```

#### 6. WakaTime Manager Initialization

```typescript
const wakatimeManager = new WakaTimeManager(store);
if (store.get('wakatimeEnabled', false)) {
	wakatimeManager.ensureCliInstalled();
}
```

#### 7. Sentry Initialization

Dynamic import to avoid module-load-time access to `electron.app`. Only enabled in production, with crash reporting enabled, **and only when the build carries a DSN**:

```typescript
const buildProvenance = getBuildProvenance(); // src/main/utils/build-provenance.ts
if (crashReportingEnabled && !isDevelopment && buildProvenance.sentryDsn) {
	import('@sentry/electron/main').then(({ init, setTag, IPCMode }) => {
		init({ dsn: buildProvenance.sentryDsn, ipcMode: IPCMode.Classic, ... });
		setTag('installationId', installationId);
		setTag('channel', version.includes('-RC') ? 'rc' : 'stable');
		setTag('build', buildProvenance.official ? 'official' : 'unofficial');
	});
}
```

**The DSN is not in source, and must not be put back.** It is injected at package
time from the `MAESTRO_SENTRY_DSN` repository secret and written to
`dist/build-provenance.json` by `scripts/write-build-provenance.mjs`. A build from
source has no DSN, so Sentry is never initialized and the build reports nowhere.

This exists because the DSN used to be a literal here, so every fork inherited it.
Four separate forks were found reporting into `smash-labs/maestro` at the same time
and one produced 655 events in three hours from a retry loop in code that does not
exist upstream, firing error-volume alerts on somebody else's bug. It also meant fork
users' stack traces and installation IDs went to a project they never chose.
Filtering by release was rejected: two of the four forks reuse real Maestro version
numbers. Full rationale in `src/shared/buildProvenance.ts`.

The renderer mirrors the gate with the Vite-injected `__CRASH_REPORTING_BUILD__`
constant (`vite.config.mts`). Renderer events travel to Sentry through the main
process over Classic IPC, so an un-provisioned build already has nowhere to send
them; the flag makes that explicit rather than relying on the IPC channel's absence.

To report to your own Sentry project (a fork, or local debugging), set
`MAESTRO_SENTRY_DSN` before `npm run build`. Those builds are tagged
`build: unofficial`.

Renderer source maps: the release workflow builds the renderer with
`MAESTRO_RENDERER_SOURCEMAPS=1` (hidden maps, no `sourceMappingURL` in the bundle),
runs `sentry-cli sourcemaps inject` + `upload` against `dist/renderer` when the
`SENTRY_AUTH_TOKEN` secret is present (release = the tag version, url prefix
`app://app/`), then deletes every `.map` before packaging. The token needs the
`project:releases` scope. Without it the step skips and renderer frames stay minified.
The `vendor-xterm` chunk is the one exception: `skip-xterm-minify` swaps in the
unminified code after the map is built, so it drops that chunk's map rather than upload
one that points at the wrong lines.

Also starts Sentry memory monitoring for crash diagnostics with breadcrumbs every
60 seconds and a warning above 1024 MB of main-process heap.

#### 8. Convenience Store References

```typescript
const sessionsStore = getSessionsStore();
const groupsStore = getGroupsStore();
const agentConfigsStore = getAgentConfigsStore();
const windowStateStore = getWindowStateStore();
// ... etc
```

#### 9. Factory Creation

- `safeSend` - Safe IPC send wrapper with window availability check
- `cliWatcher` - CLI activity file watcher
- `windowManager` - Window creation and configuration
- `createWebServer` - Web server factory

#### 10. Global Error Handlers

```typescript
setupGlobalErrorHandlers();
```

Sets up `process.on('uncaughtException')` and `process.on('unhandledRejection')` handlers that log errors without crashing the process.

#### 11. Quit Handler Setup

```typescript
const quitHandler = createQuitHandler({ ... });
quitHandler.setup();
```

Intercepts `before-quit` to check for busy agents and run cleanup.

#### 12. Local main-process diagnostics on macOS

Launch a build with `MAESTRO_MAIN_RUNTIME_DIAGNOSTICS=1` to write local runtime
samples after acquiring the profile's single-instance lock. This opt-in works
independently of file logging and Sentry. Under the resolved `userData`
directory, `main-runtime-diagnostics/current.json` holds the latest 20 samples
at a 15-second cadence. Each sample contains UTC time, uptime, main V8 heap
usage and limit, process RSS, and aggregate work counts. The snapshot header
contains the Maestro and Electron versions and the main-process PID.

On the next opted-in launch, the last complete snapshot is moved to
`main-runtime-diagnostics/previous.json`. Use the PID and timestamps to match
it to the incident before another opted-in launch replaces it. The snapshot is
also written during normal runs. A fast allocation spike or a blocked event
loop can leave the last sample behind the state at the time of exit.

### Phase 2: App Ready (`app.whenReady()`)

#### 1. Logger Configuration

```typescript
const logLevel = store.get('logLevel', 'info');
logger.setLogLevel(logLevel);
const maxLogBuffer = store.get('maxLogBuffer', MAX_ENTRIES_PER_SESSION);
logger.setMaxLogBuffer(maxLogBuffer);
```

#### 2. WSL Check

```typescript
checkWslEnvironment(process.cwd());
```

#### 3. Core Services Initialization

```typescript
processManager = new ProcessManager();
agentDetector = new AgentDetector();
```

Custom agent paths are loaded from the agent configs store and applied to the detector.

#### 4. History Manager Initialization

```typescript
const historyManager = getHistoryManager();
await historyManager.initialize();
historyManager.startWatching((sessionId) => { ... });
```

Creates the `history/` directory, migrates from legacy format if needed, and starts watching for external changes (CLI playbook runs).

#### 5. Stats Database Initialization

```typescript
initializeStatsDB();
```

Creates or opens `stats.db`, runs migrations, creates daily backup, schedules weekly VACUUM.

#### 6. IPC Handler Registration

```typescript
setupIpcHandlers();
```

Registers all IPC handlers (see section below).

#### 7. Process Event Listeners

```typescript
setupProcessListeners();
```

Wires up process output streaming, group chat routing, power management, usage tracking, and WakaTime heartbeats.

#### 8. Application Menu

- **macOS**: Custom menu to prevent native tab-switching shortcuts from intercepting keyboard events
- **Windows/Linux**: Menu hidden entirely (Maestro uses its own UI)

#### 9. Window Creation

```typescript
createWindow();
```

#### 10. CLI Activity Watcher

```typescript
cliWatcher.start();
```

Watches the `cli-activity.json` file for CLI playbook activity.

#### 11. Power Monitor

Listens for system resume after sleep/suspend and notifies the renderer:

```typescript
powerMonitor.on('resume', () => {
	mainWindow.webContents.send('app:systemResume');
});
```

The same handler calls `gpuWakeRecovery.onResume()` from `src/main/app-lifecycle/gpu-wake-recovery.ts`. On macOS 27 with Electron 41 the GPU process can wake up mute: it keeps running but delivers no frames, so the window shows only its background color while the renderer keeps working (reproduced 2026-10-14; a quit confirmation drawn into such a window looked like a hang). After each wake the module waits 1500 ms, captures the whole primary window with a 2000 ms timeout (the whole window, because a corner can be legitimately flat under a collapsed Left Bar or a full-window overlay), and restarts the GPU process (via `app.getAppMetrics()` and `process.kill`) only when the capture times out, errors, or comes back as one flat color. Renderer state survives the restart; no page reload is involved. `recoverNow()` runs the same probe on demand. A display that sleeps and wakes while the system stays up mutes the GPU process the same way without firing `resume`, so `src/main/index.ts` also subscribes to `NSWorkspaceScreensDidWakeNotification` (macOS only) and calls `gpuWakeRecovery.onDisplayWake()`, which schedules the same probe; a system wake that fires both collapses into one probe. Two guards bound it: the probe waits until a person is at the machine (`powerMonitor.getSystemIdleState()` is neither `locked` nor `idle`; `suspend` calls `gpuWakeRecovery.onSuspend()` to cancel the wait), and restarts are budgeted to `MAX_RESTARTS_PER_WINDOW` per `RESTART_WINDOW_MS`. Both exist because on 2026-12-01 a closed lid produced six short wakes in 13 minutes, each killed the GPU process, and Chromium exited the app on the sixth (`GPU process isn't usable. Goodbye.`).

## Window Management

Handled by `src/main/app-lifecycle/window-manager.ts`.

### Window Creation

The `createWindowManager()` factory returns a `WindowManager` with a `createWindow()` method that:

1. Restores saved window state (position, size, maximized/fullscreen) from the window state store
2. Creates a `BrowserWindow` with:
   - Minimum size: 1000x600
   - Background color: `#0b0b0d`
   - Title bar: hidden inset (macOS) or custom (unless native title bar enabled)
   - Auto-hide menu bar (if configured)
   - Security: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
3. Restores maximized/fullscreen state
4. Saves window state on close (position, size, maximized, fullscreen)
5. Loads content:
   - **Development**: Dev server URL (`http://localhost:{port}`), installs React DevTools
   - **Production**: Loads renderer HTML file from disk

### Security Hardening

- **Window open handler**: All popup/new-window requests are denied
- **Navigation restriction**: Only allows dev server (development) or app file:// URLs (production)
- **Permission handler**: Denies all browser permissions except clipboard access

### Crash Detection

The window manager sets up multiple crash detection handlers:

| Event                       | Action                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `render-process-gone`       | Logs; reports to Sentry unless the renderer was `killed` or exited cleanly; reloads it after 1 s unless it exited cleanly or the app is quitting. Bounded per window: at most 3 reloads in 60 s, exits during a pending reload share it, then it stops reloading and reports the crash loop to Sentry once |
| `unresponsive`              | Warns, reports to Sentry with memory usage                                                                                                                                                                                                                                                                 |
| `responsive`                | Logs recovery                                                                                                                                                                                                                                                                                              |
| `crashed`                   | Logs, reports to Sentry                                                                                                                                                                                                                                                                                    |
| `did-fail-load`             | Logs, reports to Sentry (ignores aborted loads)                                                                                                                                                                                                                                                            |
| `preload-error`             | Logs, reports to Sentry as fatal                                                                                                                                                                                                                                                                           |
| `console-message` (level 3) | Forwards renderer errors to main process logger; reports critical errors to Sentry                                                                                                                                                                                                                         |

### Auto-Updater Initialization

- **Production**: `initAutoUpdater(mainWindow)` is called after window creation
- **Development**: Stub IPC handlers are registered that return helpful error messages

## Settings Store

### Store Types

All store types are defined in `src/main/stores/types.ts`:

#### `BootstrapSettings`

Local-only store that determines the sync path:

```typescript
interface BootstrapSettings {
	customSyncPath?: string;
	iCloudSyncEnabled?: boolean; // Legacy
}
```

#### `MaestroSettings`

Main settings store with many configuration options:

```typescript
interface MaestroSettings {
	activeThemeId: string;
	shortcuts: Record<string, any>;
	fontSize: number;
	fontFamily: string;
	customFonts: string[];
	logLevel: 'debug' | 'info' | 'warn' | 'error';
	defaultShell: string;
	webAuthEnabled: boolean;
	webAuthToken: string | null;
	persistentWebLink: boolean;
	webInterfaceUseCustomPort: boolean;
	webInterfaceCustomPort: number;
	sshRemotes: SshRemoteConfig[];
	defaultSshRemoteId: string | null;
	sshRemoteIgnorePatterns: string[];
	sshRemoteHonorGitignore: boolean;
	installationId: string | null;
	wakatimeEnabled: boolean;
	wakatimeApiKey: string;
	wakatimeDetailedTracking: boolean;
	totalActiveTimeMs: number;
	[key: string]: any; // Dynamic settings
}
```

#### Other Stores

| Store                      | Type                                                 | Purpose                                        |
| -------------------------- | ---------------------------------------------------- | ---------------------------------------------- |
| `SessionsData`             | `{ sessions: StoredSession[] }`                      | Active agent sessions                          |
| `GroupsData`               | `{ groups: Group[] }`                                | Session groups                                 |
| `AgentConfigsData`         | `{ configs: Record<string, AgentConfig> }`           | Per-agent custom paths, args, env vars, models |
| `WindowState`              | `{ x, y, width, height, isMaximized, isFullScreen }` | Window geometry persistence                    |
| `ClaudeSessionOriginsData` | Session origin tracking for Claude Code              | Session names, stars, custom origins           |
| `AgentSessionOriginsData`  | Session origin tracking for all agents               | Generic agent session origins                  |

### Store Module Organization

```text
src/main/stores/
  index.ts         # Public API barrel
  types.ts         # Type definitions
  defaults.ts      # Default values for all stores
  instances.ts     # Store instance creation and initialization
  getters.ts       # Public getter functions
  utils.ts         # Utility functions (getCustomSyncPath, getEarlySettings)
  write-tracker.ts # Stamps the app's own store writes (see below)
```

`initializeStores()` must be called before any store getter. The `app.setPath('userData', ...)` calls must happen before initialization.

### External Settings Changes vs Our Own Writes

`src/main/app-lifecycle/settings-watcher.ts` runs `fs.watch()` over `maestro-settings.json` and `maestro-agent-configs.json` so edits from outside the app (maestro-cli, a text editor, a sync daemon) reach the renderer as a `settings:externalChange` IPC event, which triggers `loadAllSettings()`.

The app's own writes fire that same watcher, and echoing them back is actively harmful: `loadAllSettings()` is several IPC round trips long, so reapplying the on-disk snapshot lands on top of whatever the user typed meanwhile. Text settings save on every keystroke (the Conductor Profile textarea is the worst case), so the reload dropped characters and snapped the caret to the end of the field.

Three pieces keep that from happening. Change any one of them and the keystroke-loss bug comes back:

1. **`src/main/stores/write-tracker.ts`** - `trackStoreWrites(store, fileName)` wraps the `set` / `delete` / `clear` / `reset` methods of a store instance so every mutation stamps a timestamp. It is applied in `instances.ts` at construction, so new write call sites are covered without touching them. The watcher drops any change that lands within `INTERNAL_WRITE_SHADOW_MS` (500ms) of a stamp, checked at event time rather than after the debounce so continuous typing stays suppressed.
2. **`notifyPeerWindows()` in `src/main/ipc/handlers/persistence.ts`** - because the watcher now stays quiet for our own writes, `settings:set` explicitly forwards `settings:externalChange` to every window _except_ the one that wrote. Multi-window sync would otherwise break.
3. **The in-flight guard in `loadAllSettings()` (`src/renderer/stores/settingsStore.ts`)** - a reload snapshots the store before its awaited reads and drops any key the user changed while they were in flight. Those edits already persisted themselves, so the in-memory value is newer. Skipped on the initial hydration, where the store still holds defaults and every disk value must land.

## Auto-Updater

Defined in `src/main/auto-updater.ts`.

Uses `electron-updater` with lazy initialization (deferred `require()`) to avoid module-load-time access to `electron.app`.

### Configuration

```typescript
autoUpdater.autoDownload = false; // User must initiate download
autoUpdater.autoInstallOnAppQuit = true; // Install on next quit
autoUpdater.allowPrerelease = false; // Stable channel only
```

### Update Flow

1. `initAutoUpdater(window)` is called from window manager (production only)
2. Event handlers are registered for `update-available`, `update-not-available`, `download-progress`, `update-downloaded`, `error`
3. Status changes are sent to renderer via `updates:status` IPC event
4. Renderer triggers actions via the `window.maestro.updates` API (see `src/main/preload/system.ts:createUpdatesApi`). The exposed IPC channels are:
   - `updates:check` - Trigger a manual GitHub-API version check (registered in `src/main/ipc/handlers/system.ts`)
   - `updates:download` - Start downloading the available update
   - `updates:install` - Install and restart
   - `updates:getStatus` - Get current `UpdateStatus`
   - `updates:setAllowPrerelease` - Toggle beta channel opt-in
   - `updates:checkAutoUpdater` - Invoke `electron-updater` directly (registered separately in `src/main/auto-updater.ts`, distinct from the manual GitHub-API path)

### Status States

```typescript
type UpdateStatus = {
	status:
		| 'idle'
		| 'checking'
		| 'available'
		| 'not-available'
		| 'downloading'
		| 'downloaded'
		| 'error';
	info?: UpdateInfo;
	progress?: ProgressInfo;
	error?: string;
};
```

## Power Management

Defined in `src/main/power-manager.ts`.

Uses Electron's `powerSaveBlocker` API to prevent system sleep during active AI work.

### Architecture

The `PowerManager` class uses reference counting:

- Each busy agent session adds a reason (e.g., `session:{sessionId}`)
- Each Auto Run adds a reason (e.g., `autorun:{identifier}`)
- Group chats add a reason (e.g., `groupchat:{groupChatId}`)
- Sleep is blocked only when the feature is enabled AND there are active reasons
- When the last reason is removed, the blocker is released

### Key Methods

| Method                      | Purpose                                            |
| --------------------------- | -------------------------------------------------- |
| `setEnabled(enabled)`       | Enable/disable the feature (user preference)       |
| `addBlockReason(reason)`    | Add a reason for blocking sleep                    |
| `removeBlockReason(reason)` | Remove a reason                                    |
| `getStatus()`               | Returns `{ enabled, blocking, reasons, platform }` |

### Platform Support

| Platform | Implementation                                          |
| -------- | ------------------------------------------------------- |
| macOS    | `IOPMAssertionCreateWithName` (like `caffeinate`)       |
| Windows  | `SetThreadExecutionState`                               |
| Linux    | Varies by DE (D-Bus or X11). Works on GNOME, KDE, XFCE. |

The `powerManager` singleton is exported and used across the codebase. It is wired into process listeners to automatically add/remove block reasons when agent sessions become busy/idle.

## WakaTime Integration

Defined in `src/main/wakatime-manager.ts`.

### Detection and Installation

1. Checks for `wakatime-cli` on the user's PATH
2. If not found, automatically downloads from GitHub releases to `~/.wakatime/`
3. Checks for CLI updates once per day

### Heartbeat Mechanism

- Triggered by `data`, `thinking-chunk`, and `query-complete` process events (see `wakatime-listener.ts`)
- Debounced per session in `WakaTimeManager`: maximum 1 heartbeat per 2 minutes (`HEARTBEAT_DEBOUNCE_MS`, matches WakaTime's deduplication window)
- Sends heartbeats with:
  - Project name (derived from session working directory)
  - Language (mapped from file extension via `EXTENSION_LANGUAGE_MAP`)
  - Editor: `Maestro`
  - Plugin: `maestro-wakatime`

### Settings

| Setting                    | Default | Purpose                             |
| -------------------------- | ------- | ----------------------------------- |
| `wakatimeEnabled`          | `false` | Enable/disable WakaTime integration |
| `wakatimeApiKey`           | `""`    | WakaTime API key                    |
| `wakatimeDetailedTracking` | `false` | Track individual file activity      |

### IPC Handlers

Registered in `src/main/ipc/handlers/wakatime.ts`:

| Handler                   | Purpose                            |
| ------------------------- | ---------------------------------- |
| `wakatime:checkCli`       | Check if wakatime-cli is available |
| `wakatime:validateApiKey` | Validate a WakaTime API key        |

### Process Listener

`setupWakaTimeListener()` in `src/main/process-listeners/wakatime-listener.ts` subscribes to the process manager's `data`, `thinking-chunk`, `tool-execution`, `usage`, `query-complete`, and `exit` events, sending heartbeats and flushing file-level activity through the WakaTime manager.

## History Manager

Defined in `src/main/history-manager.ts`.

### Per-Session Storage

The history manager uses per-session JSON files instead of a single global file:

```text
{userData}/history/
  {sessionId}.json    # Per-session history file
```

Each file contains a `HistoryFileData` object with version info and an array of `HistoryEntry` records.

### Benefits Over Legacy Format

- Higher limits: a per-session cap set by the `maxLogBuffer` setting (default 10,000, up from 1,000 global)
- Context passing: History files can be passed directly to AI agents via `{{AGENT_HISTORY_PATH}}`
- Better isolation: Sessions don't pollute each other's history
- Simpler queries: No filtering needed when reading a session's history

### Migration

On first run after upgrade, the manager:

1. Checks for `history-migrated.json` marker
2. If not migrated, reads legacy `maestro-history.json`
3. Splits entries by session ID into per-session files
4. Writes migration marker

### File Watching

`startWatching()` uses `fs.watch()` on the history directory to detect external changes (from CLI playbook runs). When a file changes, it notifies the renderer via `history:externalChange` IPC event.

### Singleton

```typescript
const historyManager = getHistoryManager();
```

## Turn Attribution (Web Login)

With Web Login on, every turn a browser sends is attributed to the account that
sent it: `HistoryEntry.userName` / `userDisplayName` drive the History row's
sender pill and its filter, and `query_events.user_name` carries the same answer
into the stats database.

The account is only ever in scope at SPAWN. A bridge call from a logged-in
browser runs inside an AsyncLocalStorage context (`getActingUser()` in
`src/main/web-server/auth/acting-user.ts`), but the one-shot effects of a turn -
the `history:add` entry and the `stats:record-query` row - are written LATER, by
the desktop renderer's exit listener, which owns them for every client. By then
there is no acting user anywhere: reading `getActingUser()` at write time always
answers `undefined`, so a turn sent from a phone would be recorded as if it had
been typed at the keyboard.

So `process:spawn` calls `noteTurnActor(agentId, tabId, getActingUser())`
(`src/main/web-server/auth/turn-attribution.ts`) and the two write handlers look
the answer back up with `resolveTurnActor(agentId, tabId)`. One entry per tab,
overwritten by the next spawn - a tab runs one turn at a time. A DESKTOP spawn
passes `undefined`, which CLEARS the entry, so a phone's earlier turn is never
credited to a later one typed at the keyboard, and closing an agent drops every
entry it owned (`forgetAgentActors`, called from `sessions:setMany`).

The spawn also stamps `MAESTRO_QUERY_USER` into the agent's environment
(`QUERY_USER_ENV_VAR`), at the same injection point as the caller-identity vars
and for the same reason: it has to reach both the local and the SSH env merges.
Terminal tabs are excluded - a shell the user drives is not an agent turn.

## IPC Handler Registration

All IPC handlers are registered in `setupIpcHandlers()` within `src/main/ipc/bootstrap/index.ts`, called once from `src/main/index.ts`'s `app.whenReady()` with a deps object of getter closures over its module-level state. Each handler module is a self-contained file in `src/main/ipc/handlers/`:

| Registration Call                 | Handler Module      | Dependencies                                                         |
| --------------------------------- | ------------------- | -------------------------------------------------------------------- |
| `registerWebHandlers()`           | `web.ts`            | Web server factory, settings store                                   |
| `registerGitHandlers()`           | `git.ts`            | Settings store                                                       |
| `registerAutorunHandlers()`       | `autorun.ts`        | Main window, app, settings store                                     |
| `registerPlaybooksHandlers()`     | `playbooks.ts`      | Main window, app                                                     |
| `registerHistoryHandlers()`       | `history.ts`        | (uses HistoryManager singleton)                                      |
| `registerDirectorNotesHandlers()` | `director-notes.ts` | Process manager, agent detector, agent configs                       |
| `registerCueHandlers()`           | `cue.ts`            | Cue engine                                                           |
| `registerAgentsHandlers()`        | `agents.ts`         | Agent detector, agent configs, settings                              |
| `registerProcessHandlers()`       | `process.ts`        | Process manager, agent detector, agent configs, settings, sessions   |
| `registerPersistenceHandlers()`   | `persistence.ts`    | Settings, sessions, groups stores, web server                        |
| `registerSystemHandlers()`        | `system.ts`         | Main window, app, settings, tunnel, web server, bootstrap            |
| `registerClaudeHandlers()`        | `claude.ts`         | Claude session origins store, main window                            |
| `registerAgentSessionsHandlers()` | `agentSessions.ts`  | Main window, agent session origins                                   |
| `registerGroupChatHandlers()`     | `groupChat.ts`      | Main window, process manager, agent detector, env vars, agent config |
| `registerDebugHandlers()`         | `debug.ts`          | Main window, agent detector, process manager, web server, stores     |
| `registerSpeckitHandlers()`       | `speckit.ts`        | (none)                                                               |
| `registerOpenSpecHandlers()`      | `openspec.ts`       | (none)                                                               |
| `registerBmadHandlers()`          | `bmad.ts`           | (none)                                                               |
| `registerContextHandlers()`       | `context.ts`        | Main window, process manager, agent detector, agent configs          |
| `registerMarketplaceHandlers()`   | `marketplace.ts`    | App, settings store                                                  |
| `registerStatsHandlers()`         | `stats.ts`          | Main window, settings store                                          |
| `registerDocumentGraphHandlers()` | `documentGraph.ts`  | Main window, app                                                     |
| `registerSshRemoteHandlers()`     | `ssh-remote.ts`     | Settings store                                                       |
| `registerFilesystemHandlers()`    | `filesystem.ts`     | (none)                                                               |
| `registerAgentErrorHandlers()`    | `agent-error.ts`    | (none)                                                               |
| `registerNotificationsHandlers()` | `notifications.ts`  | Main window                                                          |
| `registerAttachmentsHandlers()`   | `attachments.ts`    | App                                                                  |
| `registerLeaderboardHandlers()`   | `leaderboard.ts`    | App, settings store                                                  |
| `registerSymphonyHandlers()`      | `symphony/`         | App, main window, sessions store                                     |
| `registerTabNamingHandlers()`     | `tabNaming.ts`      | Process manager, agent detector, agent configs, settings             |
| `registerWakatimeHandlers()`      | `wakatime.ts`       | WakaTime manager                                                     |
| `registerFeedbackHandlers()`      | `feedback.ts`       | Process manager, agent detector, web server, settings, stores        |

After handler registration, additional callbacks are set for the group chat router:

- `setGetSessionsCallback()` - Session lookup for auto-add `@mentions`
- `setGetCustomEnvVarsCallback()` - Per-agent env vars
- `setGetAgentConfigCallback()` - Per-agent config values
- `setSshStore()` - SSH store adapter for remote execution
- `setGetCustomShellPathCallback()` - Windows shell preference

Logger event forwarding is also set up to stream logs to the renderer.

## Process Listeners

Set up in `wireProcessListeners()` (`src/main/process-listeners-wiring/index.ts`), called once from `src/main/index.ts`'s `app.whenReady()`, delegating to `src/main/process-listeners/index.ts`:

The process manager emits events for:

- **Process output streaming**: Routes `process:data` events to the renderer and web server
- **Process exit**: Handles group chat participant/moderator completion
- **Group chat routing**: Moderator and agent response handling
- **Power management**: Adds/removes sleep block reasons for busy sessions
- **Usage tracking**: Context token calculation, stats recording
- **WakaTime**: Heartbeat on `query-complete`

## Shutdown Sequence

Managed by `src/main/app-lifecycle/quit-handler.ts`.

### Quit Flow

1. User attempts to quit (Cmd+Q, menu)
2. `before-quit` event fires
3. If not yet confirmed, event is prevented
4. Renderer is asked to check for busy agents via `app:requestQuitConfirmation`
5. User confirms or cancels via `app:quitConfirmed` / `app:quitCancelled` IPC
6. On confirm, cleanup runs

Closing the main window takes the same path first: its `close` event calls `quitHandler.handleMainWindowClose()`, which prevents the close and asks the renderer, because the close ends every running agent (macOS kills them in `window-all-closed`; Windows and Linux quit). On confirm the handler closes only the window. A quit that arrives while a close is pending turns the pending request into a quit. The renderer skips the modal and confirms at once when the `confirmQuitWhileBusy` setting is off.

### Cleanup Operations

The `performCleanup()` function runs synchronously from `before-quit` (async operations are fire-and-forget):

1. **Take Sketch Book rooms offline** - `notifySketchRoomsQuitting()` pushes `sketch:presence {online:false}`; each window sends `bot.presence {online:false}` and closes its room sockets (`src/main/sketch/sketch-presence.ts`)
2. **Stop history manager watcher** - `historyManager.stopWatching()`
3. **Stop CLI activity watcher** - `cliWatcher.stop()`
4. **Clean up grooming sessions** - Kill any active context merge/transfer operations
5. **Kill all processes** - `processManager.killAll()`
6. **Stop tunnel** - `tunnelManager.stop()` (fire and forget)
7. **Stop web server** - `webServer.stop()` (fire and forget)
8. **Close stats database** - `closeStatsDB()` (synchronous)

Before cleanup, the quit also starts `flushPendingRemoteWrites` (`flushRemoteCopyWriteBack()`): it tries to send each change saved in an opened remote copy that has not reached the remote yet. Those writes go over SSH and cannot land synchronously, so the hard exit waits for them, at most `REMOTE_WRITE_FLUSH_MAX_MS` (5 s); a re-entrant `before-quit` is held behind the same wait. A Windows or Linux update install, which keeps the graceful teardown, is held the same way: `before-quit` is prevented until the writes settle (same bound), then `app.quit()` runs again and the `cleanupStarted` guard lets it through (the installer was already spawned by `quitAndInstall()` and only waits for the process to exit). A change can still stay unsent: a copy that stopped saving back (a conflict, the size cap, a failed watcher), a failed write, or the 5 s bound running out. When the bound runs out, the quit logs the copies whose change is not on the remote (`listPendingRemoteWrites`, `pendingRemoteCopyWrites()`): a save still waiting out its debounce or being sent, a copy whose last send failed, a copy whose save grew past the size cap, and a copy saved again after it stopped saving back. A copy stopped at a conflict and not saved since is not listed: its change was kept beside it and the user was told where. Sentry gets a message with the count only, and the hard exit waits for it to be sent, at most `REMOTE_WRITE_REPORT_MAX_MS` (1 s). Such a change stays in the copy on this computer, and the next Open of that file keeps it beside the fetched copy, even after a restart.

### Platform-Specific Quit Behavior

- **macOS**: `window-all-closed` does not quit the app (standard macOS behavior). App stays in dock.
- **Windows/Linux**: `window-all-closed` triggers `app.quit()`
- **Activate**: On macOS, clicking the dock icon with no windows creates a new window

## Key Source Files

| File                                          | Purpose                                                                                                                            |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `src/main/index.ts`                           | Entry point, startup sequence, IPC wiring                                                                                          |
| `src/main/app-lifecycle/index.ts`             | Lifecycle module barrel                                                                                                            |
| `src/main/app-lifecycle/window-manager.ts`    | BrowserWindow creation, crash detection, auto-updater init                                                                         |
| `src/main/app-lifecycle/quit-handler.ts`      | Quit confirmation flow and cleanup                                                                                                 |
| `src/main/app-lifecycle/error-handlers.ts`    | Global uncaught exception handlers                                                                                                 |
| `src/main/app-lifecycle/cli-watcher.ts`       | CLI activity file watcher                                                                                                          |
| `src/main/app-lifecycle/settings-watcher.ts`  | External settings-file change detection                                                                                            |
| `src/main/app-lifecycle/gpu-wake-recovery.ts` | Probe the window after sleep/wake and restart a GPU process that stopped painting (macOS)                                          |
| `src/main/stores/write-tracker.ts`            | Stamps the app's own store writes so the watcher skips them                                                                        |
| `src/main/stores/index.ts`                    | Store module barrel                                                                                                                |
| `src/main/stores/types.ts`                    | Store type definitions                                                                                                             |
| `src/main/stores/instances.ts`                | Store initialization                                                                                                               |
| `src/main/stores/getters.ts`                  | Store getter functions                                                                                                             |
| `src/main/stores/defaults.ts`                 | Store default values                                                                                                               |
| `src/main/stores/utils.ts`                    | Store utilities (early settings, custom sync path)                                                                                 |
| `src/main/auto-updater.ts`                    | electron-updater integration                                                                                                       |
| `src/main/power-manager.ts`                   | System sleep prevention                                                                                                            |
| `src/main/wakatime-manager.ts`                | WakaTime heartbeat integration                                                                                                     |
| `src/main/history-manager.ts`                 | Per-session history storage and migration                                                                                          |
| `src/main/pianola/pianola-lifecycle.ts`       | Constructs the Pianola supervisor + relearn scheduler; owns the CLI-mining and existing-rules-read pure helpers                    |
| `src/main/process-manager/`                   | Process spawning (PTY + child_process)                                                                                             |
| `src/main/process-listeners/`                 | Process event routing                                                                                                              |
| `src/main/process-listeners-wiring/index.ts`  | Builds the process-listener deps object from index.ts module state and wires WakaTime's listener                                   |
| `src/main/ipc/handlers/`                      | All IPC handler modules                                                                                                            |
| `src/main/ipc/bootstrap/index.ts`             | Single-entry orchestrator for all ~45 IPC handler registrations + inline group-chat/coworking/window-registry wiring               |
| `src/main/agents/agent-config-lookup.ts`      | Per-agent config/custom-env-var lookup, shared by IPC bootstrap and Cue construction                                               |
| `src/main/cadenza-bridge/index.ts`            | Routes cadenza payloads to the HUD window; registers the two module-eval-time `cadenza-hud:decision`/`cadenza:flash` IPC listeners |
| `src/main/plugin-host-view-bridge/index.ts`   | Concerto/plugin host-view forwarding gate + `PluginHostViewRegistry` construction                                                  |
| `src/main/utils/sentry.ts`                    | Sentry utilities and memory monitoring                                                                                             |
| `src/main/utils/logger.ts`                    | Structured logging                                                                                                                 |

## Electron Major-Bump Smoke Test

Use this checklist any time Electron jumps majors (it last did so for the 28 → 41 bump). Unit tests don't exercise the BrowserWindow / webContents / native-module surface where Electron API drift bites; this list does. Run on each target platform (macOS, Windows, Linux) before tagging an RC.

**Boot + window**

- [ ] App boots from `npm start` and the main window appears
- [ ] Native title bar / hidden-inset title bar renders correctly per setting
- [ ] Saved window state (size, position, maximized, fullscreen) is restored
- [ ] `Cmd/Ctrl+Q` quits cleanly; no zombie processes in `ps`/Task Manager

**AI Terminal (PTY native module)**

- [ ] Create a Claude Code agent in a non-trivial cwd, send a prompt, see streamed output
- [ ] Same on Codex, OpenCode, Factory Droid (whichever are configured)
- [ ] Resize the window mid-stream - output reflows without stalling
- [ ] Kill the agent mid-stream (`Ctrl+C`); next agent starts cleanly

**Command Terminal (PTY shell)**

- [ ] Open a Command Terminal, run a long-running TUI (`vim`, `htop`)
- [ ] DECRQM / cursor-mode escape sequences don't freeze the tab (xterm CSI parser regression)
- [ ] Switch tabs back and forth - no orphaned PTYs

**SSH remote spawning**

- [ ] If any agent is configured with an SSH remote, launch it and confirm streamed output reaches the renderer

**Native modules (rebuild gate)**

- [ ] `node-pty` loads (terminal works at all) - implies `electron-rebuild` succeeded
- [ ] `better-sqlite3` loads - open Usage Dashboard / stats; queries return without "module did not self-register" or NODE_MODULE_VERSION mismatch errors

**Auto-updater**

- [ ] On launch, no Sentry crash from `electron-updater` initialization
- [ ] `app.commandLine.appendSwitch` / channel detection still works

**Crash reporting (Sentry)**

- [ ] Trigger a deliberate uncaught error in dev (e.g. via DevTools console eval) and confirm Sentry receives it via `@sentry/electron/main`
- [ ] `'render-process-gone'` event still fires on a forced renderer crash (`Ctrl+Alt+I` + `process.crash()`) and triggers the auto-reload guard

**File / system dialogs**

- [ ] Open a folder via the project picker - folder selection dialog works
- [ ] Drop a file onto the renderer - dropped paths reach IPC

**Webview (browser tab)**

- [ ] Open the embedded browser tab, load `https://example.com`, navigate within
- [ ] Try to navigate to a `file://` or `javascript:` URL - blocked per the existing security guards

**Packaging**

- [ ] `npm run package:mac && npm run package:win && npm run package:linux` produce installers; the resulting `.dmg`, `.exe`, `.AppImage` each launch and reach the main window
- [ ] macOS: notarization passes (or is skipped per `notarize: false` in `package.json`)
- [ ] Windows: the "Verify Windows signatures" release step passes (Azure Artifact Signing, publisher "Pedram Amini") and SmartScreen does not block the installer

**Post-merge observation window (24-48h)**

- [ ] Watch Sentry for any new top-N renderer crash signature attributable to the new Electron major
- [ ] Watch for new `node-pty` / `better-sqlite3` loader errors in user logs (would indicate `electron-rebuild` shipped wrong artifacts in the packaged build)

## Commonly-reimplemented functions: main-process stores, persistence, and platform

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md).

#### Main process: stores, persistence, platform

- **Hosting untrusted content in an isolated `<webview>` guest:** `hardenIsolatedGuestSession()`, `hardenIsolatedGuestWebPreferences()`, `attachIsolatedGuestSecurity()`, `isolatedGuestDocument()` in `src/main/utils/isolated-guest.ts`; `isDetachedWebviewError()` in `src/renderer/utils/webviewErrors.ts`
- **Web permissions on a browser-tab session:** `hardenBrowserTabSession()`, `isBrowserTabPermissionGranted()` in `src/main/app-lifecycle/guest-webview-security.ts`
- **Whether a Coworking browser op skips the interaction gate and per-call approval:** `isUngatedBrowserOp(kind)`, `UNGATED_BROWSER_OP_KINDS` in `src/shared/coworkingBrowser.ts`
- **One log entry as one JSON line (`--log-format json`):** `formatJsonLogLine()`, `buildJsonLogLine()`, `JSON_LOG_ID_FIELDS` in `src/shared/jsonLogLine.ts`
- **Reading or writing `maestro-agent-configs.json` without Electron:** `readAgentConfigsStoreFile(dataDir)`, `writeAgentConfigsStoreFile()` in `src/main/stores/agent-configs-store-file.ts`
- **Reading or writing `maestro-sessions.json` without Electron:** `readSessionsStoreFile(dataDir)`, `writeSessionsStoreFile()` in `src/main/stores/sessions-store-file.ts`
- **What a bug report says about the app (version, commit, OS, architecture):** `getAppDiagnostics()` in `src/main/utils/app-diagnostics.ts`, `formatAppDiagnostics()` in `src/shared/appDiagnostics.ts`, `copyAppDiagnostics()` in `src/renderer/services/copyDiagnostics.ts`
- **Maestro's data directory, without Electron:** `resolveUserDataDir(options?)`, `assertUserDataDirExists(dir)` in `src/shared/userDataDir.ts`
- **Electron's userData directory from main code a worker thread also loads:** `getAppUserDataDir()` in `src/main/utils/app-user-data.ts`
- **Where the synced stores live (custom Storage Location):** `resolveSyncDir(userDataDir)`, `isValidSyncPath()`, `BOOTSTRAP_STORE_FILE` in `src/shared/syncPath.ts`; the CLI's `getSyncDir()`, `getSyncDirFallbackReason()` in `src/cli/services/storage.ts`
- **Deferred main-process store persistence:** `deferStoreWrites()` in `src/main/stores/deferred-writes.ts`, `flushPendingSessionWrites()` in `src/main/stores/instances.ts`
- **Serving conf `get()` without re-reading the file:** `cacheStoreReads()`, `readDotPath()` in `src/main/stores/cached-reads.ts`
- **Rewriting a large `{ key: [...] }` JSON store file:** `serializeWithMemoizedArray(data, memoKey)`, `encodeWithMemoizedArray(data, memoKey)`, `createMemoizedArrayEncoder(memoKey, { nestedKey })` in `src/shared/memoizedJsonSerialize.ts`
- **Keeping an agent's file-tree scan out of storage and off the wire:** `withoutFileTreeCache()`, `holdsFileTreeCache()`, `unloadedFileTreeState()` in `src/shared/fileTreeCache.ts`
- **Recovering from a store file that is not JSON:** `createStoreDeserializer()`, `corruptStorePath()`, `quarantineCorruptStore()` in `src/main/stores/corrupt-store-recovery.ts` (never `clearInvalidConfig`)
- **A JSON store file only the main process writes (read once, one queue, atomic replace):** `createJsonStoreFile()` in `src/main/utils/json-store-file.ts`
- **Whether a SQLite error means the database file is damaged:** `isSqliteCorruptionError()` in `src/shared/sqliteErrors.ts`
- **Telling a person SQLite found the database busy:** `isSqliteBusyError()` in `src/shared/sqliteErrors.ts`; `reportSqliteBusy()`, `describeSqliteBusy()`, `sqliteBusyMessage()` in `src/main/sqlite/sqlite-connection.ts`
- **Writing rows to CSV or JSON Lines (a data viewer's Export):** `createTabularRowEncoder()`, `csvField()`, `tabularExportFormatForPath()`, `TABULAR_EXPORT_FILE_FILTERS` in `src/shared/tabularExport.ts`; a SQLite result via `exportSqliteQuery()` in `src/main/sqlite/sqlite-query.ts`
- **A main-process resource the renderer addresses by handle, closed when idle:** `createIdleHandleRegistry()` in `src/main/utils/idle-handle-registry.ts`
- **Parsing a session transcript in the main process:** `runTranscriptParse(task)` in `src/main/transcript-parse/transcript-parse-pool.ts`, task bodies in `transcript-parse-tasks.ts`
- **Reading a page of a transcript's messages:** `forEachJsonlLine()`, `readFirstJsonlLine()` in `src/main/utils/jsonl-stream.ts`, feeding `MessagePageCollector` in `src/main/storage/base-session-storage.ts`
- **Reading a transcript Codex compressed (`.jsonl.zst`):** `forEachJsonlLine()`, `readTranscriptText()`, `transcriptFileStem()`, `uniqueTranscriptFiles()` in `src/main/utils/jsonl-stream.ts`
- **Reading a transcript file that may be missing or unreadable:** `forEachLocalTranscriptLine()`, `readLocalTranscript()`, `readRemoteTranscript()`, `isMissingFileError()`, `isMissingRemoteFile()` in `src/main/storage/transcript-read.ts`
- **Context and grouping on Sentry events:** `v8OomFingerprint()` in `src/shared/sentryGrouping.ts`; `sentryUserForInstallation()`, `workContextTags()`, `agentInventoryTags()` in `src/shared/sentryContext.ts`; `setSentryScopeTags()`, `noteSentryWorkReasons()`, `noteSentryAgentInventory()` in `src/main/utils/sentry.ts`
- **Sealing a file with the key the OS holds for the app:** `safeStorageSeal(safeStorage)`, `obscuringSeal()`, `SealProvider`, `SafeStorageLike` in `src/main/utils/safe-storage-seal.ts`
- **Proving a sealed file is the newest one (rollback and deletion):** `createKeyringAnchor(service, account)`, `AnchorStore`, `keyringAnchor()`, `noAnchor()` in `src/main/utils/keyring-anchor.ts`
- **A per-device state file that holds a secret:** `createPrivateStateFile()`, `sealSecret()`, `unsealSecret()`, `isStoredSecret()`, `SealedSecretError` in `src/main/utils/sealed-state-file.ts`; `SecretStorage`, `describeSecretStorage()` in `src/shared/secretStorage.ts`
- **Writing a Claude session's origin record:** `setClaudeSessionOrigin()`, `mergeClaudeSessionOrigin()` in `src/main/storage/claude-session-origins.ts`
- **Starring or unstarring a session from the renderer:** `persistSessionStarred(ref, starred)`, `persistTabStarred()` in `src/renderer/utils/starredSessions.ts`
- **Which store holds a provider session's origin record:** `sessionOriginStoreFor()` in `src/shared/sessionOriginStore.ts`
- **Recording or reading the User Journey:** `sanitizeJourneyUrl()`, `formatJourneyLine()`, `parseJourneyJsonl()` in `src/shared/userJourney.ts`; `appendJourneyEntry()` in `src/main/user-journey-manager.ts`; `recordJourney()` in `src/renderer/services/userJourney.ts`
- **What happened around an agent, in time order (the timeline):** `readTimeline()` in `src/shared/maestro-lib/store/read-timeline.ts`; `selectTimelineEvents()`, `formatTimelineLine()`, `timelineFollowUps()` in `src/shared/timeline.ts`; `findHistoryEntries()` in `src/shared/maestro-lib/store/read-history.ts`
- **A project's shared History (`.maestro/history/history-<label>.jsonl`):** `appendSharedHistoryEntry()`, `readSharedHistoryEntries()`, `hostSharedHistoryLabel()` in `src/shared/maestro-lib/store/shared-history.ts`; `filterHistoryEntries()`, `mergeEntriesById()` in `src/shared/history.ts`
- **Whether an agent shares its History into the project folder:** `sharesHistoryInProject()`, `withHistorySharedInProject()` in `src/shared/historySharing.ts`; `withOwnHostAsLocal()` in `src/shared/history.ts`
- **A `--since` / `--until` time the user typed (`30m`, `2h`, `1w`, ISO, epoch):** `parseTimeInput()`, `parseDurationInput()` in `src/shared/timeInput.ts`
- **Serializing async work on one entity:** `createKeyedWriteQueue()` in `src/shared/keyedWriteQueue.ts` (main imports it via `src/main/utils/atomic-json-store.ts`)
- **Capping stored tool output:** `compactToolOutput()`, `compactToolInput()`, `compactSessionToolOutputs()`, `compactLogToolOutputs()` in `src/shared/toolOutput.ts`
- **Merging browser-deferred conversations:** `projectWebSession()`, `readDeferredContent()`, `mergeDeferredSessionContent()`, `keepHostTabLogs()` in `src/main/stores/deferred-session-content.ts`, over `mergeDeferredItems()`, `mergeDeferredLogs()`, `trimPersistedLogs()` in `src/shared/deferredSessionContent.ts`
- **Capping a stored AI tab transcript (a document chat keeps all of it):** `trimPersistedTabLogs(tab, logs)`, over `trimPersistedLogs()` in `src/shared/deferredSessionContent.ts`
- **Turning Live mode (the web interface) or Remote Control (its tunnel) on or off:** `getLiveModeController()`, `createLiveModeController()` in `src/main/web-server/live-mode.ts`; wire types in `src/shared/liveMode.ts`
- **Whether a new quick tunnel's address works yet:** `waitForTunnelAddress(origin, { onPending, isCancelled })` in `src/main/web-server/tunnel-address.ts`
- **Asking a renderer window a question from main (request, reply, timeout):** `requestFromRenderer(win, channel, { fallback, parse, timeoutMs, args })` in `src/main/web-server/callbacks/remoteRequest.ts`
- **The delivery receipt of a remote command (claim, outcome, handover):** `requestRemoteCommandReceipt(win, args, { outcomeTimeoutMs })` in `src/main/web-server/callbacks/remoteCommandReceipt.ts`; `RemoteCommandReceipt`, `parseRemoteCommandReceipt()` in `src/shared/remoteCommandReceipt.ts`
- **Sampling the main process's runtime to disk (opt-in, macOS):** `startMainRuntimeDiagnostics()` in `src/main/utils/main-runtime-diagnostics.ts`
- **Async results cached by key for a window (in-flight shared, failures dropped):** `createTtlPromiseCache(ttlMs, keep?, { failureTtlMs }?)` in `src/main/utils/ttl-promise-cache.ts`
- **A git query the UI polls in the background:** `execGitReadOnly()`, `isGitTimeout()`, `READ_ONLY_GIT_TIMEOUT_MS` in `src/main/utils/remote-git.ts`
- **A ref or branch a caller hands to git:** `gitRefArgProblem()` in `src/shared/gitUtils.ts` (a caller's path goes after `--`)
- **SSH remote lookup:** `getSshRemoteById()` in `src/main/stores/getters.ts`
- **CPU and memory of a managed process, descendants included:** `sampleProcessUsage(pids)` in `src/main/process-manager/utils/processUsage.ts`
- **Yielding to the event loop during long main-process work:** `yieldToEventLoop()` in `src/main/utils/concurrency.ts`
- **Capping how many async tasks run at once (a semaphore):** `ConcurrencyLimiter`, `mapWithConcurrency()` in `src/main/utils/concurrency.ts`
- **Whether the browser drawing the page is WebKit (Safari, every iOS browser):** `isWebKitEngine()` in `src/renderer/utils/platformUtils.ts`
- **AppImage executable path:** `resolveAppImagePath()` in `src/main/utils/app-image.ts`
- **Maestro protocol URL check (argv filtering and cold-start deep links):** `isMaestroDeepLinkUrl()`, `redactDeepLinkUrl()` in `src/shared/deep-link-urls.ts`
- **Downloaded update kind (forward update vs rollback):** `resolveUpdateDownloadKind()` in `src/shared/updateRollback.ts`
- **A chokidar watcher that only needs the top of a big tree:** `SHALLOW_WATCH_OPTIONS` in `src/main/utils/watcher-ignore.ts`
- **Keeping a recursive watcher or scan out of dependency, build and cache trees:** `ignoreUnderRoot()` (`skipCacheTaggedDirs`), `isTaggedCacheDir()` in `src/main/utils/watcher-ignore.ts`; Cue globs use `cueGlobIgnored()` in `src/main/cue/cue-file-watcher.ts`
- **Encore Feature flags and their defaults:** `ENCORE_FEATURE_DEFAULTS`, `resolveEncoreFeatures(raw)`, `isEncoreFeatureEnabled()`, `requireEncoreFeature()` in `src/shared/encoreFeatureDefaults.ts`; background services follow the flag via `createEncoreFeatureLifecycle()` in `src/main/encore-feature-lifecycle.ts`
- **Whether a stored agent is live (a switched-off Pianola is dormant):** `filterLiveAgents()`, `isAgentDormant()` in `src/shared/agentVisibility.ts`; per process `getLiveSessions()` (main getters), `readLiveSessions()` (CLI storage), `useLiveSessions()` in `src/renderer/hooks/session/useLiveSessions.ts`
- **Filing GitHub feedback (check gh, search, +1, submit):** `submitFeedbackConversation()`, `searchFeedbackIssues()` in `src/main/feedback/index.ts`
- **Launching Maestro from a Playwright spec on a throwaway data directory:** `isolatedLaunchEnv(dataDir)`, `FIRST_RUN_SEEN_SETTINGS` in `e2e/fixtures/isolation.ts` (also exported by `e2e/fixtures/electron-app.ts`; never redirect only `HOME`)
