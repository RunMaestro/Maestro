# CLAUDE-IPC.md

IPC API surface documentation for the Maestro codebase. For the main guide, see [[CLAUDE.md]].

## Overview

The `window.maestro` API exposes the following namespaces:

## Core APIs

- `settings` - Get/set app settings
- `sessions` / `groups` - Agent and group persistence
- `process` - Spawn, write, kill, resize, runCommand/cancelCommand (one-off commands); getHeadlessActivity/onHeadlessActivity (transient host process counts by target agent, versioned snapshots); getPendingPermissions/onPendingPermissionsChanged (native-only permission relay status)
- `fs` - ~20 methods: readDir, readDirTree, listTreeRemote, readFile / cancelReadFile, downloadRemoteFile, writeFile, writeImageFile, mkdir, stat, rename, delete / deleteMany, copyPath, compressFolder, directorySize, countItems, startDragOut
- `parquet` - Windowed reads over an open Parquet file (see Parquet API below)
- `dialog` - selectFolder, saveFile
- `shells` - Detect available shells
- `platform` - Synchronous `process.platform` string (the real one, not the renderer shim); prefer `isWindowsPlatform()` etc. in `src/renderer/utils/platformUtils.ts`
- `maestroCliPath` - Resolved path to the bundled `maestro-cli` binary, for template resolution
- `app` - App lifecycle events: quit confirmation, system resume, deep links, menu commands, browser-tab shortcut forwarding
- `windows` - Multi-window system: create, close, list, moveSession, focusWindow, getBounds, drop-zone highlight, remote command relay
- `updates` - Auto-updater: check, download, install, getStatus, onStatus, setAllowPrerelease
- `sync` - Storage Location (custom sync folder): getSettings, getCurrentStoragePath, selectSyncFolder, setCustomPath
- `images` - `resolve` a `maestro-image://` session-image reference to its on-disk file
- `shell` - OS shell integration: openExternal, openPath, trashItem, showItemInFolder, clipboard image read/write, and `capturePage(rect?)`. `capturePage` screenshots the CALLING window as a PNG data URL (`window:capturePage` shoots `event.sender`, so a surface opened in a second window captures itself); pass a viewport-relative CSS-pixel rect to narrow the shot to one region, omit it for the whole page. Resolves null when there is nothing to capture.
- `logger` - System logging

`process.getPendingPermissions()` and `process.onPendingPermissionsChanged()` return
`PendingPermissionSnapshot` (`src/shared/pendingPermissions.ts`): a monotonic
`version` and deduplicated compound `processIds`. Requests, decisions, timeouts,
and spawn cleanup update the snapshot. These channels stay native-only and carry
no prompt bodies, tool inputs, or authentication tokens. The owning renderer
projects this status into agent runtime; browser clients receive that runtime
through the existing transcript synchronization and private bootstrap snapshots.

`process.onCodexTransport(callback)` reports `(processKey, 'app-server' | 'exec')`
at spawn and after an app-server fallback. `process.getActiveProcesses()` includes
the actual `codexTransport` for running Codex processes. Steering uses this runtime
evidence, never the agent's transport preference. The renderer clears saved
`AITab.turnCodexTransport` before restoring active processes and on exit; live
transport and exit events take precedence over an older snapshot.

`process.onModelReported(callback)` receives `(processSessionId, modelId)` from `process:model-reported`. This display-only push carries provider-reported model metadata from init, assistant, or usage events, including events with no token metrics. It is separate from `process:usage` so a model report cannot create token spend or a Context Timeline point. The normal safe-send broadcast and browser event allowlist carry it to desktop and web-desktop clients.

## Agent & Provider Sessions

