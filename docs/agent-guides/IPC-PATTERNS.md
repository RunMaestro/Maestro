<!-- Verified 2026-04-10 against origin/rc (06e5a2eb3) -->

# IPC Patterns Reference

Complete reference for Maestro's IPC (Inter-Process Communication) architecture: namespaces, handler registration, preload bridge, error handling conventions, and SSH-aware patterns.

---

## Architecture Overview

```text
Renderer (React)                    Main (Electron)
  window.maestro.settings.get()  -->  ipcMain.handle('settings:get', ...)
  window.maestro.process.spawn() -->  ipcMain.handle('process:spawn', ...)
  window.maestro.git.status()    -->  ipcMain.handle('git:status', ...)
        ^                                      |
        |                                      v
  ipcRenderer.on('output', ...)  <--  safeSend('output', data)
```

Three layers:

1. **IPC Handlers** (`src/main/ipc/handlers/`) - Main process handlers registered via `ipcMain.handle()`
2. **Preload Bridge** (`src/main/preload/`) - Renderer-safe API exposed via `contextBridge.exposeInMainWorld()`
3. **Renderer Access** - Components call `window.maestro.<namespace>.<method>()`

---

## All IPC Namespaces

These namespaces are exposed on `window.maestro` via the preload bridge:

| Namespace       | Preload Factory            | Handler File                                                                                                                                             | Purpose                                                                                                            |
| --------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `settings`      | `createSettingsApi()`      | `persistence.ts`                                                                                                                                         | App settings CRUD                                                                                                  |
| `sessions`      | `createSessionsApi()`      | `persistence.ts`                                                                                                                                         | Session persistence (save/load)                                                                                    |
| `groups`        | `createGroupsApi()`        | `persistence.ts`                                                                                                                                         | Group persistence                                                                                                  |
| `process`       | `createProcessApi()`       | `process.ts` (thin composer) + `process/*.ts` (17 per-domain factories)                                                                                  | Agent process lifecycle (spawn, kill, write, interrupt) plus all `remote:*` web-interface channels                 |
| `agentError`    | `createAgentErrorApi()`    | `agent-error.ts`                                                                                                                                         | Agent error state management                                                                                       |
| `context`       | `createContextApi()`       | `context.ts`                                                                                                                                             | Context merging and grooming                                                                                       |
| `web`           | `createWebApi()`           | `web.ts`                                                                                                                                                 | Web interface state sync                                                                                           |
| `webserver`     | `createWebserverApi()`     | `web.ts`                                                                                                                                                 | Web server lifecycle                                                                                               |
| `live`          | `createLiveApi()`          | `web.ts`                                                                                                                                                 | Live session sharing                                                                                               |
| `git`           | `createGitApi()`           | `git/index.ts` (thin composer) + `git/*.ts` (6 per-domain files: read, branch, streaming, worktree, worktreeWatch, github)                               | Git operations (status, diff, branch, worktree)                                                                    |
| `fs`            | `createFsApi()`            | `filesystem.ts`                                                                                                                                          | File system operations (read, write, list, stat)                                                                   |
| `agents`        | `createAgentsApi()`        | `agents.ts`                                                                                                                                              | Agent detection, config, capabilities                                                                              |
| `dialog`        | `createDialogApi()`        | `system.ts`                                                                                                                                              | Native file/folder dialogs                                                                                         |
| `fonts`         | `createFontsApi()`         | `system.ts`                                                                                                                                              | System font enumeration                                                                                            |
| `shells`        | `createShellsApi()`        | `system.ts`                                                                                                                                              | Available shell detection                                                                                          |
| `shell`         | `createShellApi()`         | `system.ts`                                                                                                                                              | OS shell operations (openExternal, revealInExplorer)                                                               |
| `tunnel`        | `createTunnelApi()`        | `system.ts`                                                                                                                                              | Cloudflare tunnel management                                                                                       |
| `sshRemote`     | `createSshRemoteApi()`     | `ssh-remote.ts`                                                                                                                                          | SSH remote configuration and testing                                                                               |
| `sync`          | `createSyncApi()`          | `system.ts`                                                                                                                                              | State sync between desktop and web                                                                                 |
| `devtools`      | `createDevtoolsApi()`      | `system.ts`                                                                                                                                              | DevTools toggle                                                                                                    |
| `power`         | `createPowerApi()`         | `system.ts`                                                                                                                                              | Sleep prevention management                                                                                        |
| `updates`       | `createUpdatesApi()`       | `system.ts`                                                                                                                                              | App update checking                                                                                                |
| `logger`        | `createLoggerApi()`        | `system.ts`                                                                                                                                              | Log forwarding (renderer -> main)                                                                                  |
| `claude`        | `createClaudeApi()`        | `claude.ts`                                                                                                                                              | Claude Code session storage (DEPRECATED)                                                                           |
| `agentSessions` | `createAgentSessionsApi()` | `agentSessions.ts`                                                                                                                                       | Multi-agent session storage (preferred)                                                                            |
| `tempfile`      | `createTempfileApi()`      | `persistence.ts`                                                                                                                                         | Temp file creation                                                                                                 |
| `history`       | `createHistoryApi()`       | `history.ts`                                                                                                                                             | History entry CRUD                                                                                                 |
| `cli`           | `createCliApi()`           | `persistence.ts`                                                                                                                                         | CLI activity tracking                                                                                              |
| `speckit`       | `createSpeckitApi()`       | `speckit.ts`                                                                                                                                             | Spec-Kit command management                                                                                        |
| `openspec`      | `createOpenspecApi()`      | `openspec.ts`                                                                                                                                            | OpenSpec command management                                                                                        |
| `notification`  | `createNotificationApi()`  | `notifications.ts`                                                                                                                                       | OS notifications and TTS                                                                                           |
| `attachments`   | `createAttachmentsApi()`   | `attachments.ts`                                                                                                                                         | Image attachment management                                                                                        |
| `autorun`       | `createAutorunApi()`       | `autorun.ts`                                                                                                                                             | Auto Run document management                                                                                       |
| `playbooks`     | `createPlaybooksApi()`     | `playbooks.ts`                                                                                                                                           | Playbook CRUD and import/export                                                                                    |
| `marketplace`   | `createMarketplaceApi()`   | `marketplace.ts`                                                                                                                                         | Playbook marketplace                                                                                               |
| `debug`         | `createDebugApi()`         | `debug.ts`                                                                                                                                               | Debug package generation                                                                                           |
| `documentGraph` | `createDocumentGraphApi()` | `documentGraph.ts`                                                                                                                                       | Document graph file watching                                                                                       |
| `groupChat`     | `createGroupChatApi()`     | `groupChat.ts`                                                                                                                                           | Group chat orchestration                                                                                           |
| `app`           | `createAppApi()`           | `system.ts`                                                                                                                                              | App lifecycle (quit, version, paths)                                                                               |
| `platform`      | Direct value               | N/A                                                                                                                                                      | `process.platform` string (synchronous)                                                                            |
| `stats`         | `createStatsApi()`         | `stats.ts`                                                                                                                                               | Usage statistics DB                                                                                                |
| `leaderboard`   | `createLeaderboardApi()`   | `leaderboard.ts`                                                                                                                                         | Leaderboard submission                                                                                             |
| `symphony`      | `createSymphonyApi()`      | `symphony/index.ts` (thin composer) + `symphony/*.ts` (6 per-domain files: discovery, dashboard, lifecycle, contributionStart, contributionFinish, sync) | Open-source contribution system                                                                                    |
| `tabNaming`     | `createTabNamingApi()`     | `tabNaming.ts`                                                                                                                                           | Automatic tab name generation                                                                                      |
| `directorNotes` | `createDirectorNotesApi()` | `director-notes.ts`                                                                                                                                      | Unified history + synopsis                                                                                         |
| `wakatime`      | `createWakatimeApi()`      | `wakatime.ts`                                                                                                                                            | WakaTime integration                                                                                               |
| `cue`           | `createCueApi()`           | `cue.ts`                                                                                                                                                 | Maestro Cue event-driven automation                                                                                |
| `localModels`   | `createLocalModelsApi()`   | `local-models.ts`                                                                                                                                        | Local Models catalog, downloads, runtimes, semantic index, dictation, spoken notices, token proxy report (ungated) |
| `sketch`        | `createSketchApi()`        | `sketch.ts`                                                                                                                                              | Sketch Book store: sketches, scenes, Save to project (gated on `sketchBook`, desktop only)                         |
| `journey`       | `createJourneyApi()`       | `journey.ts`                                                                                                                                             | User Journey log (per-agent user actions); record via `recordJourney()`                                            |

---

## How to Add a New IPC Handler

### Step 1: Create the handler file

<!-- doc-refs-ignore -->

Create `src/main/ipc/handlers/myFeature.ts`:

```typescript
import { ipcMain } from 'electron';
import {
	createIpcHandler,
	createIpcDataHandler,
	withIpcErrorLogging,
} from '../../utils/ipcHandler';
import { logger } from '../../utils/logger';

const LOG_CONTEXT = '[MyFeature]';

export interface MyFeatureHandlerDependencies {
	getMainWindow: () => BrowserWindow | null;
}

export function registerMyFeatureHandlers(deps: MyFeatureHandlerDependencies): void {
	// Pattern 1: Custom response shape { success, ...data }
	ipcMain.handle(
		'myFeature:doSomething',
		createIpcHandler({ context: LOG_CONTEXT, operation: 'doSomething' }, async (arg1: string) => {
			const result = await processData(arg1);
			return { items: result }; // Returned as { success: true, items: [...] }
		})
	);

	// Pattern 2: Standard { success, data } response
	ipcMain.handle(
		'myFeature:getData',
		createIpcDataHandler({ context: LOG_CONTEXT, operation: 'getData' }, async (id: string) => {
			return await fetchData(id); // Returned as { success: true, data: ... }
		})
	);

	// Pattern 3: Transparent error logging (re-throws)
	ipcMain.handle(
		'myFeature:update',
		withIpcErrorLogging(
			{ context: LOG_CONTEXT, operation: 'update' },
			async (id: string, value: string) => {
				return await updateData(id, value); // Return value passed through unchanged
			}
		)
	);
}
```