- `agents` - Detect, get, config, refresh, custom paths, getCapabilities
- `agentSessions` - Generic provider session storage API (list, read, search, delete)
- `agentError` - Agent error handling (clearError, retryAfterError)
- `memory` - Agent memory (Claude per project, Codex per account); every method takes a `MemoryTarget` (`src/shared/agentMemory.ts`): list, read, write, create, delete, search, getPath, plus orphan handling. `search` matches a query against both filenames and file bodies and returns the first matching line per hit, so the Memory Viewer's filter box does not have to pull every file into the renderer.
- `claude` - (Deprecated) Claude Code provider sessions - use `agentSessions` instead
- `context` - Context grooming for cross-provider handoff: getStoredSession, groomContext, cancelGrooming; getFootprint(agentId) reads a stored agent's context inventory on demand, with no writes or provider calls. SSH inventories remain unavailable; configured text does not prove delivery or current-window membership. The same read method is available to web desktop.
- `crossAgent` - `@mention` consults: send, cancel (by source agent), onChunk
- `groupChat` - Group chat CRUD, moderator start/stop, submitMessage, the main-owned queue (getQueue, queueAdd/Remove/Reorder/Resume, onQueueState)
- `tabNaming` - generateTabName (auto-naming a tab from its first message)
- `tabs` - Renderer-to-main tab lifecycle notices (notifyAiTabClosed); fire-and-forget
- `aiCommand` - AI command mode: `suggest` a shell command from plain English
- `agentRun` - Agent run ledger and campaigns: list, record, show, events, cancel, retry, resolveFinding, merge
- `symphony` - Symphony contributions: registry, issues, state, start / complete / cancel, draft PRs
- `pianola` - Pianola auto-answer rules, decisions, suggestions, supervisor
- `coworking` - Computer-use coworking: install status, terminal / browser session sync, buffer and browser-op request relays
- `browserSession` - clearSessionData for an in-app browser partition
- `contextTimeline` - Context Timeline capture log: getCaptures, clearCaptures

Message deletion uses `agentSessions.deleteMessagePair()` with the message's
provider and its native session, including parked provider sessions. Await a
successful result before removing the visible message pair or command history.
Unsupported providers, remote sessions, and failed requests keep the message
visible and show an error. Preserve logs appended while deletion is pending.

## Git Integration

- `git` - Status, diff, isRepo, init, commitAll, numstat, branches, tags, info, log, graph, show / showFile, commitCount
- `git` - Worktree support: worktreeInfo, getRepoRoot, worktreeSetup, worktreeRunSetup, worktreeCheckout, listWorktrees, removeWorktree, scan / watch / unwatchWorktreeDirectory, onWorktreeDiscovered / onWorktreeRemoved
- `git` - PR creation: createPR, checkGhCli, getDefaultBranch, createGist
- `git` - Remote sync: runCommand/cancelCommand/onCommandOutput (streaming pull/push/fetch), checkoutBranch, switchBranch
- `sshRemote` - SSH remote configs: saveConfig, deleteConfig, getConfigs, get / setDefaultId, test, getSshConfigHosts

## Web & Live Sessions