### Step 2: Register in the live bootstrap

Edit `src/main/ipc/bootstrap/index.ts` and call the registrar from `setupIpcHandlers()`, which `main/index.ts` invokes at app-ready. This is the ONLY registration that runs:

```typescript
import { registerMyFeatureHandlers } from '../handlers/myFeature';

// Inside setupIpcHandlers(deps: IpcBootstrapDependencies):
registerMyFeatureHandlers({
	getMainWindow: deps.getMainWindow,
});
```

`src/main/ipc/handlers/index.ts` only re-exports the registrars; it registers nothing. `src/__tests__/main/ipc/bootstrap/handler-wiring.test.ts` fails if a registrar exported there is not invoked by `setupIpcHandlers()`, so re-export the new registrar there as well and the test guards it. (A registrar wired anywhere but the bootstrap is never registered in a shipped build: that is how `contextTimeline:*` shipped unhandled.) If the registrar needs a dependency the bootstrap does not have yet, add it to `IpcBootstrapDependencies` in `src/main/ipc/bootstrap/types.ts` and pass it from `main/index.ts`.

### Step 3: Create the preload bridge

<!-- doc-refs-ignore -->

Create `src/main/preload/myFeature.ts`:

```typescript
import { ipcRenderer } from 'electron';

export interface MyFeatureApi {
	doSomething: (arg1: string) => Promise<{ success: boolean; items?: any[]; error?: string }>;
	getData: (id: string) => Promise<{ success: boolean; data?: any; error?: string }>;
	update: (id: string, value: string) => Promise<any>;
}

export function createMyFeatureApi(): MyFeatureApi {
	return {
		doSomething: (arg1) => ipcRenderer.invoke('myFeature:doSomething', arg1),
		getData: (id) => ipcRenderer.invoke('myFeature:getData', id),
		update: (id, value) => ipcRenderer.invoke('myFeature:update', id, value),
	};
}
```

### Step 4: Expose in preload index

Edit `src/main/preload/index.ts`:

```typescript
import { createMyFeatureApi } from './myFeature';

// In the contextBridge.exposeInMainWorld call:
contextBridge.exposeInMainWorld('maestro', {
	// ...existing namespaces...
	myFeature: createMyFeatureApi(),
});
```

### Step 5: Add TypeScript types

Add to the `Window` interface so TypeScript knows about `window.maestro.myFeature`:

- Export the API type from preload index
- Add to the renderer's type declarations

---

## Error Handling Conventions

### Standard Response Formats

**Pattern 1 - Custom shape (`createIpcHandler` / `createHandler`):**

```typescript
// Success: { success: true, items: [...], tree: [...] }
// Error:   { success: false, error: "Error message" }
```

**Pattern 2 - Standard data (`createIpcDataHandler` / `createDataHandler`):**

```typescript
// Success: { success: true, data: <any> }
// Error:   { success: false, error: "Error message" }
```

**Pattern 3 - Transparent (`withIpcErrorLogging`):**

```typescript
// Success: returns handler's return value unchanged
// Error:   logs error, re-throws (caller must handle)
```

### Error Serialization

The `ipcHandler.ts` module includes `serializeError()` which extracts useful properties from Error objects (which don't serialize well with JSON.stringify):

```typescript
// Error objects produce {} with JSON.stringify
// serializeError extracts: name, message, stack, plus any custom properties
```

### Dependency Validation

```typescript
// Common pattern: validate ProcessManager before use
const processManager = requireProcessManager(getProcessManager);
// Throws "Process manager not initialized" if null

// Generic version for any nullable dependency
const detector = requireDependency(getAgentDetector, 'Agent detector');
```

---

## Safe IPC Messaging (Main -> Renderer)

Use `safeSend` for main-to-renderer messages to handle disposed renderer windows:

```typescript
import { createSafeSend } from '../utils/safe-send';

const safeSend = createSafeSend(getMainWindow);

// Safe: handles GPU crashes, window closing, app shutdown
safeSend('output', sessionId, data);

// Unsafe: can throw "Render frame was disposed"
mainWindow.webContents.send('output', sessionId, data); // DON'T DO THIS
```

The `isWebContentsAvailable(win)` type guard provides inline checks:

```typescript
if (isWebContentsAvailable(mainWindow)) {
	mainWindow.webContents.send('channel', data);
}
```

---

## SSH-Aware Patterns

When implementing features that spawn agent processes, SSH remote execution must be supported.

### Check and Wrap Pattern

```typescript
import { wrapSpawnWithSsh } from '../utils/ssh-spawn-wrapper';
import { createSshRemoteStoreAdapter } from '../utils/ssh-remote-resolver';

// In your handler:
const sshStore = createSshRemoteStoreAdapter(settingsStore);

let spawnConfig = {
	command: agentConfig.path || agentConfig.command,
	args: agentConfig.args,
	cwd: session.cwd,
	prompt: userMessage,
	agentBinaryName: agentConfig.binaryName,
	customEnvVars: session.customEnvVars,
};

// Wrap with SSH if the session is configured for remote execution
if (session.sshRemoteConfig?.enabled) {
	const wrapped = await wrapSpawnWithSsh(spawnConfig, session.sshRemoteConfig, sshStore);
	// Use wrapped.command, wrapped.args, wrapped.cwd
	// wrapped.sshRemoteUsed contains the SshRemoteConfig or null
}
```

### Key Rules

1. **Always use `agentBinaryName`** for remote commands (not local paths like `/opt/homebrew/bin/codex`)
2. **Pass custom env vars** through the SSH command (they're embedded in the remote shell command)
3. **Handle large prompts**: prompts >4000 chars use `--input-format stream-json` via stdin instead of command-line args
4. **CWD becomes local home**: the remote CWD is embedded in the SSH command; local process uses `os.homedir()`

---

## Channels Only the Desktop App May Call

The web bridge can reach every `ipcMain` handler by default. A channel that approves access or
handles something only the person at the desktop may decide needs both of these:

- `markDesktopOnlyChannel(channel)` in `src/main/ipc/desktop-only-channels.ts` keeps it off the bridge.
- `desktopWindowOf(event)` in `src/main/ipc/desktop-sender.ts` returns the `BrowserWindow` the call
  came from, or `null` for a bridge call, a `<webview>` guest or a subframe. Refuse on `null`.

`src/main/ipc/handlers/remote-access.ts` is the reference.

## Handler Registration Architecture

All handlers are registered by `setupIpcHandlers()` in `src/main/ipc/bootstrap/index.ts`, called once from `main/index.ts` at app-ready. Dependencies are injected via `IpcBootstrapDependencies` (`src/main/ipc/bootstrap/types.ts`): getters for the mutable singletons that stay declared in `main/index.ts` (`getMainWindow`, `getProcessManager`, `getWebServer`, `getAgentDetector`, `getCueEngine`, ...) plus the stores and managers each registrar needs. The bootstrap also holds a handful of inline wiring blocks (group-chat mention and session callbacks, the coworking bridge startup, window-registry persistence) that are not registrars.

Each handler module exports a `register*Handlers(deps)` function and a `*HandlerDependencies` interface specifying which subset of dependencies it needs.

`src/main/ipc/handlers/index.ts` is a re-export barrel, not a second registration path: `handler-wiring.test.ts` reads it to assert that every registrar exported there is also invoked by `setupIpcHandlers()`.

---

## Bidirectional Communication Patterns

### Renderer -> Main (Request/Response)

```typescript
// Renderer
const result = await window.maestro.git.status(cwd, sshRemoteId);

// Main (ipcMain.handle returns a value)
ipcMain.handle('git:status', async (_event, cwd, sshRemoteId) => {
	return await getGitStatus(cwd, sshRemoteId);
});
```

### Main -> Renderer (Events/Push)

```typescript
// Main: push data to renderer
safeSend('output', sessionId, eventData);
safeSend('process-exit', sessionId, exitCode);
safeSend('usage-update', sessionId, usageStats);

// Renderer: listen for events via preload
// (preload exposes ipcRenderer.on wrappers in namespace APIs)
window.maestro.process.onOutput((sessionId, data) => { ... });
```

### Event Forwarding (Logger)

The logger event forwarding is set up separately from handler registration:

```typescript
// In setupIpcHandlers (src/main/ipc/bootstrap/index.ts):
setupLoggerEventForwarding(deps.getMainWindow);

// This connects logger.on('newLog') to safeSend('system-log', entry)
```

---

## Browser Tab Shortcut Forwarding

Browser tabs use a canonical offscreen page owned by `HostBrowserPages` in the
main process, not a renderer-owned `<webview>`. Native and Lite views display
frames from the same page. Switching the host's selected session or disconnecting
Lite does not recreate the page or lose its in-memory state.

### Input and Shortcut Flow

- The native presentation in `browserPageView.ts` keeps DOM focus on a local
  keyboard input and sends ordered pointer, key, text, and composition input to
  the host page. App shortcuts remain available to the renderer's keyboard
  handler; ordinary page input is forwarded to the guest.
- Lite's `RemoteBrowserTabView.tsx` uses the authenticated browser relay. Native
  `browser:page*` methods and guest-creation responses are not remotely exposed.
- Shared guest hardening in `guest-webview-security.ts` retains
  `before-input-event` interception and the injected `__MAESTRO_KEY__` fallback.
  These forward app shortcuts over `browser-tab:shortcutKey` through preload's
  `onBrowserTabShortcutKey` to `useMainKeyboardHandler`.
- `BrowserTabView.tsx` still injects scroll observation into the host page;
  `__MAESTRO_SCROLL__` events control the native address bar's auto-hide state.

The guest's autofocus is distinct from the visible presentation's DOM focus.
An explicit pointer interaction focuses the local keyboard input; the page is
not mounted and remounted as the user navigates the host UI.

### Tab Navigation Pitfall

The `showUnreadOnly` filter in `tabHelpers` (`navigateToNextUnifiedTab` / `navigateToPrevUnifiedTab`) handles tab types with explicit branches. Browser tabs must be listed alongside terminal tabs as "always navigable" - if omitted, they fall through to the AI tab lookup, return undefined, and are silently skipped.

### Key Files

| File                                                         | Role                                                     |
| ------------------------------------------------------------ | -------------------------------------------------------- |
| `src/main/browser/browser-pages.ts`                          | Canonical page lifetime, frames, and ordered guest input |
| `src/main/browser/browser-relay.ts`                          | Remote leases and validated frame/input requests         |
| `src/main/app-lifecycle/guest-webview-security.ts`           | Guest hardening and shortcut forwarding                  |
| `src/main/preload/system.ts`                                 | `onBrowserTabShortcutKey` IPC bridge                     |
| `src/renderer/hooks/keyboard/useMainKeyboardHandler.ts`      | Forwarded shortcut dispatch                              |
| `src/renderer/utils/browserPageView.ts`                      | Native presentation and local input handling             |
| `src/renderer/components/MainPanel/BrowserTabView.tsx`       | Native browser controls and scroll observation           |
| `src/renderer/components/MainPanel/RemoteBrowserTabView.tsx` | Lite frame presentation and input relay                  |
| `src/renderer/utils/tabHelpers`                              | Unified tab navigation                                   |