- `web` - Broadcast user input, Auto Run state, tab changes to web clients
- `live` - Live mode: toggle, getStatus, getDashboardUrl, getLiveSessions, startServer / stopServer, disableAll, persistent token, onStateChanged (no client count; that is `webserver`)
- `webserver` - getUrl, getConnectedClients
- `tunnel` - Cloudflare tunnel: isCloudflaredInstalled, start, stop, getStatus
- `webLogin` - Web Login accounts: listUsers, createUser, setPassword, setDisplayName, setDisabled, deleteUser
- `federation` - Mirror of Federation peers (desktop-only, memory only): status, peers, snapshot, transcript, reconnect, act (send, Stop, new tab, rename and star a tab on a mirrored agent; never queued), lift (Move to Host: `maestro-cli lift` for a local SSH agent, `dryRun` for the plan; the pointer comes back through the window's `remote:updateSessionConfig`), onEvent (`federation:event`), onReset (`federation:reset`). No service, and `status()` reads `{ enabled: false }`, while hosted agents are off (`federationHostedAgents`, off by default), and after quit stops it (Federation has no Encore gate)

## Automation

- `autorun` - Document and image management for Auto Run
- `playbooks` - Batch run configuration management
- `history` - Per-agent execution history (see History API below)
- `cli` - CLI activity detection for playbook runs
- `tempfile` - Temporary file management for batch processing
- `cue` - Maestro Cue event-driven automation (see Cue API below)
- `cueBackup` - Snapshot/restore of every workspace's `.maestro/cue.yaml` + `.maestro/prompts/` as a zip in `userData/cue-backups/` (Cue modal Backup tab)
- `marketplace` - Playbook marketplace: getManifest, refreshManifest, getDocument, getReadme, importPlaybook, onManifestChanged
- `speckit` / `openspec` / `bmad` - Slash-command prompt sets, same shape each: getMetadata, getPrompts, getCommand, savePrompt, resetPrompt, refresh
- `prompts` - Core prompts (Settings -> Maestro Prompts): get, getAll, save, reset, getBundledDefault, getPath, listFiles
- `maestroCli` - Bundled CLI install: checkStatus, installOrUpdate
- `plugins` - Plugin subsystem: list, setEnabled, install / update / uninstall, contributions, consent grants, invokeCommand / invokeTool, panel and grouping events
- `feedback` - GitHub feedback flow: checkGhAuth, submit / submitConversation, searchIssues, subscribeIssue, drafts, account memory

## Analytics & Visualization

- `stats` - Usage statistics: recordQuery, getAggregation, getTokenUsage, getDelegationTotals / getDelegationByDay, exportUsage, getDatabaseSize, recordResilience, getSessionLifecycle
- `stats` - Auto Run tracking: startAutoRun, endAutoRun, recordAutoTask, getAutoRunSessions, getAutoRunTasks
- `stats` - Real-time updates via `stats:updated` event broadcast
- `cueStats` - Cue analytics: getAggregation, getHistoricalConductorCredit
- `leaderboard` - Leaderboard: getInstallationId, submit, pollAuthStatus, resendConfirmation, get, getLongestRuns, sync
- `directorNotes` - Unified history: getUnifiedHistory, getGraphData(bucketCount, lookbackHours), getRichOverviewStats, getOffsetForTimestamp, generateSynopsis, onSynopsisProgress, onHistoryEntryAdded
- `debug` - Debug package create / preview, getAppStats, Chromium profiling start / stop, simulateAuthExpiry
- `documentGraph` - File watching: watchFolder, unwatchFolder
- `documentGraph` - Real-time updates via `documentGraph:filesChanged` event

`window.maestro.localModels.proxy.block(hash, range?)` returns the cached original
and frozen replacement. An optional `{ startLine, endLine }` selects inclusive,
1-based original lines only, capped at 1,000 lines and 256 KiB. Range replies add
`originalRange` with requested/returned bounds, completeness and `hasMore`; a
missing original gives null text and range metadata. Token totals and replacement
text always describe the full block. IPC and the CLI WebSocket route validate
ranges before archive access; invalid bounds and failed reads reject explicitly.

## Semantic Index API

`window.maestro.localModels.semanticIndex` exposes the shared index behind Semantic search:

| Method                                              | Result                                                                                                                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status()` / `onProgress(handler)`                  | The indexer's source counts and state; progress is broadcast to every window.                                                                        |
| `storage()`                                         | Per-model chunk counts and disk bytes across the database, write-ahead log, and shared-memory file.                                                  |
| `browse({ modelId, sourceType?, offset?, limit? })` | A page of indexed sources with readable previews when originals are available. Defaults to 20 sources, capped at 50. Loads no model.                 |
| `clear()`                                           | Aborts and drains active indexing, clears all models' cached vectors, invalidates search memory, compacts SQLite, and returns updated storage usage. |

Clearing preserves History, notes, and transcripts. The next full pass is deferred for 15 minutes; new records can still be indexed incrementally while Semantic search is assigned a model. Route clearing through `clearSemanticIndex()` so an in-flight batch cannot repopulate a cache just cleared.

## History API

Per-agent history storage, capped at `MAX_ENTRIES_PER_SESSION` (10000, `src/shared/history.ts`) by default; the `maxLogBuffer` setting overrides it through `resolveHistoryEntryLimit()`. Each agent's history is a JSONL file at `userData/history/{sessionId}.jsonl` (one entry per line); `.json` is the legacy single-object format, migrated automatically by `HistoryManager` (`src/main/history-manager.ts`).

```typescript
window.maestro.history = {
  getAll: (projectPath?, sessionId?, sharedContext?) => Promise<HistoryEntry[]>,
  getAllPaginated: (options?) => Promise<PaginatedResult<HistoryEntry>>,
  getCueGroupRuns: (options) => Promise<...>,
  add: (entry, sharedContext?) => Promise<boolean>,
  clear: (projectPath?) => Promise<boolean>,
  delete: (entryId, sessionId?) => Promise<boolean>,
  update: (entryId, updates, sessionId?) => Promise<boolean>,
  updateSessionName: (agentSessionId, sessionName) => Promise<boolean>,
  // Activity-graph data. lookbackHours null = all-time; each (bucketCount,
  // lookback) pair is disk-cached server-side keyed by the session file's
  // mtime+size, so repeat calls are cheap.
  getGraphData: (sessionId, bucketCount, lookbackHours, sharedContext?, projectPath?) => Promise<HistoryGraphData>,
  // Resolve the offset (newest-first sorted) of the first entry whose
  // timestamp <= the given value. Powers click-to-jump on the activity graph.
  getOffsetForTimestamp: (sessionId, timestamp, lookbackHours?, types?) => Promise<number>,
  // For AI context integration:
  getFilePath: (sessionId) => Promise<string | null>,
  listSessions: () => Promise<string[]>,
  // External change detection:
  // The handler gets the id of the agent whose history file changed.
  onExternalChange: (handler: (sessionId?) => void) => () => void,
  // Whether the project's .maestro/history/ holds entries from other hosts.
  hasLocalShared: (projectPath) => Promise<boolean>,
  reload: () => Promise<boolean>,
};
```

`sharedContext` is `{ sshRemoteId, remoteCwd }` for an SSH-backed agent whose history lives on the remote.

**AI Context Integration**: Use `getFilePath(sessionId)` to get the path to an agent's history file. This file can be passed directly to AI agents as context, giving them visibility into past completed tasks, decisions, and work patterns.

**Activity Graph (cached)**: `getGraphData` returns pre-aggregated buckets for the requested lookback (or the full session history when `lookbackHours` is null). Cached to `userData/history-cache/` keyed by source-file fingerprint plus the (bucketCount, lookback) pair, so the graph does not recompute across thousands of entries on every interaction. The unified-history equivalent is `window.maestro.directorNotes.getGraphData(bucketCount, lookbackHours)`.

## Cue API

Maestro Cue event-driven automation engine. Gated behind the `maestroCue` Encore Feature flag (defaults to ON, `src/shared/encoreFeatureDefaults.ts`).

```typescript
window.maestro.cue = {
  // Query engine state
  getStatus: () => Promise<CueSessionStatus[]>,
  getActiveRuns: () => Promise<CueRunResult[]>,
  getActivityLog: (limit?) => Promise<CueRunResult[]>,

  // Engine controls
  enable: () => Promise<void>,
  disable: () => Promise<void>,

  // Run management
  stopRun: (runId) => Promise<boolean>,
  stopAll: () => Promise<void>,

  // Session config management
  refreshSession: (sessionId, projectRoot) => Promise<void>,

  // YAML config file operations
  readYaml: (projectRoot) => Promise<string | null>,
  writeYaml: (projectRoot, content) => Promise<void>,
  validateYaml: (content) => Promise<{ valid: boolean; errors: string[] }>,

  // Real-time updates
  onActivityUpdate: (callback) => () => void,  // Returns unsubscribe function
};
```

Also on `cue` (see `src/main/preload/cue.ts` for signatures): getSettings / saveSettings, getGraphData, getRunLiveOutput, getEventCount, setActive, triggerSubscription (manual Play), getQueueStatus, getMetrics, getFanInHealth, removeSession, scheduled task CRUD (list / create / update / cancelScheduledTask), deleteYaml, renamePipeline, savePipelineLayout / loadPipelineLayout.

**Events:** `cue:activityUpdate` is pushed from main process on subscription triggers, run completions, config reloads, and config removals.

## Cue Backup API

Snapshot/restore of every workspace's `.maestro/cue.yaml` + `.maestro/prompts/` as a single zip in `userData/cue-backups/`. Used by the Cue modal's Backup tab. Restore is **additive only** - files in the live workspace that are not in the backup are left alone (deletion is too easy to regret).

```typescript
window.maestro.cueBackup = {
	create: () => Promise<CueBackupSummary>,
	list: () => Promise<CueBackupSummary[]>,
	inspect: (filePath) => Promise<CueBackupManifest>,
	readFile: (filePath, workspaceId, relativePath) => Promise<string | null>,
	readLive: (cwd, relativePath) => Promise<string | null>,
	restoreFile: (filePath, workspaceId, relativePath) => Promise<void>,
	restoreAll: (filePath) => Promise<CueBackupRestoreResult>,
	getDiffStatus: (filePath) => Promise<CueBackupDiffStatusMap>,
	delete: (filePath) => Promise<void>,
};
```

Every write path validates the backup zip lives inside `userData/cue-backups/` to prevent path traversal. See `src/main/cue/backup/cue-backup-manager.ts` for the implementation and `src/shared/cue-backup-types.ts` for the manifest/diff-status contracts.

## Parquet API

```typescript
window.maestro.parquet = {
	open(filePath, sshRemoteId?): Promise<ParquetFileInfo>;   // footer + schema only
	query(request: ParquetQueryRequest): Promise<ParquetQueryResult>;
	export(options): Promise<{ path; rows; truncated }>;      // CSV / JSON Lines
	close(handle): Promise<void>;
	onFetchProgress(cb): () => void;                          // SSH copy progress
};
```

**Parquet is the one previewable format that never crosses this bridge as content.** `fs:readFile` short-circuits a `.parquet` / `.parq` / `.pq` read to a marker string (`buildParquetPreviewMarker()` in `src/shared/parquet/preview.ts`), the main process keeps the file behind an open descriptor, and the renderer asks for the window of rows it is displaying. A Parquet file is routinely larger than RAM, so reading one into a string to "preview" it would defeat the format twice over.

Three contract details that bite callers:

- **`matchedRows` is a LOWER BOUND until `complete` is true.** A filtered scan stops as soon as it has filled the requested window. Render it as `1,204+`, and pass `countAll: true` to drive the scan toward the exact total.
- **`close` is not optional but is not load-bearing.** Idle handles are reaped, so a missed close leaks nothing permanent - it just holds a file descriptor until the reaper runs.
- **A filter that fails to parse matches ZERO rows**, and returns the problem in `filterError`. It does not fall back to "no filter": showing every row under a red error reads as filtering being broken.
- **`onFetchProgress` fires only for SSH-backed opens**, since a local file is opened in place with nothing to copy. It always ends with exactly one `done: true` event, including for an already-cached file, so a listener can unconditionally take its progress UI down on the terminal event. Events are sent to the requesting WebContents rather than broadcast, and carry `remotePath` so a listener can ignore another tab's copy.

Engine internals (pruning, projection, resumable scans) are documented in [REMAINING-SYSTEMS.md → Parquet Query Engine](docs/agent-guides/REMAINING-SYSTEMS.md).

## Power Management

- `power` - Sleep prevention: setEnabled, isEnabled, getStatus, addReason, removeReason, setKeepDisplayAwake

## Integrations

- `wakatime` - WakaTime CLI management: checkCli, validateApiKey

## Utilities

- `fonts` - Font detection
- `notification` - Desktop notifications, text-to-speech
- `devtools` - Developer tools: open, close, toggle
- `attachments` - Image attachment management
- `codexVisualization` - Codex `visualize` content references: load (builds and registers the isolated frame document; local agents only)
- `sketch` - Sketch Book store: create, list, get, readScene, writeScene, rename, delete, saveToProject. Every call goes through `getSketchService()` (`src/main/sketch/sketch-service.ts`), the same service the CLI's WS verbs call, and rejects while the `sketchBook` Encore Feature is off. A new sketch needs a live local agent as owner (SSH agents are refused). Desktop only: no `sketch:*` channel is on the web bridge allowlist. `onRemoteCommand` / `sendRemoteCommandResponse` carry the other direction on `remote:sketchCommand`: main asks the window that owns an agent to open a sketch tab or draw PNG/SVG for `maestro-cli sketch` (`src/main/sketch/sketch-renderer-bridge.ts`).
