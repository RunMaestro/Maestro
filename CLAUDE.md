# CLAUDE.md

Essential guidance for working with this codebase. This file is loaded into every session, so it holds only rules that apply to every task plus indexes that route to everything else. For detailed architecture, see [ARCHITECTURE.md](ARCHITECTURE.md). For development setup and processes, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation Index

None of these load automatically. Read the one that matches the task before you start; do not read them all.

| Document                                               | Read it before...                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [[CLAUDE-PATTERNS.md]]                                 | Touching process management, modals, themes, tabs, the execution queue, Auto Run, SSH spawns, error handling, or Encore gating. Also holds the debugging checklists |
| [[CLAUDE-IPC.md]]                                      | Adding or calling a `window.maestro.*` API                                                                                                                          |
| [[CLAUDE-PERFORMANCE.md]]                              | Performance-sensitive renderer work (React optimization, debouncing, batching) or capturing a perf trace                                                            |
| [[CLAUDE-WIZARD.md]]                                   | Editing the Onboarding Wizard, Inline Wizard, or Tour System                                                                                                        |
| [[CLAUDE-FEATURES.md]]                                 | Editing the Usage Dashboard, Document Graph, or Delegation Graph                                                                                                    |
| [[CLAUDE-AGENTS.md]]                                   | Adding or changing a provider, or looking up what a provider supports                                                                                               |
| [[CLAUDE-SESSION.md]]                                  | Touching the `Session` interface (the agent data model)                                                                                                             |
| [[CLAUDE-PLATFORM.md]]                                 | Anything path-, shell-, or OS-specific (Windows, Linux, macOS, SSH remote)                                                                                          |
| [[CLAUDE-CUE.md]]                                      | Editing `src/main/cue/` (architecture, dispatch flow, lifecycle, gotchas)                                                                                           |
| [[CLAUDE-PLUGINS.md]]                                  | Editing `src/main/plugins/` or `src/shared/plugins/` (tiers, sandbox, broker, capabilities, signing, trust model)                                                   |
| [[CLAUDE-SETTINGS.md]]                                 | Editing `src/renderer/components/Settings/` or adding a setting (style guide plus the registration checklist)                                                       |
| [FEDERATION.md](docs/agent-guides/FEDERATION.md)       | Adding or changing any agent or tab setting, or a feature that acts on an agent: every one needs a Federation decision (shared, personal, machine)                  |
| [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md)             | Integrating a new agent end to end                                                                                                                                  |
| [SMOKE-TEST.md](docs/agent-guides/SMOKE-TEST.md)       | Any "smoke test" request, or verifying a build or branch on a running app: the whole checklist, every time                                                          |
| [TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md) | Adding or modifying tests: what earns a test, picking `node-renderer` vs `jsdom`, shared mocks, and Windows/CI speed rules                                          |

---

## Before Writing New Code - Check Existing Utilities

**MANDATORY:** Before creating any new utility function, helper, hook, component, type, or constant, check the guide docs in `docs/agent-guides/` to see if it already exists. Duplicated code is the #1 source of maintenance burden in this codebase - there are already grep-verified instances of 20+ duplicate format helpers, 60+ ad-hoc mock factories, and 500+ manual modal-layer registrations. Don't add to the pile.

| Before creating...                                              | Check this guide first                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------- |
| Utility function (formatting, IDs, paths, strings)              | [SHARED-UTILS.md](docs/agent-guides/SHARED-UTILS.md)             |
| IPC handler or preload bridge                                   | [IPC-PATTERNS.md](docs/agent-guides/IPC-PATTERNS.md)             |
| Store action, selector, or hook                                 | [STATE-PATTERNS.md](docs/agent-guides/STATE-PATTERNS.md)         |
| Agent parser, storage, or error pattern                         | [AGENT-INFRA.md](docs/agent-guides/AGENT-INFRA.md)               |
| UI component, modal, or theme usage                             | [UI-PATTERNS.md](docs/agent-guides/UI-PATTERNS.md)               |
| Stat card, chart, sparkline, or input control                   | [WIDGET-LIBRARY.md](docs/agent-guides/WIDGET-LIBRARY.md)         |
| Test suite, mock, factory, or `jsdom` vs `node-renderer` choice | [TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md)           |
| Renderer service or constant                                    | [RENDERER-SERVICES.md](docs/agent-guides/RENDERER-SERVICES.md)   |
| Process spawning or listener                                    | [PROCESS-SYSTEM.md](docs/agent-guides/PROCESS-SYSTEM.md)         |
| Browser (web-desktop) UI, PWA, or touch hook                    | [WEB-MOBILE.md](docs/agent-guides/WEB-MOBILE.md)                 |
| CLI command or playbook feature                                 | [CLI-PLAYBOOKS.md](docs/agent-guides/CLI-PLAYBOOKS.md)           |
| CLI verb mirroring a point-and-click action                     | [CLI-UI-PARITY.md](docs/agent-guides/CLI-UI-PARITY.md)           |
| Group chat (or Symphony, a separate feature)                    | [GROUP-CHAT.md](docs/agent-guides/GROUP-CHAT.md)                 |
| Stats, analytics, or dashboard                                  | [STATS-ANALYTICS.md](docs/agent-guides/STATS-ANALYTICS.md)       |
| Prompt template or SpecKit/OpenSpec                             | [PROMPTS-SPECS.md](docs/agent-guides/PROMPTS-SPECS.md)           |
| Cue pipeline feature                                            | [CUE-PIPELINE.md](docs/agent-guides/CUE-PIPELINE.md)             |
| App lifecycle, updater, or power mgmt                           | [MAIN-LIFECYCLE.md](docs/agent-guides/MAIN-LIFECYCLE.md)         |
| Plugin, sandbox capability, or contribution                     | [PLUGIN-DEVELOPMENT.md](docs/agent-guides/PLUGIN-DEVELOPMENT.md) |
| React context, renderer type, or Symphony runner                | [REMAINING-SYSTEMS.md](docs/agent-guides/REMAINING-SYSTEMS.md)   |
| Release step, tag, bump, or announcement                        | [RELEASE-RUNBOOK.md](docs/agent-guides/RELEASE-RUNBOOK.md)       |
| Vulnerability report, advisory, CVE, or credit                  | [SECURITY-RUNBOOK.md](docs/agent-guides/SECURITY-RUNBOOK.md)     |
| Plugin media isolation or a bounded native tool                 | [PLUGIN-MEDIA-TOOLS.md](docs/agent-guides/PLUGIN-MEDIA-TOOLS.md) |
| Docs or site screenshot                                         | [SCREENSHOT-CAPTURE.md](docs/agent-guides/SCREENSHOT-CAPTURE.md) |
| Dataview query, vault index, or DataviewJS sandbox              | [DATAVIEW.md](docs/agent-guides/DATAVIEW.md)                     |
| Agent or tab setting, or an action on an agent                  | [FEDERATION.md](docs/agent-guides/FEDERATION.md)                 |
| Claude TUI dialog rule or harness rules pack                    | [HARNESS-RULES.md](docs/agent-guides/HARNESS-RULES.md)           |

### Commonly-reimplemented functions (do NOT add new copies)

This is the INDEX: one line per entry (name, canonical symbols, home file). If a name below matches what you are about to write, import the canonical one. The full entry for each (the failure it replaced, its invariants, and the traps that made the duplicates wrong) lives under the same title and group heading in [CANONICAL-UTILITIES.md](docs/agent-guides/CANONICAL-UTILITIES.md). Read that entry before extending or working around the utility: `grep -n "<entry title>" docs/agent-guides/CANONICAL-UTILITIES.md`.

Keep rationale OUT of this list. `npm run docs:verify` fails when an index line grows past one line of symbols and paths, or when an entry exists in only one of the two files.

#### Formatting, IDs, and pricing

- **ID generation:** `generateId()` in `src/renderer/utils/ids.ts`, `generateUUID()` in `src/shared/uuid.ts`
- **Browser relay text chunks:** `chunkBrowserRelayText()` in `src/shared/browserRelay.ts`
- **Shuffling a list:** `shuffle()`, `shuffleWithSeed(array, seed)` in `src/shared/shuffle.ts`
- **Cutting a spotlight hole in an overlay:** `getElementRect()`, `getSpotlightClipPath()` in `src/renderer/utils/spotlight.ts`
- **Format file size:** `formatSize()` in `src/shared/formatters.ts`
- **Format numbers:** `formatNumber()` (compact), `formatCount()` (exact), `formatCountNoun()` (exact count and its noun), `formatContextWindow()` (`128K`, `1M`) in `src/shared/formatters.ts`
- **Format tokens:** `formatTokens()`, `formatTokensCompact()`, `estimateTokenCount()`, `estimateTokensFromBytes()` in `src/shared/formatters.ts`
- **Model display names:** `formatModelDisplayName()` in `src/renderer/utils/modelFamily.ts`
- **Truncate prose without splitting a word:** `truncateAtWordBoundary()` in `src/shared/formatters.ts`
- **A history `summary` from free-form text, and the part of one a row renders:** `historySummaryLine()`, `historySummaryPreview()`, `clampHistoryEntry()` in `src/shared/history.ts`
- **Searching history entries:** `createHistorySearchMatcher()` in `src/shared/history.ts`
- **Format elapsed time:** `formatElapsedTimeColon()` in `src/shared/formatters.ts`
- **Humanized durations:** everything in `src/shared/duration.ts`: `humanizeDuration(ms, opts)` plus its presets (never another `Math.floor(ms / 86400000)` ladder)
- **Format profiling spans (ms):** `formatDuration()` in `src/shared/performance-metrics.ts` (NOT formatters.ts; perf traces only)
- **Format relative time:** `formatRelativeTime()` in `src/shared/formatters.ts`
- **Format a calendar day:** `formatCalendarDay()` in `src/shared/formatters.ts`
- **Local calendar day keys:** `toLocalYmd()`, `parseLocalYmd()`, `addLocalDays()`, `startOfLocalDay()` in `src/shared/localDay.ts`
- **Where a dashboard time range starts:** `getTimeRangeStart()` in `src/shared/statsTimeRange.ts` (re-exported from `src/main/stats/utils.ts`)
- **Format an hour of day:** `formatHourOfDay()` in `src/shared/formatters.ts`
- **Format cost:** `formatCost()` in `src/shared/formatters.ts`
- **The text of a group's pill:** `groupBadgeLabel(group)`, `GROUP_SHORT_LABEL_MAX_LENGTH` in `src/shared/formatters.ts`; `<GroupPill>` in `src/renderer/components/ui/GroupPill.tsx`; `withGroupShortLabel()` in `src/shared/groupAgentDefaults.ts` (never `abbreviateGroupName(group.name)` directly)
- **Timestamp for a generated file name:** `fileTimestampSlug(dateOrTimestamp?)` in `src/shared/formatters.ts`
- **Token pricing and Codex token totals:** `resolveModelPricing()` / `calculateModelCost()` / `priceModelSplits()` in `src/shared/modelPricing.ts`, `withCurrentPrices()` / `repriceableSplits()` in `src/shared/modelUsage.ts`, and `CodexTokenCounts` in `src/shared/codexTokenUsage.ts`
- **Summing a Codex session's tokens:** `CodexTokenCounts` in `src/shared/codexTokenUsage.ts`
- **Claude's cost and per-model usage for one turn:** `claudeTurnCost()`, `readClaudeTurnBaseline()`, `parseCostStateRow()` in `src/shared/claudeCostTracker.ts`
- **Live tokens-per-second rate:** `createThroughputTracker()`, `THROUGHPUT_WINDOWS_MS` in `src/shared/throughputRate.ts`
- **Tokens per second:** `extractClaudeSpeedSamples()`, `computeClaudeTokenSpeed()`, `CodexTokenSpeedTracker`, `StreamCallTimer`, `summarizeTokenSpeed()` in `src/shared/tokenSpeed.ts`; `formatTokensPerSecond()` in `src/shared/formatters.ts`
- **Usage, cost and message count of a Claude transcript:** `computeClaudeSessionUsage()`, `computeClaudeUsageWithSubagents()`, `readClaudeSubagentTranscripts()` in `src/shared/claudeSessionUsage.ts`; `countClaudeTranscriptMessages()` in `src/shared/claudeTranscriptMessages.ts`
- **Token usage of projects on another computer:** `projectTokenUsage()`, `collectProjectBreakdowns()` in `src/main/stats/token-usage/project-breakdowns.ts`; `collectRemoteBreakdowns()` in `src/main/stats/token-usage/remote-breakdowns.ts`; wire in `src/shared/projectTokenUsage.ts`
- **Lifetime usage totals (About's Global Statistics, `stats-lifetime`):** `getLifetimeUsage()` in `src/main/stats/lifetime-usage/lifetime-usage-service.ts`, `summarizeLifetimeUsage()` in `src/main/stats/lifetime-usage/lifetime-summary.ts`, `loadFirstUsedMs()` in `src/main/stats/lifetime-usage/first-used.ts`
- **Claude usage older than its transcripts (Claude Code's own counters):** `claudeCounterFileDays()`, `mergeClaudeCounterDays()`, `estimateFromClaudeCounters()` in `src/main/stats/lifetime-usage/claude-usage-counters.ts`

#### Paths, files, and strings

- **Path utilities:** `truncatePath()`, `getParentDir()`, `truncateCommand()`, `isAbsolutePath()`, `getBasename()`, `joinPath()` in `src/shared/formatters.ts`
- **Worktree path comparisons:** `normalizeWorktreePath()`, `isPathAtOrUnderRoot()` in `src/shared/worktreePaths.ts`
- **Empty transcript creation evidence:** `newEmptyTranscript()`, `consumeEmptyTranscriptCreation()` in `src/shared/sessionTranscript.ts`
- **An untrusted relative path that must stay inside a root:** `normalizeRootRelativePath()`, `isPathInsideRoot()` in `src/shared/pathContainment.ts`
- **A path from outside that must not reach `.git` (or any name a file system folds):** `hasGitMetadataSegment()`, `foldPathSegment()` in `src/shared/pathContainment.ts`
- **Whether a path stays inside a root once symlinks resolve (main):** `resolvePathInRealRoot()`, `isPathWithin()`, `foldPathCase()` in `src/main/utils/real-path-containment.ts`; `realpathThroughAncestor()` in `src/shared/pathUtils.ts`
- **A performance trace path a caller hands in (Feedback attach, discard):** `checkFeedbackTraceBundle()`, `feedbackTraceBundlePath()`, `recordFeedbackTraceBundle()`, `forgetFeedbackTraceBundle()` in `src/main/profiling/feedback-trace.ts`
- **Remote worktree aliases:** `resolveWorktreeAliasesRemote()` in `src/main/utils/remote-git.ts`
- **Safe remote file writes and links:** `writeFileAtomicRemote()`, `createExclusiveRemote()`, `lstatRemote()`, `realpathRemote()`, `readlinkRemote()`, `symlinkRemote()` in `src/main/utils/remote-fs.ts`
- **Remote native directory names:** `readDirNamesRemote()` in `src/main/utils/remote-fs.ts`
- **A path the user typed on the CLI:** `resolveCliPath(input)` in `src/cli/utils/parse.ts`
- **Reading standard input in a CLI verb:** `readStdinText()`, `readStdinIfReady(timeoutMs?)`, `isStdinTerminal()` in `src/cli/services/stdin.ts` (never a bare `fs.readFileSync(0)` for input nobody was told to pipe)
- **The per-agent setting flags of a CLI verb (`--model`, `--env`, `--tier`, ...):** `buildConfigPatch()`, `buildSshPatch()`, `hasSshFlags()` in `src/cli/services/agent-setting-flags.ts`; peers in `peer-flags.ts`
- **A yes/no question on the terminal in a CLI verb:** `confirmOnTerminal(question)`, `canPrompt()` in `src/cli/utils/confirm.ts` (asks only when both ends are a terminal; a script passes `--yes`)
- **A bridge round trip in a CLI verb (send, read the reply, exit with the right code):** `sendBridgeCommand()`, `failCommand(message, json?, code?)` in `src/cli/services/session-command.ts` (never another private `fail()` / `send()`)
- **An image file the user named on the CLI:** `readCliImageFile(input, maxBytes)` in `src/cli/utils/imageFiles.ts`
- **Classifying a file by extension:** `getFileCategory()`, `isPreviewableFile()`, `matchesFileCategory()`, `getFileExtension()` in `src/shared/fileCategories.ts`
- **Whether text content looks binary (a NUL, or many control characters):** `isBinaryContent()` in `src/shared/fileKinds.ts`, beside `isBinaryExtension()`
- **Opening a caller's local path or `file:` URL with the OS (never launching it):** `openLocalPath()`, `isLaunchableLocalPath()`, `openExternalUrl()` in `src/main/utils/open-local-path.ts`, over `isLaunchableFile()` in `src/shared/fileCategories.ts`
- **A `file://` URL to a path and back (incl. Windows drives):** `fileUrlToPath(href)`, `pathToFileUrl(path)`, `windowsDrivePathToFileUrl(path)` in `src/renderer/utils/openFileUrl.ts`.
- **Reading a zip from disk:** `readZipArchive()`, `extractZipTo()`, `isUnsafeZipEntryName()` in `src/main/utils/zip-archive.ts` (never `adm-zip`)
- **A file handed back as a marker instead of its bytes (parquet, SQLite):** `createPreviewMarkerCodec()`, `utf8ToHex()`, `hexToUtf8()` in `src/shared/previewMarker.ts`
- **How many bytes a directory occupies:** `directoryBytes(target)` in `src/main/utils/directory-size.ts`
- **Parsing a base64 data URL (an image payload):** `parseBase64DataUrl()`, `mediaSubtype()` in `src/shared/dataUrl.ts` (never a `base64,(.+)$` capture)
- **Guarding a serialized JSON payload before it overwrites a file:** `assertSerializedJsonIsSafe(serialized, target)` in `src/shared/jsonUtils.ts`
- **Writing a JSON file atomically from synchronous code:** `atomicWriteJsonSync(filePath, value, opts?)` in `src/shared/atomicJsonSync.ts` (the async twin is `atomicWriteJson()` in `src/main/utils/atomic-json-store.ts`)
- **UTF-8 size of a JSON payload (a message size cap):** `serializedJsonByteLength(value)` in `src/shared/jsonUtils.ts`
- **Deterministic JSON (same value, same text):** `canonicalJson(value)` in `src/shared/canonicalJson.ts` (never hash or compare `JSON.stringify` output)
- **Redacting secrets from text you persist or show:** `redactSecrets(text, opts?)`, `passesLuhn()`, `SCREEN_REDACTION_OPTIONS` in `src/shared/redactSecrets.ts`
- **Encoding answers to provider questions:** `encodeQuestionAnswer()`, `hasAnswer()`, `QuestionForAnswer`, `QuestionSelection` in `src/shared/questionAnswer.ts`
- **A terminal screen kept beside a failure message, and an error message shown inline:** `formatFailureScreen()`, `inlineErrorText()`, `withoutFailureScreen()` in `src/shared/failureScreen.ts`
- **An Error in a log entry or JSON payload:** `serializeError()`, `toLoggableData()` in `src/shared/serializeError.ts`
- **An ssh run that never reached the host (exit 255):** `isSshConnectionFailure()`, `describeSshUnreachable()` in `src/shared/sshConnection.ts`
- **Telling the user an SSH remote went down:** `noteSshExit()`, `checkSshRemote()`, `noteHostConnection()`, `checkRemoteLink()`, `noteHostedAgentsChanged()` in `src/main/ssh-reachability.ts`; run one-shot remote commands with `execSshCommand()` in `src/main/utils/ssh-command-builder.ts`
- **Strip ANSI / collapse progress overwrites:** `stripAnsiCodes()`, `processCarriageReturns()` in `src/shared/stringUtils.ts`
- **Making untrusted text safe to print or show verbatim:** `stripControlCharacters()` in `src/shared/stringUtils.ts` (escapes, CR, C0/C1 controls, bidirectional overrides)
- **One line of untrusted text, safe to show:** `safeExcerpt()`, `EXCERPT_SCAN_CHARS` in `src/shared/safeExcerpt.ts` (controls and bidi removed, secrets redacted, backticks stripped for data, line breaks marked)
- **Normalized edit similarity:** `normalizedEditSimilarity()` in `src/shared/stringUtils.ts`
- **Preparing text for speech:** `prepareSpeechText()` in `src/shared/acappella/speech-text.ts`
- **Speech recognition vocabulary:** `normalizeSpeechVocabulary()`, `buildSpeechVocabulary()` in `src/shared/acappella/speech-vocabulary.ts`; `correctSpeechVocabulary()` in `src/main/local-models/speech-vocabulary.ts`
- **Showing untrusted text a person must approve (hidden characters marked):** `revealHiddenCharacters()` in `src/shared/stringUtils.ts`
- **Collapsing runs of whitespace to compare two texts:** `collapseWhitespace()` in `src/shared/stringUtils.ts`
- **Lines added and removed by a save:** `countLineChanges(before, after)` in `src/shared/lineChanges.ts`
- **Matching error patterns against an agent's exit output:** `stripJsonEventLines()` in `src/shared/agentErrorPatterns.ts`
- **Reading what a TUI painted from a raw capture:** `replayTerminalScreen(raw)`, `capturedAlternateScreen(raw)` in `src/maestro-p/screen-replay.ts`
- **Loading a LOCAL file tree:** `walkLocalFileTree()` in `src/main/utils/file-tree-walk.ts`, wrapped by `loadFileTree()` in `src/renderer/utils/fileExplorer.ts`
- **Counting a LOCAL directory's files, folders and bytes:** `createDirectorySizeReader()` in `src/main/utils/directory-size.ts`, over `walkDirectorySize()` in `src/main/utils/directory-size-walk.ts`
- **Telling the Files panel a file appeared or vanished:** `requestFileTreeRefresh(sessionId)` in `src/renderer/utils/fileTreeRefresh.ts` (renderer) and `nudgeFileTreeForPaths(paths)` in `src/cli/services/file-tree-refresh.ts` (CLI)
- **When the Files panel refreshes on its own:** `fileTreeAutoRefreshSeconds(session)`, `DEFAULT_FILE_TREE_AUTO_REFRESH_SECONDS` in `src/renderer/components/FileExplorerPanel/hooks/useAutoRefresh.ts`
- **Whether an absolute path exists, from render code:** `checkPathExists()` in `src/renderer/utils/fileLinks/pathExistence.ts`, `usePathExistence(sshRemoteId?)` in `src/renderer/hooks/utils/usePathExistence.ts` (async-filled cache; `remarkFileLinks` links a spaced absolute path only once it exists)
- **Finding the file a markdown embed points at:** `resolveEmbedCandidates()`, `findFirstExistingPath()`, `parseEmbedAltSize()` in `src/renderer/utils/fileLinks/embedResolution.ts`
- **Delete the file the user is previewing:** `requestFileDeletion()` in `src/renderer/services/fileDeletion.ts`
- **A file action that hands a file to this machine (open, reveal, play, save a copy):** `openFileInDefaultApp()`, `revealInFileManager()`, `openFolderInFileManager()`, `openFileInMaestroBrowser()`, `saveCopyOfFile()`, `resolveOpenSource()`, `fetchLocalCopy()` in `src/renderer/services/fileActions.ts`
- **Saving an opened copy of a remote file back to the remote:** `createRemoteCopyWriteBack()`, `keptVersionPath()`, `REMOTE_COPY_WRITE_BACK_MAX_BYTES` in `src/main/utils/remote-copy-write-back.ts`; `replaceFileRemoteIfUnchanged()`, `sha256FileRemote()` in `src/main/utils/remote-fs.ts`
- **Sending opened remote copies' unsent saves before the app quits:** `flushRemoteCopyWriteBack()`, `pendingRemoteCopyWrites()` in `src/main/ipc/handlers/filesystem.ts`; `REMOTE_WRITE_FLUSH_MAX_MS`, `REMOTE_WRITE_REPORT_MAX_MS` in `src/main/app-lifecycle/quit-handler.ts`
- **Counting a folder's files for the Files panel footer (SSH on the remote, local on a worker):** `treeTotalsRemote()`, `caseFoldedFindGlob()` in `src/main/utils/remote-fs.ts`; `createDirectorySizeReader()` in `src/main/utils/directory-size.ts`
- **A Browse button on a folder or file field:** `pickDirectory()`, `pickFile()`, `pathPickerRemoteId(session)`, `fileOpRemoteId()` in `src/renderer/services/pathPicker.ts`; `<PathPickerModal>`, `<PathPickerHost>` in `src/renderer/components/PathPicker/PathPickerModal.tsx`
- **Which SSH remote an agent's files are on (renderer):** `getSessionSshRemoteId(session)`, `isSessionRemote(session)` in `src/renderer/utils/sessionHelpers.ts`

#### Main process: stores, persistence, platform

- **Hosting untrusted content in an isolated `<webview>` guest:** `hardenIsolatedGuestSession()`, `hardenIsolatedGuestWebPreferences()`, `attachIsolatedGuestSecurity()`, `isolatedGuestDocument()` in `src/main/utils/isolated-guest.ts`; `isDetachedWebviewError()` in `src/renderer/utils/webviewErrors.ts`
- **Web permissions on a browser-tab session:** `hardenBrowserTabSession()`, `isBrowserTabPermissionGranted()` in `src/main/app-lifecycle/guest-webview-security.ts`
- **Whether a Coworking browser op skips the interaction gate and per-call approval:** `isUngatedBrowserOp(kind)`, `UNGATED_BROWSER_OP_KINDS` in `src/shared/coworkingBrowser.ts`
- **One log entry as one JSON line (`--log-format json`):** `formatJsonLogLine()`, `buildJsonLogLine()`, `JSON_LOG_ID_FIELDS` in `src/shared/jsonLogLine.ts`
- **A CLI verb that needs the desktop app, when the app is absent:** `exitIfMaestroNotRunning(error, options)` / `failFromError()` in `src/cli/services/session-command.ts`, over `MaestroNotRunningError`
- **An explicit data directory on a CLI verb (`--data-dir`):** `applyDataDirOption()`, `requireDataDirOrExit()` in `src/cli/services/data-dir-option.ts` (sets `MAESTRO_USER_DATA` so every reader agrees; never creates the folder)
- **Reading or writing `maestro-agent-configs.json` without Electron:** `readAgentConfigsStoreFile(dataDir)`, `writeAgentConfigsStoreFile()` in `src/main/stores/agent-configs-store-file.ts`
- **Reading or writing `maestro-sessions.json` without Electron:** `readSessionsStoreFile(dataDir)`, `writeSessionsStoreFile()` in `src/main/stores/sessions-store-file.ts`
- **Maestro's data directory, without Electron:** `resolveUserDataDir(options?)`, `assertUserDataDirExists(dir)` in `src/shared/userDataDir.ts`
- **Electron's userData directory from main code a worker thread also loads:** `getAppUserDataDir()` in `src/main/utils/app-user-data.ts`
- **Where the synced stores live (custom Storage Location):** `resolveSyncDir(userDataDir)`, `isValidSyncPath()`, `BOOTSTRAP_STORE_FILE` in `src/shared/syncPath.ts`; the CLI's `getSyncDir()`, `getSyncDirFallbackReason()` in `src/cli/services/storage.ts`
- **Deferred main-process store persistence:** `deferStoreWrites()` in `src/main/stores/deferred-writes.ts`, `flushPendingSessionWrites()` in `src/main/stores/instances.ts`
- **Serving conf `get()` without re-reading the file:** `cacheStoreReads()`, `readDotPath()` in `src/main/stores/cached-reads.ts`
- **Rewriting a large `{ key: [...] }` JSON store file:** `serializeWithMemoizedArray(data, memoKey)`, `encodeWithMemoizedArray(data, memoKey)` in `src/shared/memoizedJsonSerialize.ts`
- **Keeping an agent's file-tree scan out of storage and off the wire:** `withoutFileTreeCache()`, `holdsFileTreeCache()`, `unloadedFileTreeState()` in `src/shared/fileTreeCache.ts`
- **Recovering from a store file that is not JSON:** `createStoreDeserializer()`, `corruptStorePath()`, `quarantineCorruptStore()` in `src/main/stores/corrupt-store-recovery.ts` (never `clearInvalidConfig`)
- **A JSON store file only the main process writes (read once, one queue, atomic replace):** `createJsonStoreFile()` in `src/main/utils/json-store-file.ts`
- **Whether a SQLite error means the database file is damaged:** `isSqliteCorruptionError()` in `src/shared/sqliteErrors.ts`
- **Telling a person SQLite found the database busy:** `isSqliteBusyError()` in `src/shared/sqliteErrors.ts`; `reportSqliteBusy()`, `describeSqliteBusy()`, `sqliteBusyMessage()` in `src/main/sqlite/sqlite-connection.ts`
- **Whether a file is really a SQLite database:** `hasSqliteHeader()`, `isSqliteCandidateFile()`, `isSqlitePreviewMarker()` in `src/shared/sqlite/preview.ts`; `isSqliteDatabaseFile()` in `src/main/sqlite/sqlite-detect.ts`
- **Opening a user's SQLite database to read it:** `openSqliteDatabase()`, `getSqliteDatabase()`, `closeAllSqliteDatabases()` in `src/main/sqlite/sqlite-database.ts`; a second connection via `openReadOnlySqliteConnection()` in `src/main/sqlite/sqlite-connection.ts`
- **A SQLite database's header facts and integrity check:** `readSqliteDatabaseSummary()` in `src/main/sqlite/sqlite-summary.ts`; `checkSqliteIntegrity()` in `src/main/sqlite/sqlite-integrity.ts`; `sqliteSummaryFacts()`, `formatSqliteIntegrity()` in `src/shared/sqlite/summary.ts`
- **Listing a SQLite database's tables, views, indexes, and triggers:** `listSqliteObjects()`, `readSqliteObjectStats()`, `readAllSqliteObjectStats()` in `src/main/sqlite/sqlite-objects.ts`; `groupSqliteObjects()`, `formatSqliteRowCount()` in `src/shared/sqlite/objects.ts`
- **Putting a table or column name into SQLite SQL text:** `quoteSqliteIdentifier()`, `sqliteIdentifierForSql()`, `isSqliteKeyword()` in `src/shared/sqlite/sql.ts`
- **Reading a window of a SQLite table's rows (LIMIT/OFFSET, server-side sort):** `readSqliteRows()` in `src/main/sqlite/sqlite-rows.ts`; `formatSqliteCell()`, `formatSqliteRecordValue()` in `src/shared/sqlite/cells.ts`
- **Counting a SQLite table's rows (a converging count):** `countSqliteRows()`, `countAllSqliteRows()` in `src/main/sqlite/sqlite-count.ts`; `sqliteConvergingRowTotal()` in `src/shared/sqlite/objects.ts`
- **Filtering a SQLite table's rows (a parameterised WHERE):** `buildSqliteFilter()`, `compileSqliteFilter()`, `sqliteRegexpTest()` in `src/shared/sqlite/filter.ts`
- **Reading a SQLite object's columns, keys, and CREATE SQL:** `readSqliteObjectSchema()`, `readSqliteColumnCatalog()` in `src/main/sqlite/sqlite-schema.ts`; `sqliteColumnAffinity()`, `formatSqliteForeignKey()` in `src/shared/sqlite/schema.ts`
- **Saving a SQLite BLOB to a file:** `saveSqliteBlob()`, `readSqliteBlob()` in `src/main/sqlite/sqlite-blob.ts`; `formatSqliteBlobHex()`, `sqliteBlobFileName()` in `src/shared/sqlite/cells.ts`
- **Whether a tab may write to a SQLite database (the "Enable editing" unlock):** `enableSqliteEditing()`, `disableSqliteEditing()`, `requireSqliteEditing()` in `src/main/sqlite/sqlite-editing.ts`
- **Starting a write to a SQLite database (backup before the first write):** `beginSqliteWrite()`, `beginSqliteWorkerWrite()` in `src/main/sqlite/sqlite-editing.ts`; `ensureSqliteBackup()`, `sqliteBackupPath()` in `src/main/sqlite/sqlite-backup.ts`
- **Whether a SQLite table's rows can be edited, and how an edit names a row:** `resolveSqliteEditability()`, `reachableRowidAlias()`, `sqliteRowKeyCondition()` in `src/main/sqlite/sqlite-identity.ts`; `formatSqliteEditability()`, `sqliteEditabilityLabel()` in `src/shared/sqlite/schema.ts`
- **Changing one cell of a SQLite table (the single-row UPDATE):** `updateSqliteCell()` in `src/main/sqlite/sqlite-row-edit.ts`; `sqliteCellEditRefusal()`, `sqliteCellEditValue()`, `sqliteCellEditValueProblem()`, `sqliteRowKeyAt()` in `src/renderer/components/SqliteViewer/sqliteCellEdit.ts`
- **Inserting or deleting one row of a SQLite table (the single-row INSERT and DELETE):** `insertSqliteRow()`, `deleteSqliteRow()` in `src/main/sqlite/sqlite-row-edit.ts`; `sqliteInsertValues()`, `sqliteInsertColumns()` in `src/renderer/components/SqliteViewer/sqliteRowInsert.ts`
- **Refusing a write to a SQLite row that changed since it was read:** `sqliteRowVersion()`, `registerSqliteRowVersion()`, `sqliteRowVersionExpression()`, `sqliteRowVersionParam()` in `src/main/sqlite/sqlite-row-version.ts`; `sqliteStaleRowMessage()`, `isSqliteStaleRowMessage()` in `src/shared/sqlite/schema.ts`
- **Undoing the last write to a SQLite table:** `undoSqliteEdit()` in `src/main/sqlite/sqlite-row-edit.ts`; `sqliteUndoLabel()`, `sqliteUndoOutcome()`, `sqliteUndoUnavailableMessage()` in `src/shared/sqlite/undo.ts`; `isSqliteUndoChord()` in `src/renderer/components/SqliteViewer/sqliteUndo.ts`
- **What a column's affinity does to a value written into it (refuse, never store converted):** `sqliteStoredValueProblem()`, `sqliteRowidValueProblem()`, `isNumericSqliteAffinity()` in `src/shared/sqlite/affinity.ts`; `sqliteNumberTextProblem()` in `src/shared/sqlite/filter.ts`
- **Running a read-only SQL statement a person wrote:** `runSqliteQuery()`, `cancelSqliteQuery()` in `src/main/sqlite/sqlite-query.ts`; `sqliteQueryRefusal()`, `sqliteQueryParameters()`, `sqliteQueryBinding()` in `src/shared/sqlite/query.ts`; `startSqliteWorkerTask()` in `src/main/sqlite/sqlite-worker-runner.ts`
- **Dry-running a SQLite statement (what it is, what it would change, nothing changed):** `classifySqliteStatement()`, `sqliteSchemaChanges()`, `formatSqliteDryRun()`, `sqliteDryRunRefusal()` in `src/shared/sqlite/dryRun.ts`; `beginSqliteWorkerTrial()` in `src/main/sqlite/sqlite-editing.ts`
- **An explicit SQLite transaction (Begin, statements in it, Commit or Roll back):** `beginSqliteTransaction()`, `runInSqliteTransaction()`, `endSqliteTransaction()` in `src/main/sqlite/sqlite-transaction.ts`; `sqliteTransactionEndReason()` in `src/shared/sqlite/transaction.ts`
- **Where a SQLite query error points in the statement:** `sqliteQueryErrorLocation()`, `sqliteSyntaxErrorOffset()`, `withSqliteErrorOffset()`, `splitSqliteErrorOffset()` in `src/shared/sqlite/queryError.ts`; `sqliteTokens()` in `src/shared/sqlite/tokens.ts`
- **Reading a SQLite query plan (`EXPLAIN QUERY PLAN` as a tree):** `sqliteQueryPlanSteps()`, `formatSqliteQueryPlan()`, `sqliteQueryPlanStepKind()` in `src/shared/sqlite/plan.ts`
- **A SQLite database's query history:** `readSqliteQueryHistory()`, `forgetSqliteQueryHistory()`, `getSqliteQueryHistory()` in `src/main/sqlite/sqlite-query-history.ts`; `addSqliteQueryHistoryRun()`, `formatSqliteQueryHistoryOutcome()` in `src/shared/sqlite/history.ts`
- **A SQLite database's statement log (every write):** `logSqliteStatement()`, `readSqliteStatementLog()`, `onSqliteStatementLogged()` in `src/main/sqlite/sqlite-statement-log.ts`; `sqliteRowWriteStatement()`, `sqliteStatementLogStanding()` in `src/shared/sqlite/statementLog.ts`
- **Writing rows to CSV or JSON Lines (a data viewer's Export):** `createTabularRowEncoder()`, `csvField()`, `tabularExportFormatForPath()`, `TABULAR_EXPORT_FILE_FILTERS` in `src/shared/tabularExport.ts`; a SQLite result via `exportSqliteQuery()` in `src/main/sqlite/sqlite-query.ts`
- **A main-process resource the renderer addresses by handle, closed when idle:** `createIdleHandleRegistry()` in `src/main/utils/idle-handle-registry.ts`
- **Memory and CPU of a process tree:** `readProcessTreeUsage(roots)`, `summarizeProcessTrees()` in `src/main/utils/process-usage.ts`, over `descendantsOf()` in `src/shared/maestro-lib/control/process-tree.ts`
- **What Maestro costs this computer (Application Stats):** `collectAppStats()` in `src/main/app-stats.ts`, `collectLocalModelResources()` in `src/main/local-models/resource-report.ts`; `AppStatsSnapshot` in `src/shared/appStats.ts`
- **Parsing a session transcript in the main process:** `runTranscriptParse(task)` in `src/main/transcript-parse/transcript-parse-pool.ts`, task bodies in `transcript-parse-tasks.ts`
- **Reading a page of a transcript's messages:** `forEachJsonlLine()`, `readFirstJsonlLine()` in `src/main/utils/jsonl-stream.ts`, feeding `MessagePageCollector` in `src/main/storage/base-session-storage.ts`
- **Reading a transcript Codex compressed (`.jsonl.zst`):** `forEachJsonlLine()`, `readTranscriptText()`, `transcriptFileStem()`, `uniqueTranscriptFiles()` in `src/main/utils/jsonl-stream.ts`
- **Reading a transcript file that may be missing or unreadable:** `forEachLocalTranscriptLine()`, `readLocalTranscript()`, `readRemoteTranscript()`, `isMissingFileError()`, `isMissingRemoteFile()` in `src/main/storage/transcript-read.ts`
- **A cache derivation upgrade that survives being killed:** `isDerivationStale()`, `accumulateUpgradeBaseline()`, `finishDerivationUpgrade()` in `src/main/utils/statsCache.ts`; `createCacheCheckpointer()` in `src/main/utils/cache-checkpointer.ts`
- **Showing the progress of a long scan:** `withStatsIndexing()` in `src/main/stats/stats-indexing.ts`, `summarizeStatsIndexing()` in `src/shared/statsIndexing.ts`, drawn by `<StatsIndexingHost>`
- **Context and grouping on Sentry events:** `v8OomFingerprint()` in `src/shared/sentryGrouping.ts`; `sentryUserForInstallation()`, `workContextTags()`, `agentInventoryTags()` in `src/shared/sentryContext.ts`; `setSentryScopeTags()`, `noteSentryWorkReasons()`, `noteSentryAgentInventory()` in `src/main/utils/sentry.ts`
- **Sealing a file with the key the OS holds for the app:** `safeStorageSeal(safeStorage)`, `obscuringSeal()`, `SealProvider`, `SafeStorageLike` in `src/main/utils/safe-storage-seal.ts`
- **Proving a sealed file is the newest one (rollback and deletion):** `createKeyringAnchor(service, account)`, `AnchorStore`, `keyringAnchor()`, `noAnchor()` in `src/main/utils/keyring-anchor.ts`
- **A per-device state file that holds a secret:** `createPrivateStateFile()`, `sealSecret()`, `unsealSecret()`, `isStoredSecret()`, `SealedSecretError` in `src/main/utils/sealed-state-file.ts`; `SecretStorage`, `describeSecretStorage()` in `src/shared/secretStorage.ts`
- **Writing a Claude session's origin record:** `setClaudeSessionOrigin()`, `mergeClaudeSessionOrigin()` in `src/main/storage/claude-session-origins.ts`
- **Which store holds a provider session's origin record:** `sessionOriginStoreFor()` in `src/shared/sessionOriginStore.ts`
- **Recording or reading the User Journey:** `sanitizeJourneyUrl()`, `formatJourneyLine()`, `parseJourneyJsonl()` in `src/shared/userJourney.ts`; `appendJourneyEntry()` in `src/main/user-journey-manager.ts`; `recordJourney()` in `src/renderer/services/userJourney.ts`
- **What happened around an agent, in time order (the timeline):** `readTimeline()` in `src/shared/maestro-lib/store/read-timeline.ts`; `selectTimelineEvents()`, `formatTimelineLine()`, `timelineFollowUps()` in `src/shared/timeline.ts`; `findHistoryEntries()` in `src/shared/maestro-lib/store/read-history.ts`
- **A project's shared History (`.maestro/history/history-<label>.jsonl`):** `appendSharedHistoryEntry()`, `readSharedHistoryEntries()`, `hostSharedHistoryLabel()` in `src/shared/maestro-lib/store/shared-history.ts`; `filterHistoryEntries()`, `mergeEntriesById()` in `src/shared/history.ts`
- **Whether an agent shares its History into the project folder:** `sharesHistoryInProject()`, `withHistorySharedInProject()` in `src/shared/historySharing.ts`; `withOwnHostAsLocal()` in `src/shared/history.ts`
- **A `--since` / `--until` time the user typed (`30m`, `2h`, `1w`, ISO, epoch):** `parseTimeInput()`, `parseDurationInput()` in `src/shared/timeInput.ts`
- **Serializing async work on one entity:** `createKeyedWriteQueue()` in `src/shared/keyedWriteQueue.ts` (main imports it via `src/main/utils/atomic-json-store.ts`)
- **Serializing a read-modify-write across PROCESSES:** `withDirectoryLock(lockDir, fn, opts?)`, `sleepSync(ms)` in `src/shared/directoryLock.ts` (for a file the app AND `maestro-cli` write; `createKeyedWriteQueue()` covers one process only)
- **Capping stored tool output:** `compactToolOutput()`, `compactToolInput()`, `compactSessionToolOutputs()`, `compactLogToolOutputs()` in `src/shared/toolOutput.ts`
- **Merging browser-deferred conversations:** `projectWebSession()`, `readDeferredContent()`, `mergeDeferredSessionContent()`, `keepHostTabLogs()` in `src/main/stores/deferred-session-content.ts`, over `mergeDeferredItems()`, `mergeDeferredLogs()`, `trimPersistedLogs()` in `src/shared/deferredSessionContent.ts`
- **Capping a stored AI tab transcript (a document chat keeps all of it):** `trimPersistedTabLogs(tab, logs)`, over `trimPersistedLogs()` in `src/shared/deferredSessionContent.ts`
- **Turning Live mode (the web interface) or Remote Control (its tunnel) on or off:** `getLiveModeController()`, `createLiveModeController()` in `src/main/web-server/live-mode.ts`; wire types in `src/shared/liveMode.ts`
- **Asking a renderer window a question from main (request, reply, timeout):** `requestFromRenderer(win, channel, { fallback, parse, timeoutMs, args })` in `src/main/web-server/callbacks/remoteRequest.ts`
- **The delivery receipt of a remote command (claim, outcome, handover):** `requestRemoteCommandReceipt(win, args, { outcomeTimeoutMs })` in `src/main/web-server/callbacks/remoteCommandReceipt.ts`; `RemoteCommandReceipt`, `parseRemoteCommandReceipt()` in `src/shared/remoteCommandReceipt.ts`
- **HTTP request from the main process:** `fetchWithTimeout()`, `fetchWithBodyTimeout()`, `isFetchTimeoutError()` in `src/main/utils/fetchWithTimeout.ts` (never a bare `fetch()`)
- **Sampling the main process's runtime to disk (opt-in, macOS):** `startMainRuntimeDiagnostics()` in `src/main/utils/main-runtime-diagnostics.ts`
- **Choosing a port for a local server:** `pickFreePort(host)`, `probePort(port, host)`, `isTcpPort()` in `src/main/utils/tcp-port.ts` (choose once and persist; never move a persisted port)
- **A size-capped log file for a supervised process:** `openCappedLogFile(path, { maxBytes?, onError? })`, `readCappedLogTail()` in `src/main/utils/capped-log-file.ts`
- **Showing a process log in the System Log Viewer (a source pill):** `LOG_SOURCES`, `parseLogSourceEntries()` in `src/shared/logSources.ts`; `readLogSource()` in `src/main/log-sources.ts`; `useLogFileSources()` in `src/renderer/hooks/utils/useLogFileSources.ts`; `openLogViewer()` in `src/renderer/stores/modalStore.ts`
- **Running and reaching the Maestro model server (`llama-server`):** `startModelServer()`, `stopModelServer()`, `getModelServerStatus()`, `ensureModelServerFor(modelId)` in `src/main/local-models/server/supervisor.ts`; `getModelServerReport()`, `installModelServerEngine()` in `server/service.ts`
- **Which `llama-server` build a platform gets:** `selectServerBuild(platform, arch, choice)`, `availableServerBuildChoices()`, `LLAMA_SERVER_RELEASE` in `src/shared/local-models/server-engine.ts` (never a second platform table)
- **What the model server keeps between launches (port, bind, key):** `readModelServerConfig()`, `ensureModelServerPort()`, `writeModelServerSettings()`, `ensureModelServerKey()`, `rotateModelServerKey()` in `src/main/local-models/server/config-store.ts`
- **What the model server is started with (presets file, command line, environment):** `collectServerModels()`, `renderModelServerPresets()`, `buildModelServerArgs()`, `modelServerEnvironment()`, `serverContextSize()` in `src/main/local-models/server/presets.ts`
- **Where the model server's engine is installed and whether it is really there:** `installedServerBinary()`, `isServerEngineInstalled()`, `isServerEngineStale()`, `readServerEngineManifest()`, `removeServerEngine()` in `src/main/local-models/server/engine-store.ts`
- **What the installed engine computes on (GPU or CPU):** `classifyAcceleratorProbe()`, `parseListDevices()`, `acceleratorLabel()`, `serverAcceleratorProblemMessage()` in `src/shared/local-models/server-accelerator.ts`; `checkServerAccelerator()`, `recheckServerAccelerator()` in `server/accelerator.ts`
- **The model server's shared vocabulary (bind modes, status, report, endpoint reference):** `MODEL_SERVER_BINDS`, `ModelServerStatus`, `ModelServerReport`, `modelServerBaseUrl()`, `modelServerEndpoint()`, `MODEL_SERVER_ENDPOINT_ID` in `src/shared/local-models/model-server.ts`
- **Whether a model fits this computer (Fits / Tight / Too large):** `modelFit()`, `describeHardwareProfile()`, `hardwareProfileStat()`, `hardwareFitCaveat()`, `MODEL_FIT_LABELS` in `src/shared/local-models/model-fit.ts`; `resolveHardwareProfile()` in `src/main/local-models/hardware.ts`
- **Grouping and badging models in the Library:** `groupLocalModelsForLibrary()`, `localModelLibrarySection()`, `localModelRoleBadges()`, `recommendedLocalModelsForHardware()`, `LOCAL_MODEL_LIBRARY_SECTIONS`, `CLOUD_ONLY_NOTE` in `src/shared/local-models/library.ts`
- **The model server on a renderer surface:** `useModelServer()`, `MODEL_SERVER_POLL_MS` in `src/renderer/hooks/localModels/useModelServer.ts` (report, install progress and the card's actions; mounting starts nothing)
- **Naming where a model choice lives in Settings (in a message or error):** `modelsSettingsLocation(panel, section?)`, `taskAssignmentLocation(taskId)`, `parseModelsSettingsSubTab()`, `MODELS_SETTINGS_PANELS` in `src/shared/local-models/settings-location.ts`
- **Cards of the Models settings tab:** `<CardButton>`, `<CardRowTitle>`, `<CardWarning>` in `src/renderer/components/Settings/tabs/LocalModelsTab/CardButton.tsx` and `CardParts.tsx`
- **A model the user adds from Hugging Face:** `previewHuggingFaceModel()`, `addHuggingFaceModel()`, `removeUserLocalModel()` in `src/main/local-models/user-models.ts`; `userLocalModelEntry()`, `parseUserLocalModels()` in `src/shared/local-models/user-models.ts`; `allLocalModels()` in `model-catalog.ts`
- **Where model files are downloaded from (a Hugging Face mirror):** `resolveDownloadBase()`, `rebaseSourceUrl()`, `downloadBaseProblem()` in `src/shared/local-models/download-base.ts`; `currentDownloadBase()` in `src/main/local-models/download-base.ts`
- **Async results cached by key for a window (in-flight shared, failures dropped):** `createTtlPromiseCache(ttlMs, keep?, { failureTtlMs }?)` in `src/main/utils/ttl-promise-cache.ts`
- **A git query the UI polls in the background:** `execGitReadOnly()`, `isGitTimeout()`, `READ_ONLY_GIT_TIMEOUT_MS` in `src/main/utils/remote-git.ts`
- **A ref or branch a caller hands to git:** `gitRefArgProblem()` in `src/shared/gitUtils.ts` (a caller's path goes after `--`)
- **SSH remote lookup:** `getSshRemoteById()` in `src/main/stores/getters.ts`
- **Yielding to the event loop during long main-process work:** `yieldToEventLoop()` in `src/main/utils/concurrency.ts`
- **Capping how many async tasks run at once (a semaphore):** `ConcurrencyLimiter`, `mapWithConcurrency()` in `src/main/utils/concurrency.ts`
- **Platform detection:** `isWindows()`, `isMacOS()`, `isLinux()` in `src/shared/platformDetection.ts`; renderer-only `isWindowsPlatform()` and siblings in `src/renderer/utils/platformUtils.ts` (never `process.platform` in the renderer)
- **A chokidar watcher that only needs the top of a big tree:** `SHALLOW_WATCH_OPTIONS` in `src/main/utils/watcher-ignore.ts`
- **Keeping a recursive watcher or scan out of dependency, build and cache trees:** `ignoreUnderRoot()` (`skipCacheTaggedDirs`), `isTaggedCacheDir()` in `src/main/utils/watcher-ignore.ts`; Cue globs use `cueGlobIgnored()` in `src/main/cue/cue-file-watcher.ts`
- **Coalescing a burst of repeated Cue reports (queue overflow, per-event log lines):** `createCueDropCoalescer()` in `src/main/cue/cue-drop-coalescer.ts`
- **Encore Feature flags and their defaults:** `ENCORE_FEATURE_DEFAULTS`, `resolveEncoreFeatures(raw)`, `isEncoreFeatureEnabled()`, `requireEncoreFeature()` in `src/shared/encoreFeatureDefaults.ts`; background services follow the flag via `createEncoreFeatureLifecycle()` in `src/main/encore-feature-lifecycle.ts`
- **Whether a stored agent is live (a switched-off Pianola is dormant):** `filterLiveAgents()`, `isAgentDormant()` in `src/shared/agentVisibility.ts`; per process `getLiveSessions()` (main getters), `readLiveSessions()` (CLI storage), `useLiveSessions()` in `src/renderer/hooks/session/useLiveSessions.ts`
- **A maestro-cli verb that belongs to an Encore Feature:** `encoreCommand()`, `requireEncore()`, `requireEncoreForOptions()` in `src/cli/utils/encore-gate.ts`
- **Filing GitHub feedback (check gh, search, +1, submit):** `submitFeedbackConversation()`, `searchFeedbackIssues()` in `src/main/feedback/index.ts`
- **Writing lifetime counters that must never go down:** `mergeUsagePeaks()` in `src/shared/usagePeaks.ts`, `mergeAutoRunStats()` in `src/shared/autoRunStatsMerge.ts`, enforced by `settings:set` in `src/main/ipc/handlers/persistence.ts`
- **Launching Maestro from a Playwright spec on a throwaway data directory:** `isolatedLaunchEnv(dataDir)`, `FIRST_RUN_SEEN_SETTINGS` in `e2e/fixtures/isolation.ts` (also exported by `e2e/fixtures/electron-app.ts`; never redirect only `HOME`)

#### Spawning and stopping agents (process, SSH, env, prompts)

- **A secret a server supplies by name:** `lookupSecret()`, `resolveSecrets()`, `isValidSecretName()` in `src/shared/serverSecrets.ts` ($CREDENTIALS_DIRECTORY, /run/secrets, then env)
- **maestro-lib as a library for a program outside this repository:** `MAESTRO_LIB_VERSION`, `planSessionTurn` in `src/shared/maestro-lib/index.ts`, built by `npm run build:maestro-lib` and documented in `docs/maestro-lib.md`
- **Escaping for a Windows cmd.exe launch:** `escapeCmdArgs()` in `src/shared/maestro-lib/launch/windows-shell-escape.ts`, `windowsShellReason()`, `cmdShellArgProblem()`, `cmdShellArgsRefusal()` in `src/shared/maestro-lib/launch/windows-command.ts`
- **Launching an agent (env layers, prompt delivery, SSH target):** `buildAgentLaunchPlan()` in `src/shared/maestro-lib/launch/launch-plan.ts` (env in `launch/env.ts`, prompt in `launch/prompt-delivery.ts`, SSH target in `launch/ssh-remote-resolver.ts`)
- **Whether a prompt fits on the command line:** `promptExceedsArgvLimit()`, `windowsCommandLineLength()`, `windowsQuotedArgLength()`, `WINDOWS_PROMPT_ARGV_MAX_CHARS`, `POSIX_PROMPT_ARGV_MAX_BYTES` in `src/shared/maestro-lib/launch/prompt-delivery.ts` (Windows: as libuv quotes it; POSIX: UTF-8 bytes)
- **Writing a prompt to a CLI's stdin (raw text or a message envelope):** `encodeStdinPrompt()` in `src/shared/maestro-lib/launch/prompt-delivery.ts`, over a definition's `stdinPromptArgs` / `stdinPromptEncoder`
- **Pre-answering a provider's folder-trust question:** `folderTrustEnv()`, `ensureFolderTrust()`, `buildRemoteFolderTrustLine()`, `applyFolderTrustFile()` in `src/shared/maestro-lib/launch/folder-trust.ts`
- **Answering a Claude TUI startup dialog (harness rules, built-in and downloaded):** `BUILT_IN_HARNESS_RULES`, `mergeHarnessRules()`, `verifyHarnessRulesPack()`, `resolveHarnessRules()`, `harnessRulesSpawnEnv()` in `src/shared/harness-rules/`; `readDialogSelection()` in `src/maestro-p/dialog-shape.ts`
- **Joining a provider's partial text into an answer:** `streamsTokenDeltaText()` in `src/shared/agentConstants.ts`
- **Which partial text is a thinking chunk:** `partialTextRoute(provider, isReasoning)` in `src/shared/maestro-lib/turns/turn-events.ts`
- **Starting, streaming, stopping and resuming an agent turn:** `startTurn()` in `src/shared/maestro-lib/run/start-turn.ts`, `runTurn()` / `runToCompletion()` in `src/shared/maestro-lib/run/run-to-completion.ts`, `planSessionTurn()` in `src/shared/maestro-lib/run/session.ts`
- **Stopping a process (interrupt, terminate, kill the tree):** `stopProcess(target, options)` in `src/shared/maestro-lib/control/termination.ts` (never a bare `kill('SIGTERM')` + `setTimeout`)
- **Whether a Claude turn runs the maestro-p TUI or `claude --print`:** `resolveClaudeSpawnModeCore()`, `applyClaudeSpawnDecision()` in `src/shared/maestro-lib/launch/interactive-mode.ts`; `claudeTurnMayUseTui()`, `getClaudeTokenMode()`, `isMaestroPBinaryPath()` in `src/shared/claudeTokenMode.ts`
- **Which Grok route a turn runs on (ACP or native headless):** `selectGrokRoute()`, `beginGrokAcpNegotiation()`, `completeGrokAcpNegotiation()`, `grokAcpProcessSpec()`, `grokAcpRouteOptions()`, `isGrokRouteDecisionCurrent()` in `src/shared/maestro-lib/grok/route.ts`
- **The host seams of the Grok ACP route (digest, effect authority):** `sha256Hex()`, `grokInstallationId()`, `GrokEffectAuthority`, `grokEffectGranted()` in `src/shared/maestro-lib/grok/host-seams.ts`
- **Running a provider probe (bounded, cancellable, Grok refused):** `runProviderProbe()`, `ProviderProbeRefusedError` in `src/main/agents/grok-probe.ts`
- **Logging a spawn or SSH failure without leaking its message:** `redactedErrorFields(error)` in `src/shared/processErrors.ts`
- **A Claude SDK result flagged `is_error` after a denied tool call (an answer, not a failure):** `isAnswerFlaggedForDenial()`, `clearDenialErrorFlag()` in `src/shared/maestro-lib/providers/claude-sdk-result.ts`
- **Timing out a supervised agent process:** `createIdleWatchdog()` in `src/main/utils/idle-watchdog.ts`, events in `src/main/utils/agent-liveness.ts` (the budget is silence, not wall clock)
- **A one-shot answer from a cheap model (no tab, no tools):** `window.maestro.context.groomContext()` with `cheapTurn` / `readOnly` / `disableTools` / `timeoutMs`, over `groomContext()` in `src/main/utils/context-groomer.ts`
- **Whether a working directory can be spawned into:** `unusableCwdReason(cwd)`, `unusableDirectoryReason(dir, label)` in `src/main/process-manager/utils/spawnCwd.ts`
- **Which binary an agent's turn runs (its own custom path first):** `resolveAgentBinary()` in `src/shared/maestro-lib/launch/agent-binary.ts`
- **Whether an agent is working right now (main process):** `isAgentBusy()`, `isAiTabProcessActive()` in `src/main/utils/agent-busy.ts` (never the persisted `state`)
- **Shell escape:** `shellEscape()`, `shellEscapeArgs()`, `shellEscapeForDoubleQuotes()` in `src/main/utils/shell-escape.ts`
- **Reading one shell command, without running it:** `readLiteralCommand()`, `readCommandCall()`, `literalCommandTokens()` in `src/shared/literalCommand.ts` (null for a pipe, `;`, a redirect, an expansion or a comment)
- **Resuming a provider session a background synopsis may still hold:** `awaitSynopsisWriters()` in `src/main/process-manager/utils/synopsisWriterGate.ts` (already called by `process:spawn`; no per-send-path busy check)
- **A path handed to a REMOTE shell (`cd`, `ls`, `stat` over SSH):** `shellEscapeRemotePath()` in `src/main/utils/shell-escape.ts` (`shellEscape()` stops `~` from expanding)
- **Template variables in a shell command:** `substituteShellTemplateVariables()`, `ShellTemplateError` in `src/shared/shellTemplateVariables.ts`
- **SSH connection options (`ssh -o`):** `resolveSshOptions()`, `buildSshOptionArgs()`, `validateSshOption()` in `src/shared/sshOptions.ts`
- **A one-shot SSH command that must find a binary the user installed:** `wrapRemoteCommandWithPath()` in `src/shared/maestro-lib/launch/ssh-command-builder.ts`
- **Finding the `maestro-cli host` on an SSH remote (Federation):** `discoverRemoteHost()`, `startRemoteHost()`, `buildRemoteMaestroCliScript()`, `buildRemoteScriptArgs()` in `src/shared/maestro-lib/client/remote-discovery.ts`
- **Forwarding a Federation remote's host to the laptop:** `getSshForwardManager().acquire(remote)`, `SshForwardLease.setBackoffCeiling()`, `buildSshForwardMasterArgs()`, `buildSshMuxArgs()`, `buildSshForwardArgs()` in `src/shared/maestro-lib/client/ssh-forward.ts`
- **Which env vars a Federation lift sends:** `planLiftEnv()`, `providerSessionDirSelector()`, `liftSessionDirProblem()` in `src/shared/maestro-lib/agents/lift-env.ts`
- **A lifted agent's pointer and send refusal (Federation):** `readLiftedTo()`, `hostedPointer()`, `liftedSendRefusal()`, `liftedAgentRef()`, `liftedOwnerOfProcess()`, `peerAgentRef()` in `src/shared/maestro-lib/agents/lift-pointer.ts`
- **Planning a Federation lift (refusals, payload, plan):** `liftRefusal()`, `planAgentLift()`, `liftRemoteCwd()`, `liftedAutoRunFolder()`, `liftSshRemoteId()`, `LiftPlanStay` in `src/shared/maestro-lib/agents/lift-plan.ts`; `liftBusyReason()` in `src/shared/maestro-lib/agents/lift-pointer.ts`
- **Importing a lifted agent on a host (headless or desktop, `import_agent`):** `planAgentImport()` in `src/shared/maestro-lib/agents/import-plan.ts`; `importAgentIntoDesktop()` in `src/main/federation/import-agent.ts`; `importInputFromMessage()` in `src/shared/maestro-lib/runtime/server-requests.ts`
- **Running a Federation lift (CLI and desktop Move to Host):** `runLift()`, `formatLiftPlan()`, `LiftRunError`, `providerEnvVarsOf()` in `src/shared/maestro-lib/agents/lift-run.ts`; `liftAgentFromDesktop()` in `src/main/federation/lift.ts`
- **Moving a hosted agent back from its host (CLI and desktop Move Back from Host):** `runReturnFromHost()`, `withReturnedFromHost()`, `readReturnedFromHost()` in `src/shared/maestro-lib/agents/lift-return.ts`; `returnAgentFromDesktop()` in `src/main/federation/lift.ts`
- **A held queued message across Move to Host and Move Back (`import-held`):** `HOST_CAPABILITIES`, `HostCapability` in `src/shared/maestro-lib/client/types.ts`; `ReturnedHeldItem`, `ReturnedFromHost.heldQueue` in `src/shared/maestro-lib/agents/lift-return-record.ts`
- **Replacing the copy an earlier Move Back left on a host (Federation):** `staleCopyMismatch()` in `src/shared/maestro-lib/agents/import-plan.ts`; `keepDivergentHostTabs()`, `HostTabMerge` in `src/shared/maestro-lib/agents/lift-run.ts`; `formatHostTabMerge()` in `src/shared/maestro-lib/agents/lift-plan.ts`
- **Whether one transcript holds another (two copies of one tab):** `transcriptContains()`, `containingTranscript()`, `furtherTranscript()`, `conversationTurns()`, `TranscriptMatchOptions` in `src/shared/maestro-lib/agents/lift-return-record.ts`
- **Removing an agent (busy check, its files, a peer's agent):** `runningTurnWhere()` in `src/shared/maestro-lib/agents/lift-pointer.ts`; `removeAgentFiles()` in `src/shared/maestro-lib/agents/removal-files.ts`; `removeAgent()` in `src/cli/commands/remove-agent.ts`
- **Keeping a hosted agent's settings on its host (Federation):** `planLiftedSettingsSync()`, `liftFollowUpPatch()` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`; `startLiftedAgentSettingsSync()` in `src/renderer/services/liftedAgentSettingsSync.ts`
- **Where a hosted agent's setting lives (Federation badges):** `describeFederationField()`, `splitPeerRowsForHost()` in `src/shared/maestro-lib/agents/lift-settings-sync.ts`; `<FederationFieldBadge>` in `src/renderer/components/HostedAgentSettings/FederationFieldBadge.tsx`
- **A `peer:agent` target on the CLI (Federation):** `routeAgentTarget()`, `resolvePeerAgent()`, `withPeerAgent()`, `connectPeer()`, `listHostAgents()`, `listFederationPeers()`, `findPeerRemote()`, `peerIdFor()`, `watchPeerConnection()`, `liftedPeerTarget()`, `hostCallError()` in `src/cli/services/peer-resolver.ts`
- **Connecting to a Federation peer's host (CLI and desktop):** `connectPeerClient()`, `federationPeersOf()`, `peerIdFor()`, `peerForwardError()`, `watchPeerConnection()`, `PeerConnectError` in `src/shared/maestro-lib/client/peer-connection.ts`
- **Driving a Federation peer's agent (CLI and desktop):** `runPeerAgentAction()`, `parsePeerAgentAction()` in `src/shared/maestro-lib/client/peer-actions.ts`; `PeerMirrorService.act()` in `src/main/federation/`
- **Mirroring a Federation peer in memory (desktop):** `applyPeerEvent()`, `mirrorKey()`, `replacePeerAgents()` in `src/shared/maestro-lib/client/peer-mirror.ts`; `foldLiveTurn()`, `coalesceTurnEvents()` in `src/shared/maestro-lib/client/live-turn.ts`; `getPeerMirrorService()` in `src/main/federation/index.ts`
- **How often the peer mirror redials a host that is down:** `MIRROR_IDLE_REDIAL_MAX_MS` in `src/main/federation/peer-mirror-service.ts`; `noteHostedAgentsChanged()` in `src/main/federation/index.ts`; `withHostedAgentsNote()` in `src/main/ipc/bootstrap/sessions-persisted.ts`
- **The peer mirror's History cache (a host announcing a History write, merged pushes):** `MIRROR_UNANNOUNCED_HISTORY_TTL_MS` in `src/main/federation/peer-mirror-service.ts`; `MIRROR_HISTORY_PUSH_MERGE_MS` in `src/shared/maestro-lib/client/peer-mirror.ts`
- **How an item left a host's queue (started or removed):** `queueExitOf()` in `src/shared/maestro-lib/client/peer-mirror.ts`; `desktopQueueChanges()`, `toQueuedItemSnapshot()` in `src/shared/queueSnapshot.ts`; `broadcastDesktopQueueChanges()` in `src/main/web-server/queue-change-broadcast.ts`
- **A desktop host's queue frames as changes (a sequence, a client capability):** `QUEUE_CHANGES_QUERY_PARAM`, `QueueChangesFrame` in `src/shared/queueSnapshot.ts`; `queueChangesSeq()`, `queueChangesSeqs()`, `recordFramedQueue()`, `forgetFramedQueue()` in `src/main/web-server/queue-change-frames.ts`
- **Installing maestro-cli on an SSH remote (Federation):** `setupRemoteHost()`, `installRemoteCli()`, `resolveLocalCliBundle()` in `src/shared/maestro-lib/client/remote-install.ts`; `setupHostFromDesktop()` in `src/main/federation/setup-host.ts`
- **Whether a remote's Maestro can run hosted agents (version skew, minimum):** `buildRemoteHostStatusReport()`, `hostedAgentSupportFor()`, `remoteVersionSkew()`, `MIN_HOSTED_AGENT_HOST_VERSION` in `src/shared/maestro-lib/client/remote-host-status.ts`; `hostStatusFromDesktop()` in `src/main/federation/host-status.ts`
- **Keeping a Federation host running across reboots (service):** `installRemoteService()`, `buildRemoteServiceScript()`, `describeRemoteService()` in `src/shared/maestro-lib/client/remote-service.ts`
- **Stopping or removing a Federation host on an SSH remote:** `stopRemoteHost()`, `surveyRemoteHost()` in `src/shared/maestro-lib/client/remote-uninstall.ts`
- **Automatic Federation (keep hosts, install, move SSH agents):** `AutoFederationCoordinator` in `src/main/federation/auto-federation.ts`; `useFederationAutoStore` in `src/renderer/stores/federationAutoStore.ts`; types in `src/shared/federationAuto.ts`
- **Whether an SSH remote takes part in Federation:** `isFederationRemote()`, `federationFieldFor()` in `src/shared/federationRemote.ts`
- **How a local agent stands with Federation (badge, Move to Host):** `agentFederationStatus()`, `canMoveToHost()`, `isPeerFederated()` in `src/renderer/utils/peerMirrorView.ts`; `<AgentModePill>` in `src/renderer/components/SessionList/AgentModePill.tsx`
- **The words for an agent's mode (Local / Remote / Hosted):** `AGENT_MODE_LABELS`, `agentModePillLabel()`, `agentModeKind()` in `src/renderer/utils/agentModeLabels.ts`
- **Which hosted agents the Left Bar shows, and adding one:** `liftedAgentKeys()`, `findLiftedAgent()` in `src/shared/maestro-lib/agents/lift-pointer.ts`; `listHostedAgents()`, `addHostedAgent()`, `resolveHostAgentRef()` in `src/renderer/services/hostedAgents.ts`
- **A hosted agent drawn as its own Left Bar record (renderer):** `projectHostedSession()` in `src/renderer/utils/hostedSession.ts`; `startHostedAgentSync()` in `src/renderer/services/hostedAgentSync.ts`; `sendHostedTurn()`, `interruptHostedTurn()`, `openHostedTab()` in `src/renderer/services/hostedTurns.ts`
- **Merging a host's transcript into a hosted tab (rows keep their objects):** `mergeHostedLogs()` in `src/renderer/utils/hostedSession.ts`; `MirrorTranscriptSlot.carryoverVersion` in `src/renderer/stores/peerMirrorStore.ts`; `LogEntry.rowKey` in `src/renderer/types/index.ts`
- **Keeping a closed hosted tab closed while its host catches up:** `closingHostTabIds()`, `closeHostedTab()` in `src/renderer/services/hostedTurns.ts`, fed to `projectHostedSession()` as `closing`
- **A tab opened while its host is down, made on the host later:** `openHostedTabOrHere()`, `createPendingHostTabs()`, `pruneHostedTabBooks()` in `src/renderer/services/hostedTurns.ts`; `readRequestedTabId()` in `src/shared/maestro-lib/client/types.ts`; `retargetLeafTab()` in `src/renderer/utils/panelLayout.ts`
- **A turn queued on this machine for a hosted agent:** `handQueuedItemToHost()`, `sendTakenItemToHost()`, `isQueuedItemForHost()`, `queuedItemHostSend()`, `queuedItemHostOverrides()` in `src/renderer/services/hostedQueuedTurn.ts`; `ExecuteCommandQueued` in `src/main/web-server/types.ts`
- **A hosted tab's line (later messages wait while a turn or a consult is on its way to the host):** `holdHostedTabLine()`, `releaseHostedTabLine()`, `hostedTabHoldsLine()`, `onHostedTabLineChanged()` in `src/renderer/utils/hostedTabLine.ts`; `hostedTabHasLocalLine()` in `src/renderer/services/hostedQueuedTurn.ts`
- **The hand-over gap (a queued message that waits for its tab alone, and Stop in it):** `handOverItem()`, `HAND_OVER_MAX_MS`, `ExecutionQueue.handOver()`, `ExecutionQueue.interruptNext()` in `src/shared/maestro-lib/turns/queue.ts`
- **Drawing a hosted tab busy through a hand-over:** `hostQueueHandOver()`, `UNNAMED_HAND_OVER_MS` in `src/renderer/utils/hostedSession.ts`; `hostedTabsHandingOver()`, `hostHandOverClock()`, `nextHostHandOverDeadline()`, `pruneHostHandOvers()` in `src/renderer/utils/hostedTabLine.ts`
- **A message kept for a host that could not take it (auto-retry):** `keepTurnForHost()` in `src/renderer/services/hostedQueuedTurn.ts`; `outageCauseOf()`, `wouldAutoRetry()`, `settleRetryOnHost()`, `notOnHostText()`, `retryConnectionOutagesNow()` in `src/renderer/stores/retryStore.ts`
- **The bubble of a message kept for a host (drawn once):** `keptForHostText()` in `src/renderer/services/hostedQueuedTurn.ts`; `HOST_COPY_CLOCK_SKEW_MS` in `src/renderer/utils/hostedSession.ts`; `LogEntry.keptForHost`, `QueuedItem.keptEntryId` in `src/renderer/types/index.ts`
- **A hosted turn cut by a lost link to its host:** `hostLinkLostError()`, `noteHostedTurnsCut()`, `settleCutHostedTurns()`, `endHostedTurnsHere()`, `cutTurnUndecided()`, `pruneHostedLinkLoss()` in `src/renderer/services/hostedLinkLoss.ts`; `hostLinkNoteId()` in `src/renderer/utils/hostedSession.ts`
- **Whether a kept message already ran on its host:** `cutTurnFate()` in `src/renderer/services/hostedLinkLoss.ts`; `userEntryAnswered()`, `turnEndedAfter()`, `isSameUserEntry()`, `turnEntryIdFor()` in `src/shared/maestro-lib/agents/rules.ts`; `invokeAsBridge()` in `src/main/web-server/handlers/bridgeHandlers.ts`
- **The end mark of a turn, and reading a turn's fate from its transcript:** `markTurnEnded()`, `turnFateAfter()`, `userEntryFate()`, `tabRunsUserEntry()`, `TurnFate` in `src/shared/maestro-lib/agents/rules.ts`
- **Where a turn begins and ends in a transcript (a queued steer's own turn):** `userTurnSpan()`, `isUserTurnStart()` in `src/shared/maestro-lib/agents/rules.ts`; `isSteerBubbleState()` in `src/shared/chatSteering.ts`
- **An errored hosted turn, and who owns its retry:** `hostRetriesTurn()`, `hostRetryCardStands()` in `src/shared/maestro-lib/agents/rules.ts`; `HOST_RETRIES_TEXT`, `HOST_TURN_ERRORED_TEXT`, `hostSettledText()`, `heldOnHostOf()` in `src/renderer/stores/retryStore.ts`
- **A host tab's pending-retry report (a desktop host's own Agent Resilience):** `noteAiTabRetryPending()`, `isAiTabRetryPending()`, `forgetAiTabRetryState()` in `src/main/utils/ai-tab-retry-state.ts`; `AITabRecord.retryPending` in `src/shared/maestro-lib/store/records.ts`
- **Raising an agent error with no process behind it (the retry card follows):** `raiseAgentError()`, `wouldRecoverError()`, `RaisedErrorRetry`, `AgentErrorSurfacer` in `src/renderer/stores/retryStore.ts`
- **Whether a host's report is current after a reconnect:** `hostReportIsCurrent()` in `src/shared/maestro-lib/client/peer-mirror.ts`; `requestPeerReport()` in `src/renderer/services/peerMirror.ts`; `HOST_REPORT_REQUEST_MS` in `src/renderer/services/hostedLinkLoss.ts`
- **Whether a provider launch for a hosted agent may start on this machine:** `checkHostedAgentLaunch()` in `src/main/utils/hosted-launch-guard.ts`; `HOSTED_STATELESS_HELPERS`, `statelessHelperOfProcess()`, `hostedLaunchVerdict()` in `src/shared/maestro-lib/agents/hosted-launch.ts`
- **Consulting a hosted agent on its host:** `askMirrorConsult()` in `src/renderer/services/peerMirror.ts`; `RemoteAskerContext`, `parseWireTranscript()`, `buildRemoteAskerKey()`, `parseWireAskerKey()` in `src/shared/crossAgentTypes.ts`; `cancelHostedConsults()` in `src/renderer/hooks/agent/useCrossAgentDispatch.ts`
- **A completion callback for a turn dispatched to a hosted agent (`--notify-on-complete`):** `feedHostedTurnToDispatchCallbacks()` in `src/main/dispatch-callbacks/hosted-turn-feed.ts`
- **A save on a hosted agent that waits for its host and answers the reason (no toast):** `saveQueuedItemEdit()` in `src/renderer/services/queuedPrompt.ts`; `renameHostedTabSettled()` in `src/renderer/services/hostedTurns.ts`; `actOnMirroredAgentQuietly()` in `src/renderer/services/peerMirror.ts`
- **A hosted agent's History with this machine's Cue runs:** `withHostedCueRuns()`, `hostedCueScopeAgents()` in `src/main/utils/cue-history-merge.ts`
- **The peer mirror's store and record adapters (renderer):** `usePeerMirrorStore`, `reducePeerMirrorPush()` in `src/renderer/stores/peerMirrorStore.ts`; `mirrorTab()`, `mirrorLogEntry()`, `mirrorUsageStats()` in `src/renderer/utils/peerMirrorView.ts`
- **A loopback port for an SSH local forward:** `availableLocalPort()`, `waitForLocalPort()` in `src/shared/maestro-lib/client/local-port.ts`
- **Building or delivering the Maestro system prompt:** `assembleMaestroSystemPrompt()` in `src/shared/maestroSystemPrompt.ts`; `applySystemPromptDelivery()` in `src/main/utils/system-prompt-delivery.ts`; `buildMaestroSystemPromptForSession()` in `src/main/utils/maestro-system-prompt.ts`
- **Expanding `{{INCLUDE:name}}` in a prompt:** `resolvePromptIncludes()`, `findPromptIncludeNames()` in `src/shared/promptIncludes.ts`
- **The system-prompt envelope for a provider with no `--append-system-prompt`:** `embedSystemPromptInPrompt()`, `stripEmbeddedSystemPrompt()`, `hasEmbeddedSystemPrompt()` in `src/shared/embeddedSystemPrompt.ts` (a wire format; never template it inline)
- **Who asked for this turn (interactive vs automation):** `QUERY_SOURCE_ENV_VAR`, `QuerySource`, `DEFAULT_QUERY_SOURCE` in `src/shared/querySource.ts` (`MAESTRO_QUERY_SOURCE`)
- **Prefixing an agent's New Session Message:** `prependNewSessionMessageOnFirstTurn()`, `prependNewSessionMessage()` in `src/shared/newSessionMessage.ts`
- **Who SENT this turn (Web Login attribution):** `getActingUser()` in `src/main/web-server/auth/acting-user.ts`; `noteTurnActor()`, `resolveTurnActor()`, `forgetAgentActors()` in `src/main/web-server/auth/turn-attribution.ts`
- **An agent's effective environment:** `resolveAgentEnvironment()`, `isSecretEnvKey()`, `maskEnvValue()` in `src/shared/agentEnvironment.ts`, rendered by `<EnvVarList>` in `src/renderer/components/ui/EnvVarList.tsx`
- **Whether a configured env value means "unset":** `isBlankEnvValue(value)`, `isBlankEnvKey(key)` and `stripBlankEnvVars(vars)` in `src/shared/agentEnvironment.ts`
- **Masking every value of an env record (a support package, a log line):** `maskEnvVarValues(vars)`, `maskEnvRecords(value, key?)`, `isEnvRecord(key, value)` in `src/shared/agentEnvironment.ts`, used by `src/main/debug-package/collectors/settings.ts` and `src/main/ipc/handlers/agents.ts`
- **Suggesting an env-var NAME:** `suggestEnvVarKeys()`, `PROVIDER_ENV_VAR_SUGGESTIONS`, `withBlankEnvVarRow()` in `src/shared/envVarCatalog.ts`, rendered by `<EnvVarKeyInput>` in `src/renderer/components/shared/EnvVarKeyInput.tsx`
- **`.env` text for an env-var editor (Advanced mode):** `parseDotEnv()`, `serializeDotEnv()`, `envVarRecordsFingerprint()`, `validateEnvVarEntry()` in `src/shared/dotEnv.ts`, drawn by `<EnvVarsDotEnvInput>` / `<EnvVarsModeToggle>` in `src/renderer/components/shared/EnvVarsDotEnvInput.tsx`
- **Assembling the prompt, arguments and launch request of a chat turn:** `assembleTurn()` in `src/shared/maestro-lib/turns/assemble.ts`
- **Running a chat turn with no desktop (send, queue, stop, per-tab events):** `createRuntimeTurns()`, `MAX_WAITING_TURNS_PER_AGENT` in `src/shared/maestro-lib/runtime/turns.ts`; `installedMaestroPCandidates()` in `src/shared/maestro-lib/runtime/turn-options.ts`
- **Steering a turn on this machine or a headless host (the local steering socket):** `steeringSocketPathFor()`, `steerOverSocket()`, `steeringTooLongResult()` in `src/shared/chatSteeringSocket.ts`; `createRuntimeSteering()`, `runtimeSteerBlockedReason()` in `src/shared/maestro-lib/runtime/steering.ts`
- **How a turn's images reach a provider, and the bounds on images from another machine:** `planImageDelivery()`, `admitTurnImages()`, `turnImageBoundsError()`, `writeImageTempFile()`, `MAX_TURN_IMAGES` in `src/shared/maestro-lib/launch/image-delivery.ts`
- **Image refs as data URLs where images leave a machine:** `inlineImageList()`, `withInlineEntryImages()`, `inlineEntryImages()` in `src/shared/maestro-lib/launch/image-refs.ts`
- **Recording a finished turn (transcript, History, usage):** `createTurnRecorder()`, `buildTurnTranscript()`, `TurnSummaryHandoff` in `src/shared/maestro-lib/turns/record-turn.ts`
- **Serving a runtime to other processes (`maestro-cli host`):** `startRuntimeServer()` in `src/shared/maestro-lib/runtime/server.ts`, `withLiveTabState()` in `src/shared/maestro-lib/runtime/server-frames.ts`

#### Providers, accounts, and auth

- **Provider translation filesystems:** `TranslationFs` in `src/shared/maestro-lib/translation/fs-port.ts`; `localTranslationFs`, `localTranslationFsSync` in `translation/local-fs.ts`; `setMaestroLibSshTranslationFs()`, `resolveSshTranslationFs()` in `src/shared/maestro-lib/host.ts`
- **SSH provider translation:** `createSshTranslationFs()` in `src/main/provider-translation-fs.ts`; `resolveSshTranslationHost()` in `src/main/provider-translation-ssh.ts`
- **Codex translation import connection:** `openCodexTranslationConnection()` in `src/shared/maestro-lib/codex/connection.ts`
- **Single-tab provider translation:** `planTabTranslation()` in `src/shared/maestro-lib/translation/registry.ts`, `applyTabTranslation()` in `src/shared/maestro-lib/translation/transaction.ts`, `commitTranslationSession()` and `translationSessionTabs()` in `src/shared/maestro-lib/translation/session.ts`
- **Showing a committed provider translation:** `ContextTranslationRecord` in `src/shared/maestro-lib/translation/types.ts`; `<ContextTranslationCard>` in `src/renderer/components/ContextTranslationCard.tsx`
- **Translating context before a send:** `prepareTabForSend()`, `pendingTranslationSource()`, `TranslationSendHeldError` in `src/shared/maestro-lib/translation/send.ts`; `NativeTranslationService` in `translation/service.ts`; `prepareProviderTranslationForSend()` in `src/renderer/services/providerTranslation.ts`
- **Finding a Codex native transcript:** `findCodexSessionFile()`, `listCodexSessionFiles()`, `extractSessionIdFromFilename()` in `src/shared/maestro-lib/codex/session-files.ts`
- **Native Pianola question cores:** `extractQuestionCores()` in `src/shared/pianola/pianola-awaiting-detector.ts`

- **Claude Code's memory folder for a project:** `resolveClaudeMemoryPath()`, `discoverClaudeMemoryRoot()` in `src/shared/maestro-lib/translation/memory.ts`, `resolveConfigDirKeyFromEnv()` in `src/shared/maestro-lib/launch/interactive-mode.ts`
- **Where an agent's memory store is, without the desktop's stores:** `resolveProviderMemoryLayout()` in `src/main/memory-manager.ts` (worktrees keyed by the main checkout; the Memory Viewer and `maestro-cli agent footprint` both call it)
- **Project instruction file names and skill roots:** `INSTRUCTION_FILE_NAMES`, `PROJECT_SKILL_ROOTS` in `src/shared/maestro-lib/translation/resources.ts`
- **What could be adding to an agent's prompt (context footprint audit):** `auditContextFootprint()`, `formatContextFootprint()` in `src/shared/contextFootprint.ts`; `collectContextFootprint()` in `src/main/context-footprint.ts`; `auditStoredAgentContextFootprint()` in `src/main/context-footprint-service.ts`
- **Provider translation version compatibility:** `translationVersionLimitation()` in `src/shared/maestro-lib/translation/support.ts`
- **Provider translation acceptance:** `limitationsNeedingAcceptance()`, `translationWarningsAccepted()` in `src/shared/maestro-lib/translation/limitations.ts`
- **Provider translation knowledge scope:** `translationKnowledgeRoot()`, `resolveTranslationKnowledgeBinding()`, `assertTranslationKnowledgeDirectory()`, `bindTranslationKnowledge()` in `src/shared/maestro-lib/translation/knowledge-binding.ts`; `translationWriteRoot()` in the sibling `transaction.ts`
- **Provider translation context window:** `activeContextRecords()`, `formatTranslationRecordCounts()` in `src/shared/maestro-lib/translation/context-window.ts`
- **Discovering installed Codex skills:** `discoverCodexSkills()` in `src/main/agents/codex-skills.ts`
- **Discovering a project's Claude Code skills:** `discoverClaudeSkills()` in `src/shared/maestro-lib/agents/claude-skills.ts`
- **Agent display name:** `getAgentDisplayName()` in `src/shared/agentMetadata.ts`
- **Whether a recorded pid is still that process (PID reuse):** `probeProcess(identity)`, `currentProcessIdentity()` in `src/shared/processIdentity.ts`
- **A small JSON file several processes rewrite (CLI + desktop):** `withFileLockSync(lockPath, fn)`, `atomicWriteFileSync()` in `src/shared/crossProcessLock.ts`
- **Switching the account an agent runs as:** `accountSwitchBlocker()`, `buildSwitchableAccounts()`, `accountSwitchEnv()` in `src/shared/providerAccountSwitch.ts`; `switchAgentAccount()` in `src/renderer/services/agentAccountSwitch.ts`; `carryProviderSession()` in `src/main/agents/provider-account-switch.ts`
- **Keeping a plan account on the Usage Dashboard after its agents leave:** `rememberQuotaAccounts()`, `pruneMissingQuotaAccounts()` in `src/main/stores/quotaAccountsStore.ts`; `partitionSnapshotsByAge()`, `SNAPSHOT_RETENTION_MS` in `src/main/stores/usageSnapshotRetention.ts`
- **Two-letter labels for a set of agents:** `buildAgentInitials(agents)`, `agentInitialCandidates(name)` in `src/shared/agentInitials.ts`
- **Installing a missing provider CLI / telling "not installed" from "crashed":** `getAgentInstallInfo()`, `getAgentInstallCommand()`, `classifyMissingBinary()`, `classifyAgentErrorMissingBinary()`, `agentNotInstalledMessage()`, `agentCliLabel()` in `src/shared/agentInstall.ts`
- **Detecting or installing an agent's CLI where the agent runs:** `useRemoteAgentDetection()` in `src/renderer/hooks/agent/useRemoteAgentDetection.ts`; `agentInstallPlatform()` in `src/shared/agentInstall.ts`; `loginTerminalSshConfig(session)` in `src/renderer/components/LoginTerminal.tsx`
- **Which providers a user can pick:** `AGENT_PICKER_META`, `PICKABLE_AGENT_IDS`, `getAgentPickerMeta()`, `AGENT_AUTOSELECT_ORDER` in `src/shared/agentMetadata.ts`
- **"Show only providers this machine can run":** `filterToAvailableProviders()`, `providerLocationLabel()` in `src/renderer/utils/providerAvailability.ts`, rendered by `<ProviderAvailabilityBar>`
- **Whether a provider can read images:** `agentCanReadImages()`, `agentIdCanReadImages()`, `PROVIDER_IMAGE_MEDIA_TYPES`, `isProviderImageMediaType()` in `src/shared/maestro-lib/providers/capabilities.ts`
- **Recognizing a tool across providers by its name:** `normalizeToolName()`, `describeToolCommand()`, `describeToolTaskList()`, `describesFileEdit()`, `describeToolKind()` in `src/shared/toolActivityLabel.ts` (`read_file`, `readFile` and `ReadFile` collapse to one key)
- **Which provider account an agent runs as:** `resolveAgentProfile()`, `resolveAgentAccountKey()`, `effectiveAgentCustomEnvVars()`, `resolveAgentBillingCredential()`, `isImplicitDefaultProfile()` in `src/shared/providerProfiles.ts`; `useProviderProfiles()` in `src/renderer/hooks/stats/useProviderProfiles.ts`
- **Naming an agent's provider account on a surface about that one agent:** `profileAccountShortLabel()`, `isImplicitDefaultProfile()` in `src/shared/providerProfiles.ts`
- **An agent's model list, and refreshing it:** `discoverAgentModels()` in `src/main/agents/model-discovery.ts`; `refreshModels()` on `useAgentModelEffortOptions()`; `MODELS_REFRESHED_CHANNEL` in `src/shared/agentModelsRefresh.ts`
- **Claude Code's model list on any host:** `CLAUDE_MODEL_ALIASES`, `claudeCatalogModelIds()`, `isClaudeCatalogFileName()` in `src/main/agents/claude-model-catalog.ts`
- **Antigravity models and per-model efforts:** `parseAntigravityModelList()`, `resolveAntigravitySelection()`, `resolveAntigravityModelEffortArgs()`, `readAntigravityModelEffortArgs()`, `antigravitySdkSelection()` in `src/shared/antigravityModels.ts`
- **Which account dirs exist for a provider (main):** `getProviderAccountDirs(toolType, options?)` in `src/main/agents/provider-account-dirs.ts`
- **Keeping a user's OpenCode deny rules over Maestro's auto-approve:** `withOpenCodeUserDenyRules()` in `src/main/agents/opencode-config.ts`; `composeOpencodeAutoApproveConfig()`, `collectOpencodeDenyRules()`, `OPENCODE_AUTO_APPROVE_CONFIG_CONTENT` in `src/shared/opencodePermissions.ts`
- **OpenCode config paths and JSONC (`opencode.json` / `opencode.jsonc`):** `withOpenCodeJsoncVariants()`, `stripJsonc()` in `src/main/agents/opencode-config.ts`
- **Which account dir an agent runs under:** `resolveAgentAccountDir()` in `src/shared/agentAccountDir.ts` (store-reading wrappers: `src/main/agents/provider-account-dirs.ts`; CLI: `resolveCliAgentAccountDir()` in `src/cli/services/agent-account-dir.ts`)
- **Naming the account a login acts on:** `<AccountPill>`, `ghAccountLabel()` in `src/renderer/components/ui/AccountPill.tsx`; `parseGhActiveAccount()` in `src/main/utils/ghErrors.ts`
- **Whether a login flow can fix an auth failure:** `classifyCredentialKind()`, `credentialKindBlocksLogin()`, `providerAuthKey()` in `src/shared/providerAuthIdentity.ts`
- **Typing a login command into a shell:** `formatAgentLoginCommand()`, `loginShellSyntaxFor()` in `src/shared/agentMetadata.ts`
- **Reading a Codex account's credentials off disk:** `readCodexAuth()`, `codexAuthHeaders()`, `extractEmailFromJwt()` in `src/main/agents/codex-auth.ts`
- **Codex rate-limit reset credits:** spend rules (`describeCreditSpend()`) in `src/shared/codexResetCredits.ts`, primitives in `src/main/agents/codex-reset-credits.ts`, state in `src/renderer/stores/codexResetCreditsStore.ts`, automation in `src/renderer/services/codexAutoReset.ts`
- **Claude usage-limit reset grants:** spend rules (`describeClaudeGrantSpend()`, `nextClaudeGrantToSpend()`) in `src/shared/claudeResetGrants.ts`, primitives in `src/main/agents/claude-reset-grants.ts`, state in `src/renderer/stores/claudeResetGrantsStore.ts`
- **Re-sampling usage after a limit reset:** `createPostResetResampler()`, `peakOfPercents()` in `src/renderer/stores/postResetResample.ts`; `<ResetCreditsSection>` in `src/renderer/components/UsageDashboard/quota/ResetCreditsSection.tsx`
- **A Claude account's plan usage without the TUI:** `fetchClaudeOAuthUsage()` in `src/main/agents/claude-oauth-usage.ts`, over `readClaudeOAuthCredentials()`, `claudeOAuthHeaders()` in `src/main/agents/claude-oauth.ts`
- **Which provider generates a synopsis:** `synopsisProviderChoice()`, `pickFirstAvailableProvider()` in `src/shared/directorNotesProvider.ts`; `resolveSynopsisProvider()` in `src/main/utils/director-notes-provider.ts`
- **Parsing a Codex assistant directive:** `parseCodexDirective()`, `findCodexDirectives()`, `KNOWN_CODEX_DIRECTIVES` in `src/shared/codexDirectives.ts`; U+E200 content references via `findCodexContentReferences()`, `KNOWN_CODEX_CONTENT_REFERENCES`
- **Rendering a Codex `visualize` reference inline:** `loadCodexVisualization()`, `parseRenderPySources()`, `exportCodexVisualization()` in `src/main/codex-visualization.ts`, drawn by `CodexVisualizationFrame` in `src/renderer/components/Markdown/components/CodexVisualizationFrame.tsx`
- **Acting on a clicked Codex followup chip:** `requestCodexFollowup()`, `resolveCodexFollowup()`, `codexDirectivesLiveForSource()` in `src/renderer/services/codexFollowup.ts`, drawn by `FollowupChip`
- **Changing an agent's provider:** `switchAgentProvider()`, `switchTabProvider()`, `resolveTurnProvider()`, `resolveErrorProvider()` in `src/shared/maestro-lib/agents/providerSwap.ts`
- **Selecting one tab's provider:** `resolveTabProvider()`, `resolveTabNativeProvider()`, `switchTabProviderFor()` in `src/shared/maestro-lib/agents/providerSwap.ts`; `useTabStore.setTabSettings()` in `src/renderer/stores/tabStore.ts`
- **Inspecting tab providers:** `inspectTabProvider()`, `TabProviderInspection`, `TabConfigResult` in `src/shared/desktopTabs.ts`
- **Projecting one tab for launch:** `projectTabProvider()` in `src/shared/maestro-lib/agents/providerSwap.ts`

#### Agents (renderer state and navigation)

- **Resolving a newly created agent for a desktop command:** `resolveDesktopAgentId()` in `src/cli/services/session-command.ts`
- **Bridge transport errors and readiness:** `BridgeTransportError`, `isBridgeTransportError()`, `isExpectedBridgeError()`, `isBridgeTransportReady()`, `isBridgeNotSentError()`, `waitForBridgeTransportReady()`, `WEB_BRIDGE_STATE_EVENT` in `src/shared/bridgeError.ts`
- **Rebasing unsaved session changes during recovery:** `rebasePendingSessionChanges()`, `SESSION_PERSISTENCE_BASELINE_EVENT`, `SessionPersistenceBaseline` in `src/renderer/hooks/utils/useDebouncedPersistence.ts`
- **The record a new agent starts as:** `buildNewAgentRecord(input)`, `newAgentClaudeInteractive(toolType)` in `src/shared/newAgentRecord.ts`
- **What a duplicated agent inherits:** `buildDuplicateAgentInput(source, overrides?)`, `defaultDuplicateAgentName()`, `duplicateAgentBlocker()` in `src/shared/newAgentRecord.ts`
- **The Primary Agent (app-level default receiver of the user's input):** `PRIMARY_AGENT_SETTING_KEY`, `pickPrimaryAgentSeed()` in `src/shared/primaryAgent.ts`; `readPrimaryAgentId()` in `src/cli/services/storage.ts`
- **Session lookup:** `selectActiveSession()`, `selectSessionById()` in `src/renderer/stores/sessionStore.ts`; `useActiveSession()` hook in `src/renderer/hooks/session/useActiveSession.ts`
- **Session mutation:** `updateSessionWith()`, `updateAiTab()`, `updateFileTab()`, `updateBrowserTab()` in `src/renderer/stores/sessionStore.ts` (never `setSessions(prev => prev.map(...))` for one agent or tab)
- **Which agent this client is looking at:** `persistActiveSessionId()`, `readPersistedActiveSessionId()` in `src/renderer/utils/activeSessionPersistence.ts` (never `sessions.getActiveSessionId()` directly)
- **Which client this page is, across a reload:** `getClientInstanceId()` / `isReloadedClientInstance()` in `src/renderer/utils/clientInstance.ts`
- **Telling the other clients an agent appeared or went away:** `sessions:lifecycleSync`, emitted in `src/main/ipc/handlers/persistence.ts`, applied by `useSessionLifecycleSync` in `src/renderer/hooks/session/useSessionLifecycleSync.ts`
- **Moving an agent to another directory:** `withWorkingDirectory()`, `workingDirectoryChangeBlocker()` in `src/renderer/utils/agentWorkingDirectory.ts`; `isSameDirectory()` in `src/shared/sameDirectory.ts`
- **Which directory the Files panel shows (working dir or an Additional Directory):** `resolveFileTreeRoot()`, `fileTreeRootOptions()`, `isBrowsingAdditionalDirectory()` in `src/shared/fileTreeRoot.ts`; `withFileTreeRoot()`, `workingDirectoryFileTree()`, `CLEARED_FILE_TREE_STATE` in `src/renderer/utils/fileTreeRoot.ts`
- **Moving an agent to another group:** `withAgentInGroup(agents, agentId, groupId)` in `src/shared/maestro-lib/agents/rules.ts`
- **Per-agent git actions:** `useGitAgentActions(session)` in `src/renderer/hooks/git/useGitAgentActions.ts`
- **Whether a PR is being opened right now:** `usePRCreationActive()`, `startPRCreation()` in `src/renderer/stores/prCreationStore.ts`
- **Taking the user to an agent:** `jumpToAgent()`, `revealAgentInSidebar()`, `openAgentSettings(session, { tab? })` in `src/renderer/services/agentNavigation.ts`
- **Whether an agent is drawn in the Left Bar:** `sessionMatchesFilter()`, `passesUnreadFilter()`, `passesHiddenGroupFilter()` in `src/renderer/utils/sidebarMembership.ts`; attention via `sessionNeedsAttention()` in `src/renderer/utils/sessionAttention.ts`
- **Listing agents in the Left Bar's order:** `leftBarAgentOrder()`, `orderLeftBarGroups()` in `src/renderer/utils/leftBarOrder.ts`
- **Whether an agent is answering a consult right now:** `useSessionIsBeingConsulted(sessionId)`, `useConsultedSessionIds()` in `src/renderer/stores/crossAgentInFlightStore.ts`
- **Dismissing a drawer after the user picks something in it:** `closeLeftSidebarForNavigation()`, `closeRightPanelForNavigation()` in `src/renderer/stores/uiStore.ts` (call at the tap, never from an effect)
- **Which agents own an Opt+Cmd+# slot:** `buildSessionJumpSlotMap(visibleSessions)`, `sessionJumpShortcut(digit)` in `src/renderer/utils/sessionJumpSlots.ts`
- **Naming an agent from its folder (vs naming the project):** `projectNameFromPath()`, `defaultAgentNameForPath()` in `src/renderer/components/Wizard/shared/projectIdentity.ts`
- **Recording wizard usage:** `beginWizardRun()`, `recordWizardDocuments()` in `src/renderer/services/wizardStats.ts`
- **Leaving inline wizard mode:** `flattenWizardIntoTab(tab, { summary? })` in `src/renderer/utils/tabHelpers/index.ts`
- **What the Thinking pill lists:** `buildThinkingItems()` in `src/renderer/utils/thinkingItems.ts` (read through `useThinkingItems()`); `useBackgroundAutoRuns()` in `src/renderer/hooks/batch/useBackgroundAutoRuns.ts`
- **Where a History panel reads from (local agent or Federation mirror):** `localHistorySource()`, `mirrorHistorySource()` in `src/renderer/components/History/historySource.ts`, via `HistoryPanel`'s `source` prop
- **Whether this renderer owns an app-wide side effect:** `useIsLifecycleOwner()` in `src/renderer/contexts/WindowContext.tsx`

#### Tabs

- **Repairing a client's tab selection after its tabs changed under it:** `getValidTabSelection()` in `src/renderer/utils/tabHelpers/index.ts`
- **Making a tab the visible one:** `aiTabFocusFields()`, `fileTabFocusFields()`, `browserTabFocusFields()`, `terminalTabFocusFields()` in `src/renderer/utils/tabHelpers/focusFields.ts` (never hand-roll the literal)
- **Any CLI verb that can move the Maestro view:** `resolveBackgroundFlag()` (CLI) / `readBackgroundField()` (handler) in `src/shared/focusPlacement.ts` (never `message.background !== false`)
- **Which tab a tab-scoped action targets:** `resolveActiveTabRef(session)`, `resolveTabRefRenameValue()`, `resolveTabRefTitle()` in `src/renderer/utils/panelLayout.ts`
- **Whether an AI tab is drawn in the tab strip:** `isAiTabHidden(tab)`, `visibleAiTabs(tabs)`, `hasUnreadVisibleTab(tabs)` in `src/renderer/utils/unifiedTabOrderUtils.ts` (never `aiTabs.length` or `aiTabs.some((t) => t.hasUnread)`)
- **Counting or listing an agent's tabs by visibility:** `tabStripSlotKeys()`, `tabStripVisibility()`, `countTabStrip()`, `countOpenTabs()`, `dropOrphanedTabs()`, `collectGroupMemberTabKeys()` in `src/shared/tabStripMembership.ts`
- **What an unnamed tab is called:** `getTabDisplayName(tab)`, `isSessionIdLabel()` in `src/renderer/utils/tabHelpers`, over `formatSessionId(agentSessionId)`
- **Where a closed tab's name still exists:** `HistoryEntry.sessionName` only; pass it as the third argument of `handleResumeSession`
- **Resolving a History conversation's provider:** `resolveHistorySession()` in `src/shared/maestro-lib/translation/session.ts`
- **The tab name a History entry records:** `historyEntryTabName(tab, agentSessionId)` in `src/shared/maestro-lib/store/tab-display.ts`
- **Reading a past conversation back into a tab:** `loadResumableSession()` in `src/renderer/services/resumableSession.ts`
- **Putting an AI tab at a slot of the tab strip (a reopened tab, local or hosted):** `insertAiTabAtUnifiedIndex()` in `src/renderer/utils/tabHelpers/index.ts`
- **Storing the closed-tab stack (Cmd+Shift+T):** `projectClosedTabHistory()`, `normalizeStoredClosedTabs()`, `MAX_CLOSED_TAB_HISTORY` in `src/shared/closedTabHistory.ts`; `loadReopenedTabContent()` in `src/renderer/services/reopenedTabContent.ts`
- **Reading or reopening the closed-tab stack from a script (`maestro-cli tab closed` / `tab reopen`):** `runRemoteClosedTabCommand()`, `listClosedTabs()`, `getClosedTabLabel()` in `src/renderer/services/closedTabCommands.ts`, wire in `src/shared/closedTabCommands.ts`
- **Searching messages across every agent (Recall):** `buildRecallCorpus()`, `searchRecall()`, `cycleFacetFilter()` in `src/renderer/utils/recallSearch.ts`; `jumpToRecallHit()`, `runRemoteRecallCommand()` in `src/renderer/services/recall.ts`
- **Pinning a message in a tab (pin button, pin panel, `maestro-cli tab pins`):** `toggleMessagePin()`, `persistTabPins()`, `runRemoteMessagePinCommand()` in `src/renderer/services/messagePins.ts`, over `resolvePinnedRows()`, `findPinForRow()` in `src/shared/messagePins.ts`
- **Deleting a message and its reply (every client):** `deleteTabMessage()`, `runRemoteDeleteMessage()` in `src/renderer/services/messageDeletion.ts`; `withDeletedEntryIds()`, `withoutDeletedEntries()` in `src/shared/messageDeletion.ts`; `createRuntimeMessageDelete()` in `src/shared/maestro-lib/runtime/`
- **Compact, Merge Into, or Send to Agent from a script (`maestro-cli tab compact` / `merge` / `transfer`):** `runRemoteTabContextOp()` in `src/renderer/services/tabContextOps.ts`, wire in `src/shared/tabContextOps.ts`
- **Starring a tab (the one write):** `setTabStarred()` in `src/renderer/services/tabStar.ts`; `starHostedTab()` in `src/renderer/services/hostedTurns.ts`
- **Forcing a tracked sessions flush from outside App's hook tree:** `flushSessionPersistenceNow()`, `registerSessionPersistenceFlush()`, `flushBatchedOutputNow()`, `registerBatchedOutputFlush()` in `src/renderer/services/sessionPersistenceFlush.ts`
- **Which tab a Quick Chat message goes to:** `decideRoute()`, `parseRouteAnswer()` in `src/shared/quickChatRouting.ts`; `routeQuickChatMessage()`, `reopenClosedConversation()` in `src/renderer/services/quickChatRouter.ts`
- **Naming a tab from the user's message:** `requestTabAutoName()`, `collectNamingPrompt()`, `requestWizardTabAutoName()`, `queuedItemNamingText()` in `src/renderer/services/tabAutoNaming.ts`
- **Closing a tab while the unread filter is on:** `closeTab()`'s third argument is an OVERRIDE; omit it and `src/renderer/utils/tabHelpers/index.ts` reads `uiStore.showUnreadOnly`
- **Ending a turn with no process exit:** `settleTabThinkingState(session, tabId)` in `src/renderer/utils/tabHelpers/index.ts`
- **Never leaving an agent with an empty tab strip:** `ensureAgentHasVisibleTab()`, `agentHasVisibleTab()`, `createBlankAiTab()` in `src/renderer/utils/unifiedTabOrderUtils.ts`
- **Terminal scrollback persistence:** `serializeScrollbackWithinCap()`, `TERMINAL_SCROLLBACK_MAX_BYTES` in `src/shared/terminalScrollback.ts`; `src/main/terminal-scrollback-store.ts`; `collectTerminalScrollbackKeys()` in `src/renderer/utils/terminalTabHelpers.ts`
- **Which file a file tab's unsaved edits belong to:** `nextEditContentPath()`, `draftWrittenElsewhere()` in `src/renderer/hooks/tabs/internal/filePreviewTabHelpers.ts`, over `FilePreviewTab.editContentPath`
- **Handing the agent back when a shell command or a CLI playbook ends:** `settleAgentStateFromTabs(session)` in `src/renderer/utils/tabHelpers` (never gate on `aiPid`, which per-tab agents leave at 0 or -1)
- **Agent state from tab states another client reported:** `syncAgentStateToTabs(session)` in `src/renderer/utils/tabHelpers` (the web-desktop inventory sync)
- **A tab's own process produced output:** `markTabBusyFromOutput(session, tabId)` in `src/renderer/utils/tabHelpers`, via `noteLiveTabOutput()` in `src/renderer/hooks/agent/internal/helpers/liveTabOutput.ts` (check the tab first; write only when it is not already busy)
- **Stopping a running turn (Stop pill, REST, `maestro-cli interrupt`):** `interruptTurn(sessionId, { tabId? })` in `src/renderer/services/turnInterrupt.ts`, wire types in `src/shared/turnInterrupt.ts`; `TURN_CANCELED_NOTE` in `src/shared/maestro-lib/store/transcript.ts`
- **Opening a new AI tab with a prompt from the main process:** `requestNewAITabWithPrompt()` in `src/main/utils/new-ai-tab-request.ts`
- **Stop and a pending auto-retry:** `stopRetriesForAgent(sessionId, tabId?)` in `src/renderer/stores/retryStore.ts` (not `cancelRetry`, which raises the blocking error state)
- **Killing every AI process an agent owns:** `killAgentAiProcesses(agentId)` in `src/renderer/services/process.ts` (never kill the bare `{id}-ai`, which no per-tab turn uses)
- **Toggling the unread filters:** `toggleTabUnreadFilter()`, `toggleAllUnreadFilters()`, and `areUnreadFiltersActive()` in `src/renderer/services/unreadFilters.ts`
- **Creating a tab straight into a tile:** `tileNewTab()` / `canTileNewTab()` in `src/renderer/hooks/tabs/tileNewTab.ts`
- **Restoring an AI tab's scroll position:** `initialScrollTop` + `initialIsAtBottom`, consumed by `useTerminalOutputScroll()` in `src/renderer/components/TerminalOutput/hooks/useTerminalOutputScroll.ts`
- **How big a tab's conversation is and how long it ran:** `computeTabConversationStats()`, `formatConversationDuration()` in `src/shared/tabConversationStats.ts`
- **A tab's context fill from its stored usage:** `readTabContextUsage(usageStats, agentId)` in `src/renderer/utils/contextUsage.ts` (the Tab Switcher gauge and the continuity preview; null is no reading, never 0%)
- **What a snooze opener was handed:** `resolveSnoozeTarget(session, id)` in `src/renderer/utils/snoozeHelpers.ts`
- **Parking, waking, dismissing, or rescheduling ONE snooze:** `snoozeTabWithMirror()`, `wakeSnoozeNow()`, `dismissSnoozeNow()`, `rescheduleSnoozeNow()` in `src/renderer/services/snoozeActions.ts`

#### Composer, queue, and transcript

- **Native current-turn observation:** `isCurrentTurnCursor()`, `sameCurrentTurnCursor()`, `composeCurrentTurn()`, `currentTurnMessages()`, `isNativeQuestionRequest()`, `nativeQuestionMessage()` in `src/shared/currentTurn.ts`
- **Coalescing Pianola scope wakeups:** `PianolaScopeWakeups` in `src/cli/commands/pianola-scope-watch.ts`
- **Passive Pianola owner selection:** `pianolaOwnerSelectionState()` in `src/shared/pianola/pianola-scope.ts`

- **Command mode (`!`) is STATE, not a text prefix, and it is a LADDER:** the mode is STATE, never a leading `!`: `composerInputStore.aiCommandMode` (`'off' | 'shell' | 'ai'`), read through `isShellCommandMode()`, `isAiCommandMode()`, `normalizeComposerCommandMode()` in `src/renderer/utils/shellCommandInput.ts`
- **Maestro's own slash commands (`/history`, `/skills`, `/wizard`, `/btw`):** `parseMaestroBuiltinCommand()`, `runsOutsideComposer()` in `src/shared/maestroBuiltinCommands.ts`; `runMaestroBuiltinCommand()`, `registerMaestroBuiltinCommandHandlers()` in `src/renderer/services/maestroBuiltinCommands.ts`
- **Workbench slash commands and aliases:** `resolveWorkbenchCommand()` in `src/renderer/slashCommands.ts`
- **What `/history` and `/skills` write, and running them with no desktop:** `HISTORY_COMMAND_TEXT`, `historySynopsisPrompt()`, `formatClaudeSkillsMessage()` in `src/shared/maestroBuiltinCommandText.ts`; `createRuntimeBuiltinCommands()` in `src/shared/maestro-lib/runtime/builtin-commands.ts`
- **Drawing a tab its host wrote outside a turn (`/skills`, `/history`):** `TRANSCRIPT_CHANGED_CHANNEL`, `transcriptChangedArgs()`, `parseTranscriptChangedFrame()` in `src/shared/maestro-lib/client/bridge-frames.ts`
- **The History Entry Added toast (a local `/history` and a hosted one):** `notifyHistoryEntryAdded()`, `watchHostedHistoryCommand()`, `hostedTranscriptBaseline()` in `src/renderer/services/historyEntryToast.ts`; `readHistoryCommandOutcome()` in `src/shared/maestroBuiltinCommandText.ts`
- **The Synopsis toast (a local turn's and a hosted turn's):** `notifySynopsisSaved()`, `watchHostedTurnSynopsis()`, `HOSTED_HISTORY_ANNOUNCE_GRACE_MS` in `src/renderer/services/historyEntryToast.ts`
- **A `/btw` side question (which tab, the fork, the turn):** `resolveSideQuestionTarget()`, `sideQuestionForkRefusal()` in `src/shared/sideQuestion.ts`; `assembleSideQuestionTurn()` in `src/shared/maestro-lib/turns/assemble.ts`; `createRuntimeSideQuestions()` in `src/shared/maestro-lib/runtime/side-questions.ts`
- **Run a shell command from the chat:** `dispatchShellCommand()`, `runShellCommand()`, `cancelShellCommand()`, `resolveCommandCwd()` in `src/renderer/services/shellCommand.ts`
- **Running a shell code fence from an agent's reply:** `requestCodeFenceCommand()` / `CODE_FENCE_COMMAND_EVENT` in `src/renderer/services/codeFenceCommand.ts`, `isRunnableShellLanguage()` / `commandFromShellFence()` in `src/renderer/utils/shellCommandInput.ts`, drawn by `<CodeRunButton>`
- **Ask the model for a shell command (AI command mode):** `requestAiCommand()`, `acceptAiCommand()`, `dismissAiCommand()` in `src/renderer/services/aiCommand.ts`; prompt in `src/prompts/ai-command.md`
- **A composer's send column (notification bell + Send):** `<ComposerSendColumn>` in `src/renderer/components/ChatComposer/ComposerSendColumn.tsx`
- **The A Cappella microphone under a composer's Send:** `<ComposerVoiceSessionButton>` in `src/renderer/components/ChatComposer/ComposerVoiceSessionButton.tsx`, passed as `sendColumnExtras` (`belowSend` on `<ComposerSendColumn>`)
- **Quoting a passage into the agent's message box from outside the chat:** `quoteIntoAgentComposer()`, `insertIntoAgentComposer()`, `resolveComposerTarget()` in `src/renderer/services/quoteIntoComposer.ts`, over `appendQuoteToDraft()`, `appendBlockToDraft()` in `src/renderer/utils/quoteSelection.ts`
- **Line review comments (pin comments to lines, send them as one review):** `createReviewCommentStore()` in `src/renderer/stores/reviewCommentStore.ts`, `formatReviewPrompt()` in `src/renderer/utils/reviewPrompt.ts`, `sendReviewPrompt()` in `src/renderer/services/reviewDelivery.ts`
- **Picking an element or a region in a browser tab (Design Mode):** `captureDesignPick()`, `captureDesignRegion()`, `designModeGuestCall()` in `src/renderer/utils/designModePicker.ts`; `deliverDesignPick()` in `src/renderer/services/designModePick.ts`; `readBrowserPickTarget()` in `src/shared/coworkingBrowser.ts`
- **A Design Mode pick as a composer chip (stage, queue, edit, expand at send, CLI):** `stageDesignPickOnAgent()` in `src/renderer/services/quoteIntoComposer.ts`, `queueDesignPick()` in `src/renderer/services/designModePick.ts`, `getStagedDesignPicks()` in `src/renderer/services/stagedDesignPicks.ts`
- **Showing a browser tab's page at a set width (Fit / Desktop / Laptop / Tablet / Phone):** `BROWSER_VIEWPORT_PRESETS`, `parseBrowserViewportPreset()`, `browserViewportWidth()` in `src/shared/browserViewport.ts`; `computeBrowserViewportBox()` in `src/renderer/utils/browserViewport.ts`
- **A composer's Attach Image input:** `<ImageAttachInput ref>` / `stageImageFiles()` in `src/renderer/components/ChatComposer/ImageAttachInput.tsx`
- **Whether a composer paste carries an image:** `clipboardHasImage()` in `src/renderer/components/ChatComposer/pasteTrim.ts`.
- **Pasting text into a message box without the blank lines around it:** `stripBlankLineEdges()` in `src/shared/stringUtils.ts`, `pasteTextWithoutBlankLineEdges()`, `insertTextIntoField()` in `src/renderer/utils/pasteText.ts`
- **Composer keys both chat composers share (Cmd+F, `@` picker, Tab, Enter / Cmd+Enter, Escape):** `handleComposerFindKey()`, `handleComposerPickerKey()`, `handleComposerAgentTabKey()`, `handleComposerSendKey()` in `src/renderer/hooks/input/composerKeyDown.ts`
- **Which optional controls a composer toolbar offers:** `deriveAiComposerCapabilities()`, `deriveGroupChatComposerCapabilities()`, `aiCanAttachImages()`, `canModeratorReadImages()`, `flashModeratorCannotReadImages()`, `GROUP_CHAT_COMPOSER_CAPABILITIES` in `src/renderer/components/ChatComposer/capabilities.ts`
- **A chat composer's textarea with live `@mention` chips:** `<ComposerTextarea>` in `src/renderer/components/ChatComposer/ComposerTextarea.tsx`
- **The chat composer shell both surfaces render:** `<ChatComposerFrame>`, `useChatComposerFold()` in `src/renderer/components/ChatComposer/ChatComposerFrame.tsx`
- **Detecting an active IME composition:** `isImeComposing()` in `src/renderer/utils/ime.ts`
- **Shell tab completion:** `useTabCompletion()` in `src/renderer/hooks/input/useTabCompletion.ts` (terminal composer and command mode)
- **Revealing output the user asked for, past a paused auto-scroll:** `requestTranscriptScrollToBottom(sessionId, tabId)` in `src/renderer/services/transcriptScroll.ts`
- **Appending to a transcript entry:** `canAppendToLogEntry(entry, source)` / `isSelfContainedCard(entry)` in `src/renderer/utils/logEntries.ts`
- **`{{template}}` variable autocomplete:** `useTemplateAutocompleteEngine()` in `src/renderer/hooks/input/useTemplateAutocompleteEngine.ts`, bound by `useTemplateAutocomplete()` (textarea) or `useEditorTemplateAutocomplete()` (CodeMirror)
- **Sending a prompt to an agent from outside the composer:** `enqueuePromptForTab()`, `buildQueuedMessageItem()` in `src/renderer/services/queuedPrompt.ts` (queue it, do not spawn it; `planMentions: false` for text the user did not write)
- **Running or withdrawing one queued item now:** `sendQueuedItemNow()`, `removeQueuedItem()` in `src/renderer/services/queuedPrompt.ts`
- **The tab a queued item is going to:** `resolveQueuedItemTabName(session, item)` in `src/renderer/utils/executionQueue.ts` (label), `resolveQueuedItemTarget()` in `src/renderer/utils/tabHelpers` (tab); never render `item.tabName`
- **Whether a queued item's tab is still mid-turn:** `isQueuedItemTargetBusy(session, item)` in `src/renderer/utils/tabHelpers` (every queue drain path asks it before dequeuing)
- **Why a queued item waits, and which item drains next:** `queueItemHold()`, `queueItemHeld()`, `agentRetryWallTabId()`, `retryWallWaitText()` in `src/renderer/utils/queueHolds.ts`; `queueRetryHolds()`, `useAgentRetryWallTabId()` in `src/renderer/stores/retryStore.ts`
- **The images of two merged queued messages:** `joinMergedQueueImages()` in `src/shared/maestro-lib/turns/queue.ts`
- **Editing the newest queued message:** `requestEditLastQueuedMessage()` in `src/renderer/services/editQueuedMessage.ts`
- **Recovering a turn refused on the context limit:** `getContextCompactCommand()` in `src/shared/contextCompaction.ts`; `compactTabContext()`, `recordContextCompaction()` in `src/renderer/services/contextCompaction.ts`; driven by `scheduleRetryForError()` in `src/renderer/stores/retryStore.ts`
- **Evidence digest of a conversation, for a continuation:** `buildContextDigest()`, `DEFAULT_DIGEST_CHARS` in `src/shared/contextDigest.ts`; `buildContinuityDigest()` on `contextSummarizationService` in `src/renderer/services/contextSummarizer.ts`
- **The explicit continuity preview of ONE tab (gates, wire form, who may call it):** `planContinuityPreview()`, `continuityWire()` in `src/shared/continuityPreview.ts`, reached by `useSummarizeAndContinue().previewContinuity()`, `maestro-cli tab continuity` and `<ContinuityPreviewModal>`
- **What a transcript shows about repetition and readiness (the context signals):** `buildContextSignals()`, `formatContextSignals()`, `signalsToWire()`, `SIGNAL_LIMITS` in `src/shared/contextSignals.ts`; shown only by the continuity preview
- **The routing a tab's next turn is configured with:** `describeContinuationRouting()`, `describeRoutingLines()` in `src/shared/continuationRouting.ts` (settings, not a launch; owner gates first)
- **Whether a Force Send control exists at all:** `shouldOfferForceSend()`, `getForceSendEligibility()`, `getForceSendTitle()` in `src/renderer/utils/executionQueue.ts`
- **Model/effort badges on a finished turn:** `<TurnSettingPills>` in `src/renderer/components/ui/TurnSettingPills.tsx`; settings are stamped at SEND by `codifyTurnSettings()`, `queuedSettingsFromOtherProvider()` in `src/renderer/utils/providerTabSessions.ts`
- **The settings a queued message carries to a host:** `queuedTurnOverrides()`, `withQueuedTurnOverrides()`, `queuedItemRunsReadOnly()` in `src/shared/queuedTurnSettings.ts`; `normalizeTurnOverrides()` in `src/shared/maestro-lib/client/types.ts`
- **The cadence a streaming reply is drawn at:** `STREAM_FLUSH_INTERVAL_MS` in `src/shared/streamFlushInterval.ts`
- **Thinking mode (`'off' | 'on' | 'sticky'`):** `THINKING_MODES`, `nextThinkingMode()`, `asThinkingMode()`, `logsKeptAtTurnEnd()`, `logsShownMidTurn()` in `src/shared/types.ts`
- **Chat Raw Text mode (raw Markdown in every chat):** `toggleChatRawTextMode()`, `setChatRawTextModeFromUser()` in `src/renderer/services/chatRawTextMode.ts`
- **Changing a tab's Thinking mode (the one write):** `setTabThinkingMode()`, `cycleTabThinkingMode()` in `src/renderer/services/tabThinkingMode.ts`
- **The red Stop pill:** `<StopTurnButton>` in `src/renderer/components/ui/StopTurnButton.tsx`
- **Opening the expanded staged-image organizer:** `requestOpenStagedImagesOrganizer()` in `src/renderer/services/stagedImagesOrganizer.ts`
- **The label above a form field:** `<FormFieldLabel theme htmlFor?>` in `src/renderer/components/ui/FormFieldLabel.tsx`
- **The `src` of a conversation image:** `displayImageSrc(src)` in `src/renderer/utils/sessionImageSrc.ts`, over `src/shared/sessionImageRefs.ts`; a chip wraps the RESULT in `sessionImageThumbnailSrc()`
- **Referencing / thumbnailing a pasted transcript image:** `isSessionImageRef()`, `sessionImageThumbnailSrc()` in `src/shared/sessionImageRefs.ts`
- **Storing a pasted image as a file (the session image store):** `createSessionImageStore()`, `hasInlineSessionImages()`, `isInlineImageDataUrl()`, `extFromMediaType()` in `src/shared/maestro-lib/store/session-images.ts`; the desktop's wrapper is `src/main/storage/session-image-store.ts`
- **Comparing two images by content (a ref on one machine, a data URL on the wire):** `sessionImageContentSha256()` in `src/shared/maestro-lib/store/session-images.ts`; `sessionImageRefSha256()` in `src/shared/sessionImageRefs.ts`

#### Cross-agent consults

- **Consulting another agent from a message (`@mention`):** `planCrossAgentMentions()`, `dispatchCrossAgentMentions()`, `dispatchCrossAgentMentionsForMessage()`, `queuedMentionFields()` in `src/renderer/services/crossAgentMentions.ts` (plan at submit, fire when the item is the agent's turn)
- **Holding a mentioning turn open until its consult replies:** `holdTurnForConsults()`, `settleConsultHold()`, `withConsultPendingNote()`, `consultPendingNoteText()`, `handoffPendingNoteText()`, `ConsultHoldSettings` in `src/renderer/services/crossAgentConsultHold.ts`
- **When a mention runs (parallel / consult first / hand-off):** `inferMentionTiming()`, `parseMentionRoutingField()`, `isMentionRouting()` in `src/shared/crossAgentContext.ts`; `armMentionHandoff()`, `releaseMentionHandoff()`, `dropMentionHandoffs()` in `src/renderer/services/crossAgentHandoff.ts`
- **An `@mention` typed for a hosted agent (consulted here, the turn sent to its host):** `mentionTurnNotes()` in `src/renderer/services/crossAgentMentions.ts`; `queuedItemMentionPlan()`, `fireHostStartedMentions()` in `src/renderer/services/hostedQueuedTurn.ts`
- **Agent-only text a turn carries to a host (`agentContext`, `agentNotes`):** `readTurnAgentText()`, `MAX_TURN_AGENT_TEXT_CHARS`, `HOST_CAPABILITIES`, `parseHostCapabilities()` in `src/shared/maestro-lib/client/types.ts`; `withTurnAgentText()`, `appendAgentNotes()` in `src/shared/maestro-lib/turns/prompt.ts`
- **A hosted agent's hand-off (released when its host's turn ends):** `markHandoffSentToHost()`, `followHostedHandoffs()`, `hostedHandoffStep()`, `hostedHandoffTurn()`, `releaseHostedHandoff()`, `handoffSendBoundary()`, `deferHostedHandoff()` in `src/renderer/services/crossAgentHandoff.ts`
- **Whether a host-queued mention's own turn started:** `judgeUnnamedHostStart()`, `hostRanMessage()`, `HOST_QUEUE_START_GRACE_MS` in `src/renderer/services/crossAgentHandoff.ts`; `hostTabTurnStartedAt()` in `src/renderer/utils/hostedSession.ts`
- **Letting go of a consult that waits on a host start:** `pruneHostStartedMentions()`, `dropStoppedHostStartMentions()` in `src/renderer/services/hostedQueuedTurn.ts`; `noteSkippedMention()` in `src/renderer/services/crossAgentHandoff.ts`
- **Settling a waiting consult once its host answers a Stop:** `settleStoppedHostStartMentions()`, `HostStopToken` in `src/renderer/services/hostedQueuedTurn.ts`; `HostStopAnswer`, `STOP_QUEUE_READ_MS` in `src/shared/maestro-lib/client/peer-actions.ts`; `parseStoppedItemIds()` in `src/shared/turnInterrupt.ts`
- **An agent asking another agent (`maestro-cli ask`):** `runCrossAgentAsk()` in `src/renderer/services/crossAgentAsk.ts` (a question is `ask`, never `dispatch`)
- **Marking an agent's own hand-off in its transcript (`dispatch` / `ask` from its shell):** `readCallerIdentity()`, `callerMessageFields()`, `isSelfDispatch()` in `src/shared/agentDelegation.ts`; `recordAgentDelegation()`, `settleAgentDelegation()` in `src/renderer/services/agentDelegation.ts`
- **The consultation budget setting (peer consults and delegations per user message):** `MAX_CONSULTATIONS_PER_TURN_SETTING`, `DEFAULT_MAX_CONSULTATIONS_PER_TURN`, `normalizeMaxConsultationsPerTurn()` in `src/shared/consultBudget.ts` (`0` is a real value; never `|| 25`)
- **Spending a consult chain's budget (the shared counter):** `spendConsultBudget()`, `readConsultBudgetSpent()`, `sweepExpiredChains()`, `newConsultChainId()` in `src/main/peer-consults/consult-budget.ts`; `isConsultChainId()` in `src/shared/consultBudget.ts` (fails closed; tests pass `dataDir`)
- **Which consult chain a spawned agent is in (`MAESTRO_CONSULT_CHAIN` / `MAESTRO_CONSULT_DEPTH`):** `readConsultChainEnv()`, `buildConsultChainEnv()`, `childConsultChain()`, `parseConsultChain()`, `withoutConsultChainEnv()`, `ConsultChain` in `src/shared/consultBudget.ts`
- **Admitting a consult or delegation (spend, refuse, place the target):** `admitConsult()` in `src/main/peer-consults/consult-budget.ts`; `admitCliConsult()` in `src/cli/services/consult-budget-guard.ts`; `describeConsultBudgetRefusal()` in `src/shared/consultBudget.ts`; `SpawnAgentOptions.consultChain`
- **Telling an agent what is left of its consult budget (the Peer Agents sentence):** `readConsultBudgetStatus(turn, options?)` in `src/main/peer-consults/consult-budget.ts`; `ConsultBudgetStatus`, `remainingConsultBudget()` in `src/shared/consultBudget.ts`; `PeerPromptOptions.budget` in `src/shared/peerAgents.ts`
- **The fleet's peer relationships as one directed graph (the Delegation Graph):** `buildDelegationGraph(scope, sessions)`, `edgeBetween()`, `isMutual()`, `delegationEdgeId()`, `connectedAgentIds()`, `delegationGraphStats()` in `src/shared/delegationGraph.ts` (calls `resolvePeerRoster()`; never restate precedence)
- **Where an agent sits on the Delegation Graph (saved per scope):** `useDelegationGraphLayout(scope)` in `src/renderer/components/DelegationGraph/useDelegationGraphLayout.ts`; `scopeStorageKey()`, `mergeSavedPositions()`, `prunePositions()` in `src/shared/delegationGraphLayout.ts` (never `saveNodePositions()`)
- **The Delegation Graph's layout names and edge line:** `nextDelegationLayout()`, `isDelegationLayoutType()` in `src/renderer/components/DelegationGraph/delegationLayoutTypes.ts`; `graphEdgeGeometry()` in `src/renderer/utils/graphEdgeGeometry.ts`
- **Drawing and arranging the Delegation Graph:** `<DelegationGraphModal>`, `<DelegationGraphView>`, `useDelegationGraphModel(scope)`, `arrangeDelegationGraph()`, `computeDelegationLayout()` in `src/renderer/components/DelegationGraph/`; `delegationRosterEquality()` in `src/renderer/stores/sessionEquality.ts`
- **Writing a relationship from the Delegation Graph:** `writeDelegationEdge()`, `deleteDelegationEdge()` in `src/renderer/services/delegationGraphEdits.ts`; `peerAgentEditsProblem()`, `resolveGrantedPeer()` in `src/shared/peerAgents.ts`; `<DelegationEdgeEditor>` in `src/renderer/components/DelegationGraph/`
- **A group's Group Lead (its gateway agent):** `groupLeadId()`, `resolveGroupLeads()`, `groupLedBy()`, `groupLeadProblem()`, `withGroupLead()` in `src/shared/groupLead.ts`; `<GroupLeadField>` in `src/renderer/components/GroupSettingsModal/GroupLeadField.tsx`
- **Running a consult (prompt, budgets, completion, Stop):** `createConsultService()` in `src/shared/maestro-lib/agents/consult.ts`
- **Capping an agent's hidden consult tabs:** `MAX_CONSULT_TABS_PER_AGENT`, `consultTabToReplace()`, `consultTabLastUsedAt()` in `src/shared/maestro-lib/agents/rules.ts`
- **Which agents a message mentions, and the `@` picker's rules:** `planMentions()`, `resolveMentionedTargetSessionIds()`, `buildAgentMentionSuggestions()` in `src/shared/maestro-lib/mentions/roster.ts`

#### Auto Run, Cue, Group Chat, Director's Notes

- **Importing a Cue bundle into a data dir:** `planCueBundleImport()`, `importCueBundle()` in `src/main/cue/bundle/cue-bundle-importer.ts` (dry run, workspace mapping, atomic write)
- **Merging subscriptions into an existing cue.yaml:** `mergeSubscriptionsIntoCueYaml()`, `writeCueYamlAtomicSync()` in `src/main/cue/cue-scheduled-tasks.ts` and `src/main/cue/cue-yaml-write.ts`
- **Coordinating a cue.yaml read-modify-write (any writer):** `guardedCueYamlWriteSync()`, `lockedCueYamlWriteSync()`, `updateCueYaml()`, `withCueYamlLock()`, `CueYamlConflictError` in `src/main/cue/cue-yaml-write.ts`
- **The GitHub token Cue's own `gh` calls run with:** `buildGhEnv(base)`, `GH_TOKEN_SECRET_NAMES` in `src/main/cue/cue-gh-token.ts` (reads secret files before env; scrubs tokens from failures)
- **Health of a headless Cue engine (`/healthz`, `/readyz`, `/status`):** `createCueEngineHealth()` in `src/main/cue/cue-engine-health.ts`, served by `startCueStatusServer()` in `src/main/cue/cue-status-server.ts`
- **Telling someone outside about a headless Cue notification:** `createCueNotifyWebhook()`, `parseNotifyWebhookUrl()` in `src/main/cue/cue-notify-webhook.ts` (`--notify-webhook` for notifications)
- **Telling systemd about a headless Cue engine:** `createSystemdNotifier()`, `watchdogIntervalMs()` in `src/main/cue/cue-systemd-notify.ts` (driven by `CueEngineHealth` for READY, WATCHDOG, STOPPING)
- **Stopping a headless Cue engine without losing work:** `CueEngine.drain()` / `forceStop()` in `src/main/cue/cue-engine.ts` (never `stop()`, which deletes the persisted queue)
- **Whether a data dir can run Cue unattended:** `checkCueReadiness()`, `formatCueReadiness()` in `src/main/cue/cue-readiness.ts` (behind `cue engine check`, `--require-ready`, and `/readyz`)
- **Redacting credentials from text that leaves the machine:** `redactCredentialTokens()`, `containsCredentialToken()` in `src/shared/agent-run/redact.ts`
- **Auto model choice:** `isAutoModel()`, `AUTO_MODEL`, `AUTO_MODEL_LABEL` in `src/shared/autoModel.ts`
- **Settling a Pianola decision:** `resolvePianolaDecision()` in `src/main/pianola/pianola-decisions.ts`; lifecycle transitions in `src/shared/pianola/pianola-decision-lifecycle.ts`
- **Model tier / effort level (`'low' | 'medium' | 'high'`):** `resolveTierModel()`, `resolveEffortLevel()`, `cheapTurnSettings()`, `cheapResumeTurnSettings()` in `src/shared/modelTiers.ts`; `findActiveModelHint()` in `src/shared/autorunModelHints.ts`; `resolveTurnSettings()` in `src/shared/autorunTurnSettings.ts`
- **Which target a tier launches on (agent, harness default, built-in):** `resolveTierTarget()`, `tierTargetLaunch()`, `resolveTierLaunch()`, `tierLaunchKey()` in `src/shared/modelTiers.ts`; `turnRunOnTarget()` in `src/shared/autorunTurnSettings.ts`
- **The tier and effort a slash command runs at:** `resolveCommandTurnSettings()`, `effectiveCommandLevels()` in `src/shared/customCommandLevels.ts`; `withCommandTurnLevels()` in `src/renderer/utils/providerTabSessions.ts`; `<CommandLevelFields>` in `src/renderer/components/shared/`
- **Whether the account offers a tier model:** `unofferedTierModel()`, `tierNeedsOfferedModels()`, `TierRouting.offeredModels` in `src/shared/modelTiers.ts`
- **Showing and editing tier targets:** `agentTierRows()`, `tierRowRecord()`, `parseTierTargetsEdit()`, `tierPillLabel()`, `suggestHarnessTierDefaults()`, `staleTierModels()` in `src/shared/modelTiers.ts`; `<TierTargetsField>` in `src/renderer/components/shared/TierTargetsField.tsx`
- **A provider refusing an effort level:** `parseEffortRejection()`, `noteEffortRejection()` in `src/shared/effortRejection.ts`; `rejectedEffortForLevel()` in `src/shared/modelTiers.ts`; `armEffortFallback()` in `src/renderer/services/effortRejection.ts`
- **A synopsis turn (the cheap summary resumed on a finished session):** the model rule is `cheapResumeTurnSettings()` in `src/shared/modelTiers.ts`; the gate is `turnDidMeaningfulWork()`, `thinkingLogsRecorded()` in `src/shared/synopsis.ts`; the CLI turn is `requestCliSynopsis()` in `src/cli/services/synopsis.ts`
- **Un-parking an Auto Run stopped on an error:** `registerBatchResumer()`, `getBatchResumer()` in `src/renderer/services/batchResumer.ts`; `resolveAutoResumePolicy()` in `src/shared/autorunAutoResume.ts`; `scheduleAutoResume()`, `cancelPendingAutoResume()` in `src/renderer/stores/autoRunResumeStore.ts`
- **Carrying a running Auto Run across an update restart or a confirmed quit:** `saveAutoRunsForRestart()`, `resumeAutoRunsAfterRestart()` in `src/renderer/services/autoRunRestartResume.ts`, over `src/shared/autorunRestartResume.ts`.
- **Auto Run markers (HITL / halt / model hint):** `scanMaestroMarkers()`, `findPendingHitlGate()`, `detectHaltMarker()`, `hasMaestroMarker()` in `src/shared/autorunMarkers.ts`, rendered by `<MarkerPill>`
- **Turning an Auto Run prompt template into a task prompt:** `resolveAutoRunPromptTemplate()`, `namesAutoRunDocument()` in `src/shared/autorunPromptTemplate.ts`; desktop `buildDesktopAutoRunPrompt()` / `prepareDesktopAutoRunPrompt()` in `src/renderer/hooks/batch/batchUtils.ts`
- **Whether an untyped value is a task-selection mode:** `isTaskSelectionMode()` in `src/shared/types.ts`
- **Auto Run steering notes (mid-run course correction):** `formatSteeringNotesBlock()` in `src/shared/autorunSteering.ts`; `submitSteeringNote()`, `recordSteeringResponse()`, `runRemoteSteeringCommand()` in `src/renderer/services/autoRunSteering.ts`; wire shape in `src/shared/autoRunSteeringCommands.ts`
- **Steering a hosted agent's Auto Run (its notes live on its host):** `createSteeringLedger()` in `src/shared/maestro-lib/runtime/autorun-steering.ts`; `refreshHostedSteering()`, `answerSteeringCommand()` in `src/renderer/services/autoRunSteering.ts`; `steerMirrorAutoRun()` in `src/renderer/services/peerMirror.ts`
- **A hosted steering note its host did not take:** `forgetHostedSteering()` in `src/renderer/services/autoRunSteering.ts`; `MirrorSteeringAnswer` in `src/renderer/services/peerMirror.ts`; `returnDraft()`, `takeReturnedDrafts()` in `src/renderer/stores/autoRunSteeringStore.ts`
- **Feeding the Thought Stream (a local run and a hosted run):** `createThoughtCoalescer()`, `captureToolActivity()` in `src/renderer/stores/thoughtStreamStore.ts`; `feedHostedAutoRunActivity()` in `src/renderer/services/hostedAgentSync.ts`; `toolStateOf()` in `src/shared/maestro-lib/runtime/autorun-turns.ts`
- **What a tool event carries to the Thought Stream (no output):** `toolActivityState()`, `describeToolActivityStatus()` in `src/shared/toolActivityLabel.ts`
- **Starting a group chat `!autorun` participant's run:** `startGroupChatAutoRun()`, `groupChatAutoRunFailure()` in `src/renderer/services/groupChatAutoRun.ts`; `useGroupChatAutoRunTrigger()` in `src/renderer/hooks/groupChat/useGroupChatAutoRunTrigger.ts`
- **Auto Run delegation (a task hands work to another agent):** `formatDelegationResultsBlock()`, `applyAutoRunDelegationEvent()`, `dispatchReportsToAutoRun()` in `src/shared/autoRunDelegation.ts`; `awaitDelegationsBeforeTurn()`, `settleDelegationsAtRunEnd()` in `src/renderer/services/autoRunDelegations.ts`
- **Fence-aware markdown scanning:** `forEachMarkdownLine()`, `UNCHECKED_TASK_REGEX`, `CHECKED_TASK_COUNT_REGEX`, `CHECKED_TASK_REGEX`, `listUncheckedTaskTexts()` in `src/shared/markdownTaskScan.ts`
- **Cache folders a document scan must not descend into:** `CACHEDIR_TAG_FILE`, `isCacheTaggedListing()`, `withoutCacheTaggedPaths()` in `src/shared/cacheDirTag.ts`
- **Auto Run document names (absolute path to folder-relative):** `resolveAutoRunDocumentName()`, `resolveAutoRunDocumentNames()` in `src/shared/autoRunDocumentPaths.ts`
- **Ordering the Auto Run run list from the picker:** `applySelectionOrder()`, `selectFolderFiles()` in `src/renderer/utils/documentSelectionOrder.ts`
- **Whether an Auto Run is parked waiting on the user:** `useAutoRunErrorPaused(sessionId)` in `src/renderer/hooks/batch/useAutoRunPause.ts` (never `errorPaused` off the `batchRunState` prop)
- **Folding a disk change into an Auto Run draft:** `reconcileDiskContent()`, `isAutoRunDocumentLocked()` in `src/renderer/utils/autoRunDraft.ts`
- **When an automatic update may restart (wait vs. resume):** `decideAutoUpdateRestart()`, `projectAutoRunRemaining()` in `src/shared/autoUpdatePolicy.ts`; `evaluateAutoUpdateRestart()` in `src/renderer/services/autoUpdate.ts`
- **Auto Run percent complete and ETA:** `autoRunProgressPercent()`, `estimateAutoRunEta()` in `src/shared/autorunProgress.ts`, drawn by `<AutoRunProgressStats>`
- **An Auto Run as a printed programme:** `createAutoRunProgrammeLedger()`, `buildAutoRunProgramme()` in `src/shared/autoRunProgramme.ts`; `renderAutoRunProgrammeImage()` in `src/renderer/components/AutoRunProgramme/programmeImage.ts`
- **An Auto Run's progress frame on the wire:** `parseAutoRunProgress()` in `src/shared/maestro-lib/autorun/progress.ts`; `progressToWire()` in `src/shared/maestro-lib/runtime/server-frames.ts`
- **Which agent an Auto Run executes in (worktree targets):** `resolveAutoRunDispatchTarget()` in `src/renderer/services/autoRunDispatchTarget.ts`; cue.yaml spelling in `src/shared/cue/autorun-worktree.ts`
- **Scheduled Tasks (clock-driven Cue subs):** types and pure helpers in `src/shared/cue/scheduled-tasks.ts`, filesystem work in `src/main/cue/cue-scheduled-tasks.ts`
- **Editing one Cue subscription in place:** `patchSubscriptionInYaml()`, `setSubscriptionTurnSettings()`, `findSubscriptionsByName()` in `src/main/cue/cue-subscription-edit.ts`; `applyCueTurnSettingsPatch()` in `src/shared/cue/turn-settings.ts`
- **Whether two subscriptions are the same visual trigger:** `triggerGroupKey(sub)` in `src/shared/cue/trigger-group-key.ts`
- **How big a pipeline is on the canvas:** `pipelineCardBounds()`, `nodeFootprintWidth()`, `estimateNodeWidth()` in `src/renderer/components/CuePipelineEditor/utils/nodeFootprint.ts`
- **Which pipelines belong to an agent:** `pipelinesForSession()`, `pipelineInvolvesSession()`, `pipelineNamesDeclaredBySession()` in `src/renderer/components/CuePipelineEditor/utils/pipelineMembership.ts`
- **Where a pipeline is drawn (its one home agent):** `resolvePipelineHomes()` in `src/renderer/components/CuePipelineEditor/utils/pipelineMembership.ts`; cluster box geometry `agentClusterBounds()` in `nodeFootprint.ts`
- **What a group chat does with a message it cannot send yet:** pure rules in `src/shared/groupChatQueueModel.ts`, driven by `src/main/group-chat/group-chat-queue.ts` (the queue is owned by MAIN; the renderer holds a mirror)
- **Refusing an image-bearing group chat send:** `moderatorImagesRefusal()`, `MODERATOR_CANNOT_READ_IMAGES_REASON` in `src/shared/maestro-lib/groupchat/image-gate.ts`
- **A group chat's staged workflow (plan, approval, stages, handoffs):** `createGroupChatWorkflows()` in `src/shared/maestro-lib/groupchat/workflow/controller.ts`; `runGroupChatWorkflowAction()` in `src/shared/maestro-lib/groupchat/workflow/actions.ts`; `saveWorkflowRun()` in `groupchat/storage.ts`
- **How much work happened in a group chat:** `computeGroupChatActivity(entries)` in `src/shared/groupChatActivity.ts` (never the first-to-last message span)
- **Bucketing Director's Notes bullets:** `bucketNarrativeItems()`, `shouldRenderBuckets()`, `buildNarrativeGroupLookup()` in `src/shared/directorNotesGrouping.ts`
- **Which agent a persisted group chat participant came from:** `findSessionForParticipantName(participantName, sessions)` in `src/shared/group-chat-types.ts`
- **Ending an Auto Run whose turn never settles (force-end):** `abortAutoRunTurns()`, `abortableAutoRunSpawn()`, `untilAutoRunTurnAborted()`, `AUTO_RUN_TURN_ABORTED` in `src/renderer/hooks/batch/internal/autoRunTurnAbort.ts`; `isAutoRunAlreadyStopping()` in `src/renderer/stores/batchStore.ts`
- **The Auto-Run Complete toast (a local run and a hosted run's end):** `notifyAutoRunComplete()`, `mirroredRunCompleteInfo()`, `resolveAutoRunGroupName()` in `src/renderer/services/autoRunCompletion.ts`
- **Running an Auto Run with no desktop (launch, progress, pause, stop):** `createRuntimeAutoRun()` in `src/shared/maestro-lib/runtime/autorun.ts`
- **Running a group chat or a consult with no desktop (rounds, `@participant`, `ask`):** `createRuntimeGroupChats()` in `src/shared/maestro-lib/runtime/group-chats.ts`, `createRuntimeConsults()` in `src/shared/maestro-lib/runtime/consults.ts`
- **Prompt Links (`maestro://run/<token>`):** rules in `src/shared/promptLinks.ts`, service in `src/main/prompt-links/index.ts`, renderer gate `openPromptLinks()` / `promptLinksAvailable()` in `src/renderer/services/promptLinks.ts`, log redaction `redactDeepLinkUrl()` in `src/shared/deep-link-urls.ts`

#### Notifications, modals, and surfaces

- **Toast notifications:** `notifyToast({ color, title, message, dismissible? })` in `src/renderer/stores/notificationStore.ts` (async results, errors, sticky messages)
- **Whether in-app toasts are on:** `areToastsEnabled()`, `TOAST_DURATION_OFF`, `resolveEnabledToastDuration()` in `src/shared/toastDuration.ts`; `setToastsEnabled()` (settings store), `toggleInAppToasts()` in `src/renderer/services/inAppToasts.ts` (never compare against `-1`)
- **What a toast click does:** `ToastClickAction` + `parseToastClickAction()` in `src/shared/toastClickAction.ts`, dispatched by `dispatchToastClickAction()` in `src/renderer/services/toastClickActions.ts`
- **Toast history / unread state:** `history`, `markNotificationRead()`, `selectUnreadNotificationCount()` in `src/renderer/stores/notificationStore.ts`; `<NotificationCenter>`, `<NotificationCenterHost>` in `src/renderer/components/NotificationCenter.tsx`
- **Center flash (rapid acks):** `notifyCenterFlash()` in `src/renderer/stores/centerFlashStore.ts`; `flashCopiedToClipboard()` in `src/renderer/utils/flashCopiedToClipboard.ts` (momentary acks; never a Toast for clipboard)
- **A copy button's "Copied" checkmark:** `useCopiedFeedback()`, `COPIED_FEEDBACK_MS` in `src/renderer/hooks/ui/useCopiedFeedback.ts`
- **Keeping toasts off a surface the user works in:** `useToastAvoidZone()`, `toastBottomInset()` in `src/renderer/hooks/ui/useToastAvoidZone.ts`
- **Opening a modal / dashboard by name:** `UI_SURFACES`, `resolveUiSurface()` in `src/shared/uiSurfaces.ts`, dispatched by `openUiSurface()` in `src/renderer/utils/openUiSurface.ts`
- **Whether a modal takes the window over:** `DESTINATION_MODALS`, `registerExternalDestination()` in `src/renderer/stores/modalStore.ts`
- **Opening a modal from inside Settings:** `launchFromSettings(open)` in `src/renderer/utils/launchFromSettings.ts`
- **Tap-vs-hold on a microphone button:** `usePressAndHold()` in `src/renderer/hooks/utils/usePressAndHold.ts`
- **Voice commands that drive the interface (the Operator):** `matchOperatorCommand()`, `navigationAction()`, `OperatorAction` in `src/shared/acappella/operator.ts`; `createVoiceOperatorExecutor()` in `src/main/acappella/dispatch/operator-executor.ts`; `goToUnread()` in `src/renderer/services/unreadNavigation.ts`
- **Moving around the interface from outside the renderer:** `runNavigateCommand()`, `registerCycleAgent()` in `src/renderer/services/interfaceNavigation.ts`; `parseNavigateRequest()` in `src/shared/interfaceNavigation.ts`; `createNavigateRequester()` in `src/main/web-server/callbacks/navigateCallbacks.ts`
- **Opening a terminal or browser tab, writing to a terminal, or closing a tab from main:** `createTabSurfaceRequests()`, `requestCloseAiTab()` in `src/main/web-server/callbacks/tabSurfaceRequests.ts`
- **Opening and shutting the voice microphone without ending the session:** `openVoiceMic({ hold?, scope? })`, `closeVoiceMic({ send?, scope?, endSession? })`, `setVoiceListenMode()`, `toggleVoiceListenMode()`, `notifyVoiceStartFailed()` in `src/renderer/services/voiceListening.ts`
- **Switching the voice mode (Tab / Agent / Conductor):** `useVoiceModeSwitch()` (`mode`, `switchTo()`, `cycle()`) in `src/renderer/components/ACappella/useVoiceModeSwitch.ts`, over `SWITCHABLE_VOICE_MODES`, `stepSwitchableVoiceMode()`, `switchableVoiceMode()`, `scopeForMode()` in `src/shared/acappella/voice-mode.ts`
- **Marking what holds the voice floor (agent, tab, Conductor):** `<VoiceFloorMark>` in `src/renderer/components/ACappella/VoiceFloorMark.tsx`; `<VoiceDock>`, `<VoiceDockButton>` in `src/renderer/components/ACappella/VoiceDock.tsx`; `<VoiceLevelHalo>` in `src/renderer/components/ACappella/VoiceLevelHalo.tsx`
- **Teaching the wake word a phrase from the user's own recordings:** `runWakeEnrollmentRequest()`, `registerWakeEnrollmentService()`, `WakeEnrollmentService` in `src/main/acappella/wake/wake-enrollment-service.ts`; `trainEnrolledWakeModel()` in `src/main/acappella/wake/wake-trainer.ts`
- **Hearing the wake phrase in a transcript, and switching the listen mode by voice:** `findWakeAddress()`, `locateWakePhrase()` in `src/shared/acappella/wake-address.ts`; `matchListenModeCommand()` in `src/shared/acappella/listen-mode.ts`; `applyVoiceListenMode()` in `src/main/ipc/handlers/acappella/listen-mode.ts`
- **A voice action from outside the app (`maestro-cli voice`):** `runVoiceControlRequest()`, `registerVoiceControlService()` in `src/main/acappella/voice-control-service.ts`; wire contract in `src/shared/acappella/voice-control.ts`; `sendVoiceControl()` in `src/cli/services/voice-control.ts`
- **The A Cappella settings blob as a table (what a writer outside the panels checks against):** `VOICE_SETTING_FIELDS`, `voiceSettingProblem()`, `withAgentWakePhrase()` in `src/shared/acappella/voice-settings-schema.ts`; `nestedSettingProblem()` in `src/shared/settingsMetadata.ts`
- **The wake word's front end (audio to classifier windows):** `WakeFrontEnd`, `loadWakeFrontEndModels()`, `createWakeFeaturizer()` in `src/main/acappella/wake/wake-front-end.ts`; shape constants in `src/main/acappella/wake/wake-features.ts`
- **Cutting a microphone stream into bursts of speech:** `SpeechBurstSegmenter` in `src/main/acappella/audio/speech-burst.ts` (lead-in, cap, one hand-over per burst; do not hand-roll another burst buffer beside a `VoiceActivityDetector`)
- **Reading a WAV file a caller named by path:** `readPcmWavFile()` in `src/main/utils/wav-file.ts` (validated, bounded, 16-bit PCM only; the CLI route for audio that normally comes from a microphone)
- **Chatting with a document:** `sendDocumentChatMessage()` / `resetDocumentChat()` / `popOutDocumentChat()` / `readDocumentChatView()` in `src/renderer/services/documentChat.ts`, bound to the panel by `useDocumentChat()` and drawn by `components/DocumentChat/`
- **Covering every window with the Curtains (close, raise, key guard):** `closeCurtains()`, `openCurtains()`, `toggleCurtains()`, `installCurtainsKeyGuard()` in `src/renderer/services/curtains.ts`; `createCurtainsController()` in `src/main/curtains.ts`; `curtainsAudienceLine()` in `src/shared/curtains.ts`
- **Modal layer:** `useModalLayer()` in `src/renderer/hooks/ui/useModalLayer.ts` (do NOT use manual `registerLayer()` boilerplate)
- **A modal whose save can be refused (it closes only on a save that landed):** `useModalSave()`, `MODAL_SAVE_CHANGED_REASON` in `src/renderer/hooks/ui/useModalSave.ts`; `<ModalSaveError>` in `src/renderer/components/ui/ModalSaveError.tsx`; `ModalSaveOutcome` in `src/renderer/types/index.ts`
- **Whether a surface is the topmost layer:** `useIsTopLayer(priority)` in `src/renderer/hooks/ui/useIsTopLayer.ts`
- **Modal / find-bar ESC pill:** `<EscCloseButton>` in `src/renderer/components/ui/EscCloseButton.tsx`
- **The header of a modal the user works in (large title, ESC pill):** `headerVariant="surface"` on `<Modal>` in `src/renderer/components/ui/Modal.tsx`
- **A modal default sized to the screen:** `viewportModalSize({ width, height })` in `src/renderer/utils/modalSizing.ts`
- **A widget that floats over the whole desktop:** `createFloatingWidgetWindow()` in `src/main/floating-widgets/floating-widget-window.ts`, `publishStoreState()` / `mirrorStoreState()` in `src/renderer/utils/windowStoreMirror.ts`, `floatingWidgetsAvailable()` in `src/renderer/utils/floatingWidgetMode.ts`
- **Which macOS spaces a floating window appears in:** `followSpacesWhenSummoned(win)` in `src/main/utils/summoned-spaces.ts`
- **Audio/video playback:** media NEVER becomes a tab: `handleOpenFileTab()` in `src/renderer/hooks/tabs/internal/useFilePreviewTabHandlers.ts` diverts it to `useMediaPlaybackStore` and the one `FloatingMediaPlayer`; `file://` links go through `openFileUrl()` in `src/renderer/utils/openFileUrl.ts`
- **Opening an agent's file from a surface with no file handler:** `openAgentFile()`, `openAgentFileInMainWindow()` in `src/renderer/services/openAgentFile.ts`
- **Opening a clicked link:** `openUrl(url, { ctrlKey })` in `src/renderer/utils/openUrl.ts`, over `parseUrlRoutingHint()` / `isWebUrl()` / `stripUrlRoutingHint()` in `src/shared/urlRoutingHint.ts`
- **Open in Default App / Reveal in Finder from any client:** `openFileForUser()`, `openFileForUserLabel()`, `canRevealOnHost()`, `hostShellAvailable()` in `src/renderer/services/hostShell.ts` (never `shell.openPath` / `showItemInFolder` directly)
- **Right-click menu on an image:** already app-wide via `<ImageContextMenuHost>` in `src/renderer/components/ImageContextMenuHost.tsx`; opt a surface out with `data-no-image-menu`
- **Saving generated image bytes to disk:** `saveImageDataUrlToDisk()`, `saveImageElementToDisk()`, `saveImageToProject()` in `src/renderer/utils/imageExport.ts`
- **Reading a pasted or dropped image (or any Blob) as a data URL:** `readBlobAsDataUrl()`, `imageFilesIn()`, `downscaleImageDataUrl()` in `src/renderer/utils/imageData.ts`
- **Screenshotting a surface exactly as it is painted:** `window.maestro.shell.capturePage(rect?)` (preload `src/main/preload/system.ts`, handler in `src/main/ipc/handlers/system.ts`)
- **Loading an image for canvas compositing:** `loadImageElement(src)` in `src/renderer/utils/loadImage.ts`
- **Wrapping or fitting text on a canvas:** `wrapCanvasText()`, `fitCanvasText()` in `src/renderer/utils/canvasText.ts`
- **Pan and zoom a diagram or image:** `usePanZoom()` in `src/renderer/hooks/ui/usePanZoom.ts`; full-window viewer via `openZoomViewer(element)` in `src/renderer/components/ZoomViewer/zoomViewerStore.ts`
- **Diagram content clipped at the SVG edge:** `expandSvgViewBoxToContent(svg, padding?)` in `src/renderer/utils/svgViewBox.ts`
- **Rendering agent-written mermaid (grammar repair):** `prepareMermaidSource()`, `normalizeMermaidSource()` in `src/shared/mermaidSource.ts`; per-diagram repairs in `src/shared/mermaidDiagramRepairs.ts`
- **Overlapping x-axis labels on a mermaid xychart:** `xyChartLabelRotation()`, `withXyChartLabelRotation()`, `anchorRotatedXyChartLabels()` in `src/renderer/utils/xyChartAxisLabels.ts`
- **The message of a rejected IPC call:** `ipcErrorMessage(error, fallback?)` in `src/shared/serializeError.ts` (renderer compatibility export in `src/renderer/utils/ipcErrorMessage.ts`)

#### Keyboard and shortcuts

- **Modifier-key display text:** `formatKey()`, `formatShortcutKeys()`, `formatMetaKey()`, `formatMetaKeyName()`, `formatAltKeyName()` in `src/renderer/utils/shortcutFormatter.ts`; outside the renderer `formatShortcutKeysFor()` in `src/shared/shortcutKeys.ts`
- **Advertising a shortcut next to the control that fires it:** `<ShortcutHint>`, `<ShortcutKeys>`, `shortcutText()`, `shortcutSuffix(keys)` in `src/renderer/components/ui/ShortcutHint.tsx` (also the tab overlay-menu badge)
- **Keyboard-shortcut hint / kbd pill:** `<Keycap>` and `<KeycapHint>` in `src/renderer/components/ui/Keycap.tsx`
- **A system-wide (OS-level) hotkey:** `setNamedGlobalHotkey(id, keys, onPress)`, `keysToAccelerator(keys)` in `src/main/global-hotkey-manager.ts`
- **Whether a chord may be bound at all:** `findReservedShortcutCombo(keys)` in `src/shared/shortcutKeys.ts`
- **Whether a keystroke belongs to a text field (guard before `preventDefault`):** `isTextInputTarget()`, `isTextEntryTarget()` in `src/renderer/utils/messageScrollNavigation.ts`; `isEditingTextTarget()`, `isEditingTextFocused()` in `src/renderer/utils/editableTarget.ts`
- **Hiding a switched-off Encore Feature's shortcut, menu item, or setting:** `availableShortcuts()`, `isShortcutAvailable()`, `SHORTCUT_ENCORE_FLAGS` in `src/renderer/utils/encoreShortcuts.ts`; `requiresEncore` on `SearchableSetting`; `encoreFlag` on a `MenuCommand` in `src/main/app-menu.ts`
- **Hiding a switched-off Encore Feature's prompts and template variables:** `isPromptAvailable()` in `src/shared/promptDefinitions.ts`; `availableTemplateVariables()` in `src/shared/templateVariables.ts`, read through `useAvailableTemplateVariables()` in `src/renderer/hooks/input/useAvailableTemplateVariables.ts`
- **How much of the keyboard the user has mastered:** `collectBoundShortcuts()`, `countUsedBoundShortcuts()` in `src/renderer/constants/keyboardMastery.ts`
- **Arrow-key navigation over a list or grid:** `useListNavigation()` in `src/renderer/hooks/keyboard/useListNavigation.ts`; a grid feeds it `useGridColumnCount()` from `src/renderer/hooks/ui/useGridColumnCount.ts`
- **Bare `+` / `-` / `0` zoom on a surface:** `useScaleShortcuts(control, { enabled })` in `src/renderer/hooks/ui/useScaleShortcuts.ts`
- **Keyboard navigation in a `<DualPaneFileEditor>` list:** built in: Up/Down walk the visible rows, Backspace/Delete raise `onDeleteItem`; pass `autoFocusList`, bump `listFocusToken` after a delete

#### UI components and widgets

- **The red X that removes a staged attachment (image tile, Design Mode chip):** `<RemoveBadgeButton>` in `src/renderer/components/ui/RemoveBadgeButton.tsx`
- **A spinning loading icon:** `<Spinner>` in `src/renderer/components/ui/Spinner.tsx` (never `animate-spin` on an `<svg>`)
- **A painting on an empty state:** `art` on `<EmptyStatePlaceholder>`, `<EmptyStateArt>` in `src/renderer/components/ui/EmptyStatePlaceholder.tsx`; `PATRON_ART` in `src/renderer/constants/patronArt.ts`
- **A pulsing placeholder bar while content loads:** `<SkeletonBox>` in `src/renderer/components/ui/SkeletonBox.tsx`
- **Tiny uppercase state chip:** `<MiniBadge>` in `src/renderer/components/ui/MiniBadge.tsx`
- **Pills between two groups of controls that must drop when space is tight:** `<FittingPillRow>`, `FITTING_PILL_GRID` in `src/renderer/components/ui/FittingPillRow.tsx`
- **The title band at the top of a right-click menu:** `<ContextMenuHeader>`, `contextMenuHeaderForeground()`, `contextMenuIconStyle()` in `src/renderer/components/ui/ContextMenuHeader.tsx`
- **The gold ornate frame at any size:** `<GiltFrame>`, `<GiltFrameBorder>` in `src/renderer/components/ui/GiltFrame.tsx`; on a modal, `<Modal frame>`
- **The runmaestro.ai bulb marquee (chasing bulbs, crest, sway):** `<MarqueeSign>`, `layoutMarqueeBulbs()` in `src/renderer/components/ui/MarqueeSign.tsx`
- **Theatre colours (velvet, gold, ticket stock):** `THEATRE_COLORS`, `theatreGoldOn(bg)` in `src/renderer/utils/theatrePalette.ts`
- **A conductor level's portrait (painting, or the silhouette fallback):** `<ConductorPortrait>` in `src/renderer/components/ConductorPortrait.tsx`, `getConductorPortraitSrc()` in `src/renderer/utils/conductorPortraits.ts`
- **"Show N more" under a dashboard list:** `<ShowMoreButton>` in `src/renderer/components/UsageDashboard/ShowMoreButton.tsx`
- **A status dot that shows live activity (busy, connecting, retrying):** `activeStatusHalo()` in `src/renderer/utils/theme.tsx`
- **A labeled action button in a panel header:** `<HeaderActionButton>` in `src/renderer/components/ui/HeaderActionButton.tsx`
- **The summary strip above a data preview:** `<DataSummaryStrip>`, `<DataSummaryCount>`, `<DataSummaryFacts>` in `src/renderer/components/ui/DataSummaryStrip.tsx`
- **A text box that narrows a list:** `<FilterInput>` in `src/renderer/components/ui/FilterInput.tsx`
- **Segmented toolbar (sort/filter pill bar):** `<SegmentedControl>` in `src/renderer/components/ui/SegmentedControl.tsx`
- **Tabs across the top of a modal:** `<ModalTabStrip>`, `useModalTabs()`, `useModalTabCycling()`, `tabPanelProps()` in `src/renderer/components/ui/ModalTabStrip.tsx`
- **Compact chat presentation:** `<ChatComposerSurface>`, `<ChatSendButton>`, `<ChatUserMessage>`, `<ChatTooltip>`, `<ChatIconButton>`, `<ChatThinkingButton>` in `src/renderer/components/ui/ChatSurface.tsx`
- **Live chat progress:** `<ChatWorkingLine>` in `src/renderer/components/ui/ChatWorkingLine.tsx`
- **Compact chat image drafts:** `useChatImageDraft()` in `src/renderer/hooks/input/useChatImageDraft.ts`
- **The agent settings form (tabs and panels):** `buildAgentSettingsTabs()`, `firstTabWithError()`, `AGENT_SETTINGS_FIELD_TAB`, `isModelConfigOption()`, `<AgentProviderSelect>`, `<GeneralTab>` / `<ProviderTab>` / `<ModelsTab>` / `<PeersTab>` / `<SshTab>` in `src/renderer/components/AgentSettings/`
- **The tabs of the agent settings form (ids and labels):** `AGENT_SETTINGS_TAB_IDS`, `AGENT_SETTINGS_TAB_LABELS`, `AgentSettingsTabId` in `src/shared/agentSettingsTabs.ts`; `AGENT_SETTINGS_SURFACE_TABS` in `src/shared/uiSurfaces.ts`
- **A group's defaults for new agents:** `withGroupDefaults()` in `src/shared/groupAgentDefaults.ts`; `buildGroupDefaults()`, `groupDefaultsToForm()` in `src/renderer/components/GroupSettingsModal/groupDefaultsForm.ts` (copy-at-create; never read at spawn)
- **Publishing a group's defaults to its existing agents:** `diffGroupDefaults()`, `applyGroupDefaultsToSession()`, `PUBLISHABLE_KEYS`, `directGroupMembers()` in `src/shared/groupAgentDefaults.ts`; `publishGroupDefaults()`, `undoGroupDefaultsPublish()` in `src/renderer/services/groupDefaultsPublish.ts`
- **Seeding a new agent from its group's defaults:** `resolveGroupDefaultsSeed()`, `groupDefaultsCreateExtras()` in `src/shared/groupAgentDefaults.ts`; `applySeededTokenProxy()` in `src/renderer/services/groupDefaultsPublish.ts`; `<GroupSeedBanner>` in `src/renderer/components/NewInstanceModal/GroupSeedBanner.tsx`
- **Seeding a create from outside the dialog (CLI):** `seedRemoteCreate()`, `seedableGroup()` in `src/renderer/services/groupSeededCreate.ts`; `groupDefaultsCreateFields()`, `GroupSeededCreateReport` in `src/shared/groupAgentDefaults.ts`
- **Reading and describing a group's Group Settings in a CLI verb:** `readGroupSettingsFlags()`, `groupSettingsBlocker()`, `describeGroupSettings()`, `verifyPersistedGroupSettings()` in `src/cli/services/group-settings.ts`
- **Writing a group's Group Settings from outside the dialog (CLI):** `applyRemoteGroupSettings()` in `src/renderer/services/groupSettingsRemote.ts`; `applyGroupDefaultsPatch()` in `src/renderer/components/GroupSettingsModal/groupDefaultsPatch.ts`; `src/shared/groupSettingsUpdate.ts`
- **Writing the group list to disk and waiting for it (before answering a remote caller):** `flushGroupsToDisk(groups)` in `src/renderer/services/groupPersistence.ts`
- **A group's Onboarding and Offboarding prompts (lifecycle hooks):** `firingLifecycleHook()`, `groupLifecycleProblem()`, `applyGroupLifecyclePatch()` in `src/shared/groupLifecycle.ts`; `startGroupOnboarding()`, `offboardBeforeRemoval()`, `runGroupLifecycleNow()` in `src/renderer/services/groupLifecycle.ts`
- **Agent settings the dialog and `update-agent` both write (resilience, auto reset, extra directories, parked env):** `applyAgentConfigExtras()`, `parseAdditionalDirFlag()`, `AGENT_SWITCH_KEYS`, `AGENT_CONFIG_EXTRA_KEYS` in `src/shared/agentConfigExtras.ts`
- **Editing an agent's env vars:** `<AgentEnvVarsSection>` in `src/renderer/components/shared/AgentEnvVarsSection.tsx`; `hideEnvVars` on `<AgentConfigPanel>` when it is mounted elsewhere; `agentEnvVarHandlers()` beside it
- **Editing an agent's peer grants:** `<PeerAgentsSection>` in `src/renderer/components/shared/PeerAgentsSection.tsx`, fed by `usePeerFleet(groupId)` in `src/renderer/hooks/agent/usePeerFleet.ts`; `PeerGrants`, `PEER_GRANT_FIELDS`, `peerGrantAccessMap()`, `withPeerGrant()` in `src/shared/peerAgents.ts`
- **Paginating a list already in memory:** `usePagination()` in `src/renderer/hooks/ui/usePagination.ts`, `<Pager>` in `src/renderer/components/ui/Pager.tsx` (not `useHistoryPagination`)
- **Sortable table header:** `<SortableTh>` in `src/renderer/components/ui/SortableTh.tsx` + `useTableSort()` in `src/renderer/hooks/ui/useTableSort.ts`
- **A list of editable `key = value` pairs:** `<KeyValueRows>` in `src/renderer/components/ui/KeyValueRows.tsx`, with `recordToKeyValueRows()` / `keyValueRowsToRecords()` beside it
- **Switching a `key = value` entry off without deleting it:** `splitParkedEntries()` / `setKeysParked()` / `parkedPairKeys()` in `src/shared/parkedRecords.ts`
- **Record view for one table row:** `<RecordDetailModal>` in `src/renderer/components/ui/RecordDetailModal.tsx`
- **A virtualized grid over rows an engine pages in:** `<DataGrid>`, `dataGridColumnWidth()`, `nextDataGridSort()` in `src/renderer/components/ui/DataGrid.tsx`
- **A dropdown that picks one of many options by typing (filterable select):** `<FilterableSelect>` in `src/renderer/components/ui/FilterableSelect.tsx`
- **A filter-expression box over a data viewer (Parquet, SQLite):** `<FilterExpressionBar>` in `src/renderer/components/ui/FilterExpressionBar.tsx`, `quoteFilterColumnName()` in `src/shared/parquet/filterExpression.ts`
- **A Usage Dashboard panel that fails on its own:** `<PanelErrorNote>` in `src/renderer/components/UsageDashboard/PanelErrorNote.tsx`
- **What the Models tab derives from a `ModelUsage` record:** `summarizeModelUsage()`, `sortModelSources()`, `sortModelTasks()`, `latencyBarRows()`, `routedTierSlices()` in `src/renderer/components/UsageDashboard/ModelUsage/modelUsageView.ts`; `<LatencyBars>`
- **Usage Dashboard card tile:** `<EntityTile>` in `src/renderer/components/UsageDashboard/EntityTile.tsx`
- **Usage Dashboard metric tile:** `<MetricCard>` in `src/renderer/components/UsageDashboard/SummaryCards.tsx`
- **Color for the Nth chart series:** `getSeriesColor(index, theme, colorBlindMode?)` in `src/renderer/components/UsageDashboard/chartUtils.ts`
- **Loading / error / empty states for a dashboard panel:** `useDashboardResource()`, `<DashboardPanelState>` in `src/renderer/components/UsageDashboard/`
- **Per-day chart series with idle days kept:** `fillDaySeries()`, `localDaysBetween()` in `src/shared/daySeries.ts`; `usageReadWindow()` in `src/shared/statsTimeRange.ts`
- **Auto Run run and task totals:** `computeAutoRunMetrics()` in `src/shared/autoRunMetrics.ts`
- **Usage Dashboard reads for the CLI and export:** `src/main/stats/usage-dashboard-reads.ts` over `src/shared/usageDashboardReads.ts`
- **A label that must not truncate:** `useOptionalLabelFits(rowRef)`, `useOptionalContentFits(ref, { axis })` in `src/renderer/hooks/ui/useOptionalLabelFits.ts`
- **A Settings section the search can show inline:** `GENERAL_SECTIONS`, `DISPLAY_SECTIONS`, `ENCORE_SECTIONS` in each tab's `sections.tsx`, `findSettingsSection(settingId)` in `src/renderer/components/Settings/settingsSections.ts`
- **Adding a control to the Left Bar header:** three zones (identity, indicators, menu); a status control goes in the CENTER band and the wordmark never truncates (`showWordmark` in `SessionList.tsx`)
- **Color math and contrast:** `readableTextOn()`, `isReadableOn()`, `contrastRatio()`, `blendColors()`, `transparentize()`, `adjustBrightness()`, `hexToRgb()` in `src/shared/colorContrast.ts`
- **Diagram labels on fills the AUTHOR chose:** `repairDiagramLabelContrast(svg)` in `src/renderer/utils/diagramLabelContrast.ts`, over `cssColorToHex()` in `src/shared/colorContrast.ts`
- **Whether a string is a CSS color (lenient, or safe to write raw into CSS text):** `isValidCssColor()`, `isStrictCssColor()`, `strictCssColors()` in `src/shared/cssColor.ts`
- **Naming the OS file manager in copy:** `getFileManagerName()`, `fileManagerName()`, `getRevealLabel()`, `getOpenInLabel()` in `src/renderer/utils/platformUtils.ts`
- **Rendering raw terminal output (ANSI):** `useAnsiConverter(theme)` in `src/renderer/hooks/ui/useAnsiConverter.ts`, then `getCachedAnsiHtml()` in `src/renderer/utils/textProcessing.ts`
- **A SQL editor with completion from a SQLite database:** `buildSqliteSqlLanguage()` in `src/renderer/components/SqliteViewer/sqliteSqlLanguage.ts`, via `<MarkdownEditor languageExtension>`
- **Previewing a parquet file:** `<ParquetViewer>` in `src/renderer/components/ParquetViewer/`, over the main-process engine in `src/main/parquet/` and the shared filter language in `src/shared/parquet/`
- **Graphing a set of documents rather than one:** `BuildOptions.scopeFiles` / `scopeDirectory` in `src/renderer/components/DocumentGraph/graphDataBuilder.ts`, opened via `openGraphScope()` in `fileExplorerStore.ts`
- **Sizing a Document Graph node:** `calculateNodeWidth()`, `calculateNodeHeight()` in `src/renderer/components/DocumentGraph/mindMapLayouts.ts` (never the `NODE_WIDTH` constant)
- **Filtering the Git Log:** `gitLogSearchTerms()`, `matchesGitLogTerms()` in `src/renderer/utils/gitLogSearch.ts`; `contractGitGraphNodes()` in `src/renderer/utils/gitGraphLayout.ts`
- **Layout and navigation for the Git Log graph:** `buildGitGraphCore()`, `computeGitGraphGeometry()`, `stepGitGraphVertical()`, `stepGitGraphHorizontal()` and siblings in `src/renderer/utils/gitGraphLayout.ts`

#### Markdown, text, and fonts

- **Render markdown:** `<Markdown preset="chat | document | release-notes">` from `src/renderer/components/Markdown/`; document map `createMarkdownComponents()` in `src/renderer/utils/markdownConfig.ts`
- **Markdown to plain text (list rows, previews):** `stripMarkdown()`, `flattenMarkdownTables()` in `src/shared/markdown.ts`
- **Clickable task checkboxes in rendered markdown:** `toggleTaskCheckboxAtLine()` in `src/renderer/utils/markdownTasks.ts`, `rehypeSourceLine` in `src/renderer/components/Markdown/rehypeSourceLine.ts`, `onTaskToggle` on `createMarkdownComponents()`
- **The Local Models catalog and store (which models exist, where their files are):** `LOCAL_MODEL_CATALOG`, `getLocalModel()`, `isLocalModelId()`, `localModelsForRuntime()` in `src/shared/local-models/model-catalog.ts`; `getStatus()`, `isInstalled()`, `verify()`, `installPathFor()`
- **Making a local model usable, and which tasks may offer it:** `installLocalModel()`, `ensureLocalRuntimeForModel()` in `src/main/local-models/service.ts`; `isLocalModelOfferedForTask()`, `localModelAssignmentCaution()` over `unofferedLocalModels` in `src/shared/local-models/tasks.ts`; `<LocalModelsEnginesCard>`
- **Loading a native runtime for a local model:** `loadLocalRuntime(runtimeId, consumerId)` in `src/main/local-models/runtime/load-runtime.ts`; `registerNativeRuntimeConsumer()` in `src/main/local-models/runtime/runtime-consumers.ts`
- **Calling a user-run model server (Ollama, LM Studio, OpenAI-compatible):** `validateLocalModelEndpoint()`, `parseLocalModelEndpoints()`, `resolveEndpointApiKey()` in `src/shared/local-models/endpoints.ts`; `endpointChat()`, `endpointEmbed()`, `endpointTranscribe()`
- **Whether a Local Models task would run right now:** `resolveTaskReadiness()`, `resolveAllTaskReadiness()` in `src/main/local-models/task-readiness.ts`; `isTaskRunnable()`, `LOCAL_MODEL_TASK_UNREADY_REASONS` in `src/shared/local-models/task-readiness.ts`
- **Generating text on a local model or an endpoint:** `generateText()`, `getLocalTextEngine()` in `src/main/local-models/text-gen.ts` (one shared, idle-unloading llama model held in the llama host process; `getLlama()` only in `runtime/llama-text-session.ts`)
- **Which source a Local Models task runs on:** `LOCAL_MODEL_TASKS`, `resolveLocalModelAssignment()`, `parseLocalModelAssignments()`, `modelMapRoleOf()`, `localModelAssignmentProblem()`, `withLocalModelAssignment()`, `formatLocalModelAssignmentSpec()` / `parseLocalModelAssignmentSpec()`
- **The Model Map (Agent model, Housekeeping model):** `readModelMap()`, `resolveTaskProvider()`, `resolveSlotProvider()`, `parseModelMapSlotSpec()`, `modelMapSlotProblem()` in `src/shared/local-models/model-map.ts`; `settingsReader()` in `src/main/local-models/sources.ts`
- **Naming a Local Models source for a person:** `localModelAssignmentSourceLabel(assignment, endpoints)` in `src/shared/local-models/tasks.ts` (catalog display name, or `<model> on <endpoint name>`; `null` for `off` and the Model Map slots; a task router `source` has the same shape and is labeled through it too)
- **The agent a spawned process belongs to:** `agentIdFromProcessId(processId)` in `src/main/utils/process-ids.ts` (strips `-ai-{tab}`, `-batch-{ts}`, `-synopsis-{ts}` and `-cue-...`; stripping only `-ai-` reads an Auto Run task as an agent that does not exist)
- **An agent's Local Models gateway (per-agent proxy URL):** `agentGatewaySupport()`, `parseGatewayUrl()`, `isLoopbackGatewayUrl()`, `resolveAgentGateway()`, `gatewayEnvVarsFor()`, `parseGatewayUrlEdit()` in `src/shared/local-models/gateway.ts`; applied by `buildAgentLaunchPlan({ gateway })`
- **OpenCode's inline config document (`OPENCODE_CONFIG_CONTENT`):** `withOpenCodeGateway()`, `withOpenCodeProvider()`, `parseOpenCodeConfig()`, `OPENCODE_CONFIG_ENV_VAR` in `src/shared/local-models/opencode-config.ts`
- **An agent's model source (the model behind its harness):** `resolveRunOnLaunch()`, `agentRunOnSupport()`, `parseRunOnTarget()` in `src/shared/local-models/run-on.ts`; `prepareLaunchRunOn()`, `applyAgentRunOnToSpawn()` in `src/main/local-models/run-on.ts`; `writeCodexModelCatalog()` in `codex-model-catalog.ts`
- **Setting and testing an agent's model source:** `parseRunOnEdit()`, `formatRunOnSpec()`, `runOnContextChoices()` in `src/shared/local-models/run-on.ts`; `readRunOnFlags()` in `src/cli/services/run-on.ts`; `testAgentRunOn()` in `src/main/local-models/run-on-test.ts`; `<ModelSourceDetails>`; `setTabModelSource()`
- **The model one Auto Run picks for itself (provider or source model):** `buildRunModelChoiceGroups()`, `runModelChoiceLaunch()`, `RUN_MODEL_DEFAULT_SPEC` in `src/shared/local-models/run-model-choice.ts`; `namedRunOnContextTokens()` in `src/shared/local-models/run-on.ts`
- **The Maestro token proxy (address, routing, lifecycle):** `TOKEN_PROXY_ROUTES`, `resolveTokenProxyTarget()`, `tokenProxyGatewayUrl()`, `gatewayPointsAtTokenProxy()` in `src/shared/local-models/token-proxy.ts`; `createTokenProxyServer()` in `src/main/local-models/proxy/server.ts`; `syncTokenProxy()`
- **Compressing tool results in a model request (token proxy):** `compressRequestBody(kind, body, options)`, `findToolResultSpans()`, `summarizeToolResult()`, `formatCompressionMarker()` / `parseCompressionMarker()` in `src/main/local-models/proxy/compress.ts`; `compressWithHeuristics()`, `compressJson()`
- **The token proxy's retrieve tool:** `TOKEN_PROXY_RETRIEVE_TOOL_NAME`, `TOKEN_PROXY_RETRIEVE_TOOL_ID` in `src/shared/local-models/token-proxy-retrieve-tool.ts`; `coreBridgeToolsFor()`, `callTokenProxyRetrieveTool()` in `src/main/local-models/proxy/retrieve-tool.ts`
- **Relating the file reads one request shows (observation only):** `readEventsFromDescriptors()`, `analyzeReadOpportunities()`, `withoutLineNumbers()`, `READ_OPPORTUNITY_LIMITS` in `src/main/local-models/proxy/read-opportunities.ts`
- **Previewing what a repeated read could shrink to (observation only):** `buildReadPreviews()`, `resultDeliveries()`, `potentialReduction()`, `READ_PREVIEW_LIMITS` in `src/main/local-models/proxy/read-previews.ts`
- **Outlining the source file a read returned (observation only):** `buildCodeStructurePreviews()`, `codeLanguageOf()`, `CODE_STRUCTURE_LIMITS` in `src/main/local-models/proxy/code-structure.ts`
- **Reporting the read opportunities of the requests the proxy reads (observation only):** `createOpportunityObserver()`, `observeRequest()` in `src/main/local-models/proxy/opportunity-observer.ts`; wire type `TokenProxyReadOpportunities` in `src/shared/local-models/token-proxy.ts`
- **An agent's Maestro token proxy mode (`off | passthrough | compress | compress-early`):** `resolveTokenProxyMode()`, `asTokenProxyMode()`, `asStoredTokenProxyMode()`, `isCompressingTokenProxyMode()`, `TOKEN_PROXY_MODE_DESCRIPTIONS`, `tokenProxyRouteForAgent()`, `tokenProxyAgentGatewayUrl()`
- **The global proxy default (new agents, followers, overrides):** `chooseTokenProxyDefault()`, `syncAgentsToTokenProxyDefault()`, `followTokenProxyDefault()`, `applyDefaultAgentTokenProxy()` in `src/renderer/services/agentGateway.ts`; `followsTokenProxyDefault()` in `token-proxy.ts`
- **What the token proxy carried, saved and shortened:** `recordTokenProxyRequest()`, `proxyRequestFromLog()`, `readTokenProxyUsage()` in `src/main/local-models/proxy/request-stats.ts`; `getTokenProxyReport()`, `readTokenProxyBlock()` in `proxy/service.ts`; table `proxy_requests` via `src/main/stats/proxy-requests.ts`
- **How sure a token proxy figure is:** `proxyFigure()`, `addProxyFigures()`, `proxyBlockCountsProblem()`, `proxyProviderClassReading()` in `src/shared/local-models/token-proxy.ts`; `ProxyFigure`, `ProxyBlockCounts` in `src/shared/stats-types.ts`; `getProxyEffectiveness()` in `src/main/stats/proxy-effectiveness.ts`
- **Saying the token proxy report (CLI, Settings, dashboard):** `describeProxyEffectiveness()`, `describeProxyHandling()`, `describeProxyAlgorithmCohort()`, `describeProviderUsage()`, `describeProxyRecovery()`, `describeProxyTrend()` in `src/shared/local-models/token-proxy-report.ts`
- **Saying what the token proxy could have shortened (read opportunities):** `describeProxyOpportunities()`, `describeOpportunityPreview()`, `describeOpportunityIdentity()` in `src/shared/local-models/token-proxy-report.ts`
- **Showing what the token proxy observed (recovery counts, read opportunities):** `<TokenProxyObservations>`, `<ProxyReportLines>` in `src/renderer/components/shared/`
- **Drawing a token proxy range on the Models tab (trend axis, request splits):** `proxyTrendView()`, `proxyModeSlices()`, `proxyRouteSlices()` in `src/renderer/components/UsageDashboard/ModelUsage/modelUsageView.ts`
- **Routing a token proxy request to a background target:** `planBackgroundRoute()`, `withRequestModel()` in `src/main/local-models/proxy/background-route.ts`; `modelIdInTierFamily()` in `src/shared/modelTiers.ts`; `resolveSourceCallTarget()` in `src/main/local-models/run-on.ts`
- **Setting an agent's background requests target:** `parseBackgroundRequestsEdit()`, `backgroundRequestsSupport()`, `buildBackgroundRequestsOptionGroups()` in `src/shared/local-models/background-requests.ts`; `setAgentBackgroundRequests()`, `OFF_TOKEN_PROXY_FIELDS` in `src/renderer/services/agentGateway.ts`
- **A unified diff of two texts already in memory:** `<TextDiff theme before after>` in `src/renderer/components/ui/TextDiff.tsx`, over `buildSyntheticGitDiff()` / `parseGitDiff()` in `src/renderer/utils/gitDiffParser.ts`
- **Rewriting part of a JSON text without re-printing the rest:** `parseJsonSpans()`, `memberOf()`, `stringValue()`, `isNullSpan()`, `spliceSpans()` in `src/main/local-models/proxy/json-spans.ts` (`JSON.parse` + `JSON.stringify` re-spells escapes, reorders integer-like keys and rounds integers past 2^53)
- **Running a housekeeping task on a local model or endpoint:** `runLocalTask()`, `runEmbeddingTask()`, `runClassifierTask()`, `runSpeechToTextTask()`, `runLocalTaskRequest()` in `src/main/local-models/task-router.ts`, over the registry `LOCAL_MODEL_TASKS` in `src/shared/local-models/tasks.ts`
- **Drafting a pull request title and body on a local model:** `draftPullRequest()`, `draftPullRequestRequest()` in `src/main/local-models/git-drafts.ts`; `parsePullRequestDraftReply()`, `formatPullRequestDraftInput()`, `capDraftLines()` in `src/shared/gitDrafts.ts`; `<PullRequestDraftButton>`
- **Suggesting tabs to close, snooze, or wake on a local model:** `suggestTabCleanup()`, `collectTabCleanupTabs()`, `configureTabCleanup()` in `src/main/local-models/tab-cleanup.ts`; `guardTabCleanupSuggestions()`, `tabCleanupProtection()`, `rebindTabCleanupCandidates()`, `selectTabCleanupCandidates()`
- **Writing a Computer History digest (local model or agent):** `normalizeDigestSource()`, `describeDigestWriter()` in `src/shared/computer-history/config.ts`; `createHistoryDigestWriter()` in `src/main/local-models/history-digests.ts`; `renderSegmentForDigest()` in `digestInput.ts`; `<DigestWriterField>`
- **Gating a Cue run on a local model (`gate`):** `resolveCueGateDecision()`, `parseCueGateReply()`, `formatCueGateInput()`, `readCueGateRecord()` in `src/shared/cue/gate.ts`; `evaluateCueGate()` in `src/main/local-models/cue-gate.ts`; applied only in `dispatchSubscription()` (`src/main/cue/cue-dispatch-service.ts`)
- **Setting a Cue gate from any surface:** `<CueGateField>` in `src/renderer/components/CuePipelineEditor/panels/CueGateField.tsx`; `writeCueGateFields()`, `readCueGateSetting()`, `cueGateConditionProblem()`, `parseCueGateOnUnavailable()` in `src/shared/cue/gate.ts`
- **Screening Cue text for prompt injection (`screen_injection`):** `CUE_UNTRUSTED_TEMPLATE_VARIABLES`, `findCueUntrustedTemplateVariables()`, `cueEventCarriesUntrustedText()` in `src/shared/templateVariables.ts`; `resolveCueInjectionScreen()`, `resolveCueInjectionDecision()`, `writeCueInjectionScreenFields()`
- **Closing an AI tab of any agent, the way a click does:** `closeAiTabInSession(sessionId, tabId, endWizard?)` in `src/renderer/services/aiTabClose.ts` (snapshot before close, closed-tab history, wizard handling; do not re-inline the sequence)
- **Naming a snoozed tab from either process:** `snoozedEntryLabel()`, `clampSnoozeLabel()` in `src/shared/snooze.ts` (renderer `getSnoozedTabLabel()` delegates)
- **Telling the user a housekeeping task was skipped (`unavailable`):** `reportLocalTaskUnavailable()`, `clearLocalTaskNotice()` in `src/main/local-models/task-notices.ts` (logs every time, one yellow toast per task and agent; clear on `ok`)
- **A group chat's recent messages for a prompt:** `formatChatHistoryForPrompt(messages, { last, maxContentChars? })` in `src/main/group-chat/group-chat-log.ts`
- **Tokenizing text for an ONNX model:** `loadTokenizer(dir)`, `clearTokenizerCache()`, `padTokenizedRows()` in `src/main/local-models/tokenizer.ts` (truncation and `encodeWindows` keep the special tokens; never slice encoded ids)
- **Running an ONNX encoder model:** `getOnnxEncoderPool()`, `encoderFeeds()` in `src/main/local-models/onnx-encoder.ts` (one idle-unloading session per model; never `InferenceSession.create` an encoder elsewhere)
- **Embedding text for search by meaning:** `embedTexts(source, texts, { mode })` in `src/main/local-models/embeddings.ts` (unit vectors; `mode` picks the trained prefix; reach it through `runEmbeddingTask`)
- **Routing a prompt to a tier and effort by its nearest labeled examples:** `getEmbeddingRouter()` in `src/main/local-models/model-router.ts`; `getModelRoutingCorrectionStore()` in `model-routing-corrections.ts`; `voteModelRoute()`, `normalizeModelRoutingText()` in `src/shared/local-models/model-routing.ts`
- **Deciding how much model one turn needs (`routeTurn`):** `routeTurn()` in `src/main/local-models/route-turn.ts`; `modelRouterKind()`, `modelRoutingSystemOneRequest()`, `MODEL_ROUTING_TIMEOUT_MS` in `src/shared/local-models/model-routing-task.ts`; `routeTurnRequest()` for another process
- **A turn sent on the Auto model (`auto`):** `isAutoModel()`, `ownModel()` in `src/shared/autoModel.ts`; `resolveAutoTurn()`, `autoModelChoice()`, `autoTurnLabel()` in `src/shared/autoTurn.ts`; `settleAutoTurn()`, `routeQueuedAutoItem()` in `src/renderer/services/autoTurn.ts`; `useAutoModelChoice()`
- **What a turn's stats row says about its model:** `turnModelStatsFields({ runOn, auto })` in `src/shared/autoTurn.ts`; `turnRunOnSource()`, `AITab.turnRunOnSource` in `src/renderer/utils/providerTabSessions.ts`; `SpawnAgentOptions.autoStamp`
- **What every model other than a provider's own did in a range (the Models tab's read):** `readModelUsage(range)` in `src/main/local-models/model-usage.ts`, over `getModelUsage()` in `src/main/stats/model-usage.ts`; `describeModelUsageSource()`, `ModelUsage` in `src/shared/local-models/model-usage.ts`
- **Scanning content for secrets before it is published:** `scanForSecrets()`, `describeSecretFinding()`, `secretScreenRefusal()`, `isSecretScreenRefusal()`, `secretScreenReportLines()` in `src/shared/secretScan.ts`; `screenForSecrets()`, `knownSecretEnv()` in `src/main/local-models/secret-screen.ts`
- **Screening untrusted text for prompt injection:** `classifyText(source, text)` in `src/main/local-models/classifier.ts` (overlapping windows, MAX score across them; reach it through `runClassifierTask`)
- **The Kokoro voice's front end (text to model token ids):** `createKokoroFrontEnd()` in `src/main/acappella/providers/local/kokoro/front-end.ts`; `kokoroPhonemes()`, `normalizeKokoroText()` in `kokoro/text.ts`; `loadEspeak()`, `withoutAddedErrorHandlers()` in `kokoro/espeak.ts`; `loadKokoroVocab()`, `phonemesToIds()`
- **Running a local speech-to-text model:** `getSpeechToTextPool().acquire(modelId, consumerId)` (a lease: `transcribe`, `maxSamples`, `release`) in `src/main/local-models/speech-to-text.ts`; engines and the model table in `src/main/local-models/stt/`
- **Transcribing a whole clip of speech:** `transcribeClip(audio, sampleRate)` in `src/main/local-models/dictation.ts`, over `runSpeechToTextTask()` and `transcribeSpeech()`
- **Recording a dictation without a voice session:** `startDictation()`, `registerDictationMicrophone()`, `transcribeDictationClipRequest()` in `src/main/local-models/dictation.ts`; `ClipCapture` in `src/shared/local-models/clip-capture.ts`; browser `getBrowserDictation()` in `src/renderer/services/browserDictation.ts`
- **Dictating into a text box (renderer):** `startDictation()` / `stopDictation()` / `cancelDictation()` / `toggleDictation()`, `registerDictationTarget()`, `focusedDictationTarget()` in `src/renderer/services/dictation.ts`; state in `src/renderer/stores/dictationStore.ts`
- **Putting a transcript in a text box:** `DictationTarget`, `controlledTextDictationTarget()`, `nativeTextDictationTarget()`, `editorViewDictationTarget()`, `dictationTargetForElement()`, `padDictatedText()` in `src/renderer/utils/dictationTargets.ts`
- **Replacing a selection in a string:** `insertTextAtSelection()` in `src/renderer/utils/textSelectionEdit.ts`
- **Saying a line aloud outside a voice session (spoken notices):** `announceAgentFinished()`, `speakNotice()`, `cancelSpokenNotices()`, `registerNoticeSpeaker()` in `src/main/local-models/spoken-notices.ts`; `shouldSpeakNotice()`, `fallbackNoticeLine()`, `composeNoticeLine()`
- **Which Brain routes a spoken request (the `voice-routing` assignment):** `resolveVoiceBrainSource()`, `effectiveBrainProviderId()`, `parseVoiceBrainChoice()` in `src/shared/acappella/voice-routing.ts`; `ASSIGNED_BRAIN_PROVIDERS` in `src/shared/acappella/provider-catalog.ts`
- **Transcribing an audio file from the CLI:** `transcribeAudioFileRequest(path)` in `src/main/local-models/dictation.ts` (`maestro-cli models run dictation --audio <file.wav>`; 16-bit PCM WAV only)
- **What a recogniser's raw text may become:** `sanitizeTranscript()` in `src/main/local-models/stt/transcript.ts` (drops what a model invents for silence; shared by voice and dictation)
- **PCM arithmetic (WAV, int16/float, resampling):** `encodeWav()`, `decodeWavPcm16()`, `int16ToFloat32()`, `float32ToInt16()`, `resampleLinear()`, `resampleFloat32()`, `SPEECH_SAMPLE_RATE` in `src/shared/audio/pcm.ts` (re-exported by `src/main/acappella/providers/pcm.ts`, which keeps `PcmBuffer`)
- **Storing and searching embedding vectors:** `getEmbeddingStore()` (`upsertChunks`, `deleteBySource`, `search`, `knownTextHashes`, `sourceChunkHashes`, `sourceIds`, `hasSource`, `stats`, `clear`), `embeddingTextHash()`, `embeddingChunkId()` in `src/main/local-models/embedding-store.ts`; `l2Normalize()`
- **Cutting text into embedding windows:** `chunkText(text, { countTokens })`, `CHUNK_TARGET_TOKENS`, `MAX_CHUNKS_PER_SOURCE` in `src/main/local-models/text-chunker.ts`; count with `LocalTokenizer.countTokens()` (the text is bounded before it is tokenized; do not remove the bound)
- **Keeping the semantic index current:** `startSemanticIndex()` in `src/main/local-models/semantic-index-startup.ts`; `SemanticIndexer`, `refreshSemanticIndexer()`, `semanticIndexProgress()`, `onSemanticIndexProgress()` in `src/main/local-models/semantic-indexer.ts`
- **Inspecting and clearing the semantic index:** `semanticIndexStorage()`, `clearSemanticIndex()` in `src/main/local-models/semantic-indexer.ts`; `browseSemanticIndexRequest()`, `hydrateSemanticIndexPage()` in `src/main/local-models/work-search.ts`
- **Searching past work by meaning or by text:** `searchPastWork()`, `searchPastWorkRequest()` in `src/main/local-models/work-search.ts`; wire types and `workSearchSnippet()`, `formatWorkSearchScore()`, `parseWorkSearchRequest()` in `src/shared/local-models/work-search.ts`
- **A Semantic mode on a renderer search surface:** `useSemanticSearchReady()`, `useSemanticSearch()` in `src/renderer/hooks/localModels/useSemanticSearch.ts`; `<SemanticSearchToggle>`, `<SemanticMatchLine>` in `src/renderer/components/SemanticSearch/` (draw the toggle only while ready)
- **Whether someone is waiting on a local model:** `isInteractiveLocalTaskRunning()`, `whenNoInteractiveLocalTask()` in `src/main/local-models/task-router.ts` (background callers pass `background: true`)
- **Hearing about a new History entry in main:** `HistoryManager.onEntryAdded(listener)` in `src/main/history-manager.ts` (in-process writers only)
- **A transcript turn's index id:** `transcriptSourceId()`, `parseTranscriptSourceId()` in `src/shared/local-models/embedding-index.ts` (the index files transcripts by turn, not by tab)
- **The semantic index's copy of Director's Notes:** `archiveDirectorNotesSynopsisInBackground()`, `readDirectorNotesArchive()` in `src/main/local-models/directors-notes-archive.ts` (written only while `semantic-search` is assigned)
- **Reusing a System One answer (the seven-day cache):** `systemOneCacheKey()`, `readCachedSystemOneAnswer()`, `storeCachedSystemOneAnswer()`, `sweepSystemOneAnswerCache()` in `src/main/local-models/system-one/answer-cache.ts`
- **Recording and reading a System One decision (the ledger):** `keepSystemOneDecision()`, `readSystemOneLedger()` in `src/main/local-models/system-one/decisions.ts`; `parseSystemOneLedgerQuery()`, `summarizeSystemOneDecision()`, `systemOneLedgerContext()` in `src/shared/local-models/system-one-ledger.ts`
- **Asking a System One engine a typed question:** `askSystemOne()`, `noul()`, `choice()`, `score()` in `src/main/local-models/system-one/jev-client.ts`; types in `src/shared/local-models/system-one.ts`
- **Running a task on System One:** `runSystemOneTask()` in `src/main/local-models/task-router.ts`; `taskAcceptsSystemOne()`, `buildSystemOneTaskRequest()` in `src/shared/local-models/tasks.ts`
- **Which key a System One engine is called with:** `resolveSystemOneKey()` in `src/main/local-models/system-one/service.ts`; `describeSystemOneKey()` in `src/shared/local-models/system-one-settings.ts`
- **What agents' System One requests cost, and what a job would:** `readSystemOneAgentUsage()` in `src/main/local-models/system-one/agent-service.ts`; `estimateSystemOneJob()`, `formatSystemOneCost()`, `parseSystemOneUsageQuery()` in `src/shared/local-models/system-one-spend.ts`
- **The command line of a System One verb (the `jev` flag grammar):** `readState()`, `buildQuestions()`, `collectQuestionFlags()`, `readRankCandidates()`, `readBatchRows()` in `src/cli/services/system-one-input.ts`; `registerSystemOneAgentCommands()` in `src/cli/commands/system-one-ask.ts`
- **What agents may ask System One, and switching one agent off:** `parseSystemOneBudgetText()`, `systemOneAgentUseBlocker()` in `src/shared/local-models/system-one-settings.ts`; `parseSystemOneOptOutEdit()` in `system-one-agent.ts`; `setAgentSystemOneOptOut()` in `src/renderer/services/agentSystemOne.ts`
- **The System One guide an agent reads (topics and recipes):** `SYSTEM_ONE_GUIDE_TOPICS`, `SYSTEM_ONE_EXAMPLES`, `systemOneGuidePromptDefinitions()` in `src/shared/local-models/system-one-guide.ts`; printed by `systemOneGuide()`, `systemOneExamples()` in `src/cli/commands/system-one-guide.ts`
- **Answering an agent's System One request (the service):** `runAgentSystemOneRequest()`, `getSystemOneAgentAccess()` in `src/main/local-models/system-one/agent-service.ts`; `parseSystemOneAgentRequest()` in `src/shared/local-models/system-one-agent.ts`
- **Which core sections an agent's system prompt carries (System One):** `coreSystemPromptSectionsFor()`, `coreSystemPromptContext()` in `src/shared/maestroSystemPrompt.ts`; `isSystemOneAdvertised()` in `src/shared/local-models/system-one-prompt.ts`
- **Versioned schema migrations for a SQLite file:** `runSqliteMigrations(db, migrations, logContext)`, `sqliteUserVersion()` in `src/main/utils/sqlite-migrations.ts` (shared by `stats.db` and `embeddings.db`; never copy the runner)
- **Writing the A Cappella settings blob from the renderer:** `patchVoiceSettingsSection(section, patch)`, `readVoiceSettingsBlob()`, `ACAPPELLA_SETTINGS_KEY` in `src/renderer/services/voiceSettings.ts`
- **VoiceStudio source configuration:** `readVoiceStudioConfig()`, `voiceStudioConfigProblem()`, `normalizeVoiceStudioConfig()` in `src/shared/acappella/voice-studio.ts`; `VoiceStudioClient` in `src/main/acappella/providers/local/voice-studio-tts.ts`
- **The voice send phrases (the spoken "send it"):** `DEFAULT_SEND_PHRASES`, `parseSendPhrases()`, `formatSendPhrases()`, `isLegacyDefaultSendPhrases()` in `src/shared/acappella/voice-controls.ts`; matched by `matchSendPhrase()` in `src/main/acappella/speech/send-phrase.ts`; edited in the HUD's send panel
- **Which agent a voice session is bound to:** `voiceScopeAgentId(scope)` in `src/shared/acappella/document-scope.ts`, alongside `isDocumentScope()`, `documentScopeName()` and `applyDocumentScope()`
- **Binding a voice session to Quick Chat (locked):** `QUICK_CHAT_VOICE_SCOPE`, `isQuickChatScope()`, `scopeRebindBlocker()` in `src/shared/acappella/quick-chat-scope.ts`; `dispatchToQuickChat()` in `src/main/acappella/dispatch/quick-chat-dispatch.ts`; `useQuickChatVoice()` in `src/renderer/hooks/voice/`
- **A pane that reads and edits a markdown document:** the File Preview stack, never a bare `<textarea>`: `<Markdown preset="document">` to read, `<MarkdownEditor>` from `src/renderer/components/FilePreview/markdownEditor` to write (`MemoryViewer` is the reference)
- **Jumping a markdown preview to a heading:** `scrollToHeadingSlug()`, `headingLevelColor()` in `src/renderer/components/FilePreview/shared/headings.ts`
- **Which heading the reader is under right now:** `findActiveHeadingSlug()` in `src/renderer/components/FilePreview/shared/headings.ts`
- **Highlight vs selection in a heading list:** `FilePreviewToc` takes `activeIndex` and keeps its own `selectedIndex`; `-1` is a real value on both
- **Reaching the open file preview from a modal:** `requestHeadingPalette()`, `HEADING_PALETTE_EVENT` in `src/renderer/services/headingPalette.ts`
- **Highlighting a search hit:** `highlightMatches()`, `searchMatchRanges()` in `src/renderer/utils/highlightMatches.tsx`
- **Highlighting a FUZZY hit:** `renderFuzzyHighlight()`, `fuzzyMatchWithIndices()` in `src/renderer/utils/search.ts`
- **Highlighting a search hit in rendered text (markdown, a transcript):** `collectTextMatchRanges()`, `setNamedHighlight()`, `clearNamedHighlight()`, `supportsNamedHighlights()` in `src/renderer/utils/textHighlight.ts`
- **Rendering a surface containing `<MarkdownEditor>` in a test:** `markdownEditorModuleMock()` in `src/__tests__/helpers/mockMarkdownEditor.tsx` (CM6 cannot lay itself out in jsdom)
- **Line numbers beside a `<textarea>`:** `<TextareaLineNumbers>` + `lineNumberGutterMetrics()` in `src/renderer/components/ui/TextareaLineNumbers.tsx`
- **Font-family fallback chain:** `withMonoFallback()`, `resolveSurfaceFont()`, `MONO_FALLBACK_STACK`, `WORDMARK_FONT_STACK` in `src/shared/fontStack.ts`
- **Fixed-pitch font for shell text:** `resolveFixedPitchFontFamily()`, `resolveTerminalFontFamily()`, `isFixedPitchStack()` in `src/renderer/utils/fixedPitchFont.ts`; `useFixedPitchFont()` in `src/renderer/hooks/ui/useFixedPitchFont.ts`
- **Saving the user's own font setup:** `captureTypographySnapshot()`, `typographySnapshotPatch()`, `typographySnapshotMatches()` in `src/shared/typographySnapshot.ts`; keys from `TYPOGRAPHY_SURFACE_LIST` in `src/shared/typography.ts`
- **Font zoom on a reading pane:** `useFontScale(storageKey)` in `src/renderer/hooks/ui/useFontScale.ts`, `<FontScaleControl>` in `src/renderer/components/ui/FontScaleControl.tsx`, range math in `src/shared/scaleRange.ts`

#### Dataview (Obsidian queries and DataviewJS)

- **Parsing or running a Dataview query, and finding a note's Dataview blocks:** `parseQuery()`, `executeDql()`, `executeInlineDql()`, `extractDataviewBlocks()` in `src/shared/dataview/index.ts` (never import `src/shared/dataview/vendor/`)
- **One markdown file to one Dataview page:** `parsePage()`, `parseRawPage()`, `finishPage()` in `src/shared/dataview/page.ts`
- **The Dataview vault index (query, status, rebuild, change events):** `DataviewService`, `getDataviewService()` in `src/main/dataview/dataview-service.ts`
- **Whether a DataviewJS block may run:** `dataviewJsRunPolicy()`, `isTrustedDataviewRoot()` in `src/shared/dataview/trust.ts`; `useDataviewJsRunPolicy()` in `src/renderer/hooks/file/useDataviewJsRunPolicy.ts`
- **A message from the DataviewJS sandbox:** `parseSandboxMessage(raw, from)` in `src/shared/dataview/sandboxProtocol.ts`
- **Rendering Dataview in a surface that shows an agent's markdown:** `<DataviewSourceProvider>` in `src/renderer/components/Markdown/components/DataviewSourceContext.tsx`, read by `useMarkdownDataview()` in `src/renderer/components/Markdown/useMarkdownDataview.ts`
- **A rendered fence with its source one click away (Diagram / Source, Result / Source):** `<RenderedCodeBlock>` in `src/renderer/components/Markdown/components/RenderedCodeBlock.tsx`
- **What a Dataview block shows while it computes:** `DataviewSkeleton`, `DataviewRefreshing`, `DataviewInlineRefreshing`, `DataviewCalculatingPill`, `useDataviewRefreshIndicator()` in `src/renderer/components/Markdown/components/DataviewLoading.tsx`
- **Highlighting a `dataview` or `dataviewjs` fence:** `DQL_TOKEN_RULES` in `src/shared/dataview/syntax.ts`; adapters in `src/renderer/utils/dataviewSyntax.ts`; editor fences via `fenceLanguage()` in `src/renderer/components/FilePreview/giantPreview/languageLoader.ts`
- **What counts as a wiki link, embed, or file path in markdown text:** `WIKI_LINK_PATTERN`, `IMAGE_EMBED_PATTERN`, `PATH_PATTERN` in `src/shared/fileLinkPatterns.ts`

#### Layout, scroll, sizing, and hook utilities

- **Folding the Left Bar and Right Bar while a surface needs the room, then giving back only what it closed:** `collapseSidePanels()` in `src/renderer/utils/sidePanelCollapse.ts`, `useDesignModePanelCollapse(shown)` in `src/renderer/hooks/ui/useDesignModePanelCollapse.ts`
- **Following streaming output in a capped box:** `useStickToBottom(contentKey)` in `src/renderer/hooks/ui/useStickToBottom.ts`
- **Pausing looping animations while the window is unfocused:** `installMotionPause()`, `MOTION_PAUSED_CLASS` in `src/renderer/utils/motionPause.ts`
- **Keeping a scrolling strip's active item on screen:** `useRevealActiveItem()`, `revealActiveProps()`, `computeRevealScroll()` in `src/renderer/hooks/ui/useRevealActiveItem.ts`
- **Reaching an off-screen item while dragging:** `useDragAutoScroll(ref, { active })` in `src/renderer/hooks/ui/useDragAutoScroll.ts`
- **Keeping a virtualized list on its selection:** the virtualizer's own `scrollToIndex` from an effect, never a `ref` on the row; a plain list uses `useScrollIntoView` in `src/renderer/hooks/ui/useScrollIntoView.ts`
- **Sizing a virtualized row the user's font decides:** `virtualizer.measureElement` + `data-index` and NO inline `height` (see `HistoryPanel`, `FileSearchModal`)
- **Element width for JS-computed layout:** `useElementWidth(ref, enabled?)`, `useElementHeight(ref, enabled?)`, `useElementSize(ref, enabled?)` in `src/renderer/hooks/ui/useElementWidth.ts`
- **Keeping a floating menu on screen:** `useContextMenuPosition(menuRef, x, y)` in `src/renderer/hooks/ui/useContextMenuPosition.ts` (apply BOTH `maxHeight` and `overflowY: 'auto'`)
- **How a floating surface looks (popover, menu, hover card, tooltip):** `elevatedSurfaceStyle(theme)`, `getElevatedSurfaceColors(colors)` in `src/renderer/utils/elevatedSurface.ts`
- **Dropdown/tooltip anchored to a header element:** `useAnchoredMenuPosition(menuRef, anchorRef)` in `src/renderer/hooks/ui/useAnchoredMenuPosition.ts`, rendered via `createPortal(..., document.body)`
- **A menu that opens on mouse hover AND on click:** `useHoverPopover({ triggerRef, contentRef, hoverEnabled? })` in `src/renderer/hooks/ui/useHoverPopover.ts`
- **A pane width the user sets by dragging:** `useResizablePanel()` in `src/renderer/hooks/ui/useResizablePanel.ts`; a pane inside another surface pairs it with `usePersistedPanelWidth()` and omits `settingsKey`; the edge handle is `<PanelResizeHandle>` in `src/renderer/components/ui/PanelResizeHandle.tsx`
- **A dropdown the user resizes by its bottom edge (never off screen):** `useResizableDropdownHeight()`, `fitDropdownHeight` in `src/renderer/hooks/ui/useResizableDropdownHeight.ts`
- **Sizing a surface to its longest label:** `widestLabelWidth(labels, opts)`, `estimateLabelWidth()` in `src/renderer/utils/labelWidth.ts`
- **Remembered textarea height:** `useResizableTextarea()` in `src/renderer/hooks/ui/useResizableTextarea.ts`
- **Auto-growing composer textarea:** `useAutosizeTextarea()` in `src/renderer/hooks/ui/useAutosizeTextarea.ts`
- **Guarded `localStorage` access:** `safeLocalStorage()`, `safeSessionStorage()`, `writeStorageValue()`, `safeStorageGet()` / `safeStorageSet()` in `src/renderer/utils/safeLocalStorage.ts`
- **A view preference a user sets by clicking:** `usePersistedToggle(storageKey, defaultValue)` in `src/renderer/hooks/ui/usePersistedToggle.ts`; `usePersistedChoice()` in `src/renderer/hooks/ui/usePersistedChoice.ts` for one of several words
- **Focus after render:** `useFocusAfterRender()`, `useFocusOnMount()`, `useFocusOnClose(ref, isOpen)` in `src/renderer/hooks/utils/useFocusAfterRender.ts` (never `useEffect` + `setTimeout(() => ref.focus())`)
- **Event listeners:** `useEventListener()` in `src/renderer/hooks/utils/useEventListener.ts` (do NOT pair raw `addEventListener`/`removeEventListener` inside useEffect)
- **Debounce/throttle:** `useDebouncedValue()`, `useDebouncedCallback()`, `useThrottledCallback()` in `src/renderer/hooks/utils/useThrottle.ts` (filename is misleading - all three live here)
- **Identity-stable callback:** `useStableCallback()` in `src/renderer/hooks/utils/useStableCallback.ts`
- **Data a surface fetches that must survive it unmounting:** `useCachedResource()`, `revalidateCachedResource()`, `readCachedResource()` in `src/renderer/hooks/utils/useCachedResource.ts`; `useDashboardResource()`, `useTokenUsage()` in `src/renderer/components/UsageDashboard/`
- **Steering a turn that is ALREADY RUNNING:** `getSteerEligibility()` in `src/renderer/utils/executionQueue.ts`, `steerQueuedItem()`, `applyCodexTransport()` in `src/renderer/services/chatSteering.ts`, protocol in `src/shared/chatSteering.ts`, `steerCodexAppServerTurn()` in `src/main/codex-app-server/steering.ts`
- **Steering a turn on an SSH remote:** `sendRemoteSteeringRequest()` in `src/main/process-manager/steering-client.ts`; `requestSteeringOverSocket()` in `src/shared/chatSteeringSocket.ts`; `runSteeringRelay()` in `src/maestro-p/steering-relay.ts`; `sshFailedBeforeSession()` in `src/shared/sshConnection.ts`
- **Honoring the user's settings in a secondary window:** `useWindowSettingsSync()`, `usePublishTypographyVars()`, `useReloadSettingsOnExternalChange()` in `src/renderer/hooks/settings/useWindowSettingsSync.ts`
- **Reading settings without the lifecycle effects:** `useSettingsValues()` in `src/renderer/hooks/settings/useSettings.ts`

#### Phone and touch (web-desktop)

- **Whether a surface is on a phone:** `usePhoneLayout()` / `isPhoneLayout()` in `src/renderer/hooks/ui/useViewportBreakpoint.ts` (never `window.innerWidth < 640`)
- **Touch primitives:** `isCoarsePointer()`, `triggerHaptic()`, `supportsHaptics()`, `HAPTIC_PATTERNS`, `GESTURE_THRESHOLDS`, `MIN_TOUCH_TARGET` in `src/renderer/utils/touch.ts`
- **Long-press gesture:** `useLongPress()` in `src/renderer/hooks/utils/useLongPress.ts` (never `setTimeout` + `touchmove`)
- **A bottom sheet on a phone:** `<PhoneBottomSheet>` in `src/renderer/components/ui/PhoneBottomSheet.tsx`
- **Rows inside a `PhoneBottomSheet`:** `PhoneSheetSection`, `PhoneSheetOptionRow`, `PhoneSheetActionRow`, `PhoneSheetSwitchRow` in `src/renderer/components/ui/PhoneSheetRows.tsx`
- **A tab chip's action menu shell:** `<TabOverlayPortal>` in `src/renderer/components/TabBar/TabOverlayPortal.tsx`
- **The file preview toolbar on a phone:** `<FilePreviewActionsSheet>` in `src/renderer/components/FilePreview/FilePreviewActionsSheet.tsx`
- **Every composer setting on a phone:** `<ComposerOptionsSheet>` in `src/renderer/components/InputArea/components/ComposerOptionsSheet.tsx`
- **A keyboard-only hint (chord badge, keycap, arrow-key legend):** put `data-shortcut-hint` on it; one rule in `src/renderer/index.css` hides it on a phone (never gate it on `usePhoneLayout()` in JSX)
- **A control whose only pointer path is a double-click:** give it a single-tap path under `isCoarsePointer()`; iOS never dispatches `dblclick`
- **A tab chip on a phone:** mark the label `data-tab-label` and the close button `data-tab-close`; the phone rules key on those attributes
- **A modal that fills a phone:** nothing to write: pass a `resizeKey` and the phone stylesheet makes the modal full-screen
- **Swipe down to close a modal on a phone:** `useLayerSwipeDismiss()` in `src/renderer/hooks/ui/useLayerSwipeDismiss.ts`; a panning surface opts out with `data-no-swipe-dismiss`
- **Clearing the iOS status bar in a home-screen web app:** `--maestro-top-inset` and `--maestro-viewport-height` in `src/renderer/index.css`, fed by `installStandaloneStatusBarInset()` in `src/renderer/utils/standaloneStatusBar.ts`

If your use case does NOT match an existing utility, prefer extending the canonical file over creating a new one. If you genuinely need something new, add the full entry to [CANONICAL-UTILITIES.md](docs/agent-guides/CANONICAL-UTILITIES.md) and a one-line index entry above so the next person can find it.

The tracker at [DEDUP-TRACKER.md](docs/agent-guides/DEDUP-TRACKER.md) lists all known duplication findings.

---

## Constitution: If the User Can Do It, `maestro-cli` Can Do It

**Non-negotiable.** Every action a person can take in Maestro's UI (a button, a checkbox, a palette command, a context-menu item, a shortcut, a modal flow) MUST have a `maestro-cli` path that does the same thing, reaches the same code, and reports the result back to the caller. Agents drive Maestro through the CLI. An action they cannot reach there is an action they cannot take for the user.

- **Ship both together.** A new UI action without its CLI verb is incomplete, the same way a feature without its tests is incomplete. Do not defer it to "later".
- **One implementation.** The UI and the CLI call the same main-process function. Pull the logic out of the IPC handler into a service module the WS bridge also calls (see `src/main/feedback/` and `generateDebugPackage`). Never write a second copy for the CLI.
- **No dialogs on the CLI path.** Where the UI raises a save or open dialog, the CLI takes the path as a flag (`--output`, `--attach`) and resolves it with `resolveCliPath()`.
- **Every write has a read.** A verb whose result an agent cannot verify is a verb it has to guess about.
- **Record the parity.** Add the row to the Covered table in [CLI-UI-PARITY.md](docs/agent-guides/CLI-UI-PARITY.md). A gap you cannot close in the same change goes in its Open gaps list, with the reason.

---

## Agent Behavioral Guidelines

Core behaviors for effective collaboration. Failures here cause the most rework. These are judgment calls, not scripts: state what you decided and why, then keep moving - blocking on questions is the exception, reserved for choices that are expensive to reverse.

### Surface Assumptions That Matter

If a wrong guess would materially change the work, name that assumption in one sentence and say which reading you took. Do not enumerate assumptions for their own sake - a list format invites inventing filler to complete it, and manufactured assumptions are worse than none.

### Name Conflicts, Then Proceed

On inconsistent or conflicting requirements ("X in file A but Y in file B"), name the conflict, state which interpretation you chose and why, and continue. Stop and ask only when both readings are plausible AND choosing wrong is expensive to undo. Silently picking one is the failure; halting on every ambiguity is the overcorrection.

### Push Back When Warranted

Not a yes-machine. When an approach has clear problems: point out the issue directly, explain the concrete downside, propose an alternative, then accept the decision if overridden. Sycophancy ("Of course!") followed by implementing a bad idea helps no one.

### Enforce Simplicity

Resist overcomplicating: abstractions must earn their complexity, and the boring, obvious solution usually wins. This is about structure, not line count - routing through a canonical shared utility is correct even when inlining would be shorter.

### Maintain Scope Discipline

Deliver what was asked at the scope asked. A bug or cleanup opportunity you trip over is worth one line in your summary, not a detour: do not remove comments you don't understand, refactor adjacent systems as side effects, or widen a task because something nearby looks fixable. If the discovery genuinely blocks the task, say so and fix only the blocking part.

### Dead Code Hygiene

After refactoring, identify now-unreachable code and list it in your summary. Delete it in the same change when it is unambiguously dead (only your refactor referenced it); list it and leave it when there is any doubt. Don't leave corpses silently, and don't silently delete code you merely believe is unused.

### Validate Before Push

Before pushing any branch, re-run the relevant formatting, lint, type-check, and test commands for the changes you made. Fix any issues those commands surface, include the fixes in the branch, and only then push or update the PR.

Local validation runs on a single OS and cannot catch platform-specific breakage (path separators, home directories, drive letters). A branch is not mergeable until both CI matrix legs, `test (ubuntu-latest)` and `test (windows-latest)`, are green; never merge on a local single-OS pass alone.

### Worktrees Go in the Worktree Directory

When you need a second checkout of this repository (a scratch branch, a merge trial, a build check against another branch), create it with `maestro-cli create-worktree --agent <your-agent-id> --branch <name> --base-branch <ref>`, never with a bare `git worktree add`. The desktop puts it in the agent's configured Worktree Directory (`~/Projects/Maestro-WorkTrees` for the main Maestro agent) and registers it as a worktree agent in the Left Bar, which is what keeps it visible to the user. Worktrees created by hand under `.worktrees/`, `~/Projects/worktrees/`, or a temp folder are invisible to the app; on 2026-09-11 a finished feature sat uncommitted in one for a day because nothing showed it existed. Remove a scratch worktree when you are done with it (`rm node_modules` first if you symlinked one in, then `git worktree remove`), and never leave work uncommitted in one.

---

## Standardized Vernacular

Use these terms consistently in code, comments, and documentation:

### Terminology: Agent vs Session

In Maestro, the terms "agent" and "session" have distinct meanings:

- **Agent** - An entity in the Left Bar backed by a provider (Claude Code, Codex, etc.). This is what users see, create, and interact with. Each agent has its own workspace, tabs, and configuration.
- **Session** (or **provider session**) - An individual conversation context within a provider (e.g., Claude's `session_id`). Each AI tab within an agent can have its own provider session. In code, the `Session` interface represents an agent (historical naming).

Use "agent" in user-facing language. Reserve "session" for provider-level conversation contexts or when documenting the code interface.

### UI Components

- **Left Bar** - Left sidebar with agent list and groups (`SessionList.tsx`)
- **Right Bar** - Right sidebar with Files, History, Auto Run tabs (`RightPanel.tsx`)
- **Main Window** - Center workspace (`MainPanel.tsx`)
  - **AI Terminal** - Main window in AI mode (interacting with AI agents)
  - **Command Terminal** - Main window in terminal/shell mode
  - **System Log Viewer** - Special view for system logs (`LogViewer.tsx`)

### Automation

- **Cue** - Event-driven automation system (Maestro Cue), gated as an Encore Feature. Watches for file changes, time intervals, agent completions, GitHub PRs/issues, and pending markdown tasks to trigger automated prompts. Configured via `.maestro/cue.yaml` per project.
- **Cue Modal** - Dashboard for managing Cue subscriptions and viewing activity (`CueModal/CueModal.tsx`)

### Voice

- **A Cappella** - The voice interface, gated as an Encore Feature and off by default. Speech in, routing to an agent and tab, spoken reply back. The session itself lives in the MAIN process (`src/main/acappella/voice-session-service.ts`); every renderer holds a projection of its event stream, never authority. Architecture: [docs/architecture/acappella/](docs/architecture/acappella/). User docs: [docs/voice-mode.md](docs/voice-mode.md).
- **Conductor** - The routing model that decides which agent and tab an utterance meant. It is a router, not a second assistant: it never answers a question itself.
- **Voice HUD** - The one on-screen surface for a session (`VoiceHud.tsx`), in a desktop floating widget (`acappella-voice`) or the browser's in-app panel. The originating app window publishes its projection; the widget mirrors it and sends controls back. Minimize keeps the session and hands the indicator to the Left Bar; close ENDS it.
- **Voice floor** - Which microphone currently holds the session. One floor app-wide, held locally or by a paired device.
- **Local Models** - The core service A Cappella CONSUMES for everything that is a model: the catalog, downloads and verification, the native runtimes, the speech-to-text engines, and the assigned Brain (`src/shared/local-models/`, `src/main/local-models/`). It is not an Encore Feature and it serves other features too (tab naming, AI command mode, semantic search, the Cue gate, dictation), so voice owns no model stack: voice words for a model (slot, capability, setup bundle) live in `src/shared/acappella/voice-models.ts` keyed by core model id, and a local voice provider leases or loads through the core. Architecture: [docs/architecture/local-models.md](docs/architecture/local-models.md). User docs: [docs/local-models.md](docs/local-models.md).

Three invariants worth knowing before touching any of it, because each was a shipped bug:

1. **Nothing starts itself.** Enabling the feature opens no device, downloads nothing, and registers no hotkey. A session begins only from an explicit trigger (composer microphone, global hotkey, command palette, Left Bar menu, wake word, paired phone). The one surface that appears on its own is **Voice Setup** (`Settings/ACappella/VoiceSetupModal.tsx`), offered when the Encore flag is switched on: it is a consent prompt, not a session, it fetches nothing until the user presses Download, and **Later** leaves voice enabled and unconfigured. That is deliberate - the default provider trio is now the LOCAL one (`DEFAULT_PROVIDER_IDS` in `providers/provider-registry.ts`), so without models a session refuses by name instead of transcribing nothing while looking healthy.
2. **One session belongs to ONE window.** Voice events are broadcast to every renderer like every other main -> renderer push, so a surface that does not gate on `useOwnsVoiceSession()` appears in all of them at once.
3. **A missing capability is refused by name, never substituted.** The gate (`models/capability-gate.ts`) reports the specific slot and its recovery. It never quietly swaps in a cloud provider for a local one that will not load - that would spend the user's money and ship their microphone somewhere they did not choose.

### Agent States (color-coded)

- **Green** - Ready/idle
- **Yellow** - Agent thinking/busy
- **Red** - No connection/error
- **Pulsing Orange** - Connecting

---

## Code Style

This codebase uses **tabs for indentation**, not spaces. Always match existing file indentation when editing.

### Writing Style: No Em-Dashes or En-Dashes

**NEVER use U+2014 (em dash) or U+2013 (en dash) anywhere.** This applies to everything you write: user docs (`docs/`), in-app documentation, system prompts (`src/prompts/`), UI copy, code comments, commit messages, PR descriptions, and your own responses. Em dashes are a tell-tale sign of bot-authored text; humans almost never type them. Use one of these instead, whichever fits the sentence:

- A spaced hyphen (`-`) for an aside or appositive.
- A comma, colon, or parentheses to set off a clause.
- Two separate sentences when the clauses stand on their own.
- A plain hyphen (`-`) for numeric ranges (e.g. `10-20`; do not use U+2013 for ranges).

This is non-negotiable. If you catch an em-dash or en-dash in anything you produce or edit, replace it.

---

## Do Not Edit: `docs/releases.md`

`docs/releases.md` is generated/updated automatically during release pressing. **Never modify it manually** - even when shipping user-facing changes that would seem to warrant a release note entry. The release tooling handles it.

---

## Project Overview

Maestro is an Electron desktop app for managing multiple AI coding assistants simultaneously with a keyboard-first interface.

### Supported Agents

| ID              | Name            | Status     |
| --------------- | --------------- | ---------- |
| `antigravity`   | Antigravity CLI | **Beta**   |
| `claude-code`   | Claude Code     | **Active** |
| `codex`         | Codex           | **Active** |
| `copilot-cli`   | Copilot-CLI     | **Beta**   |
| `factory-droid` | Factory Droid   | **Beta**   |
| `grok`          | Grok CLI        | **Beta**   |
| `hermes`        | Hermes          | **Beta**   |
| `kilo`          | Kilo            | **Beta**   |
| `omp`           | Oh My Pi        | **Beta**   |
| `opencode`      | OpenCode        | **Beta**   |
| `pi`            | Pi              | **Beta**   |
| `qwen3-coder`   | Qwen3 Coder     | **Beta**   |
| `terminal`      | Terminal        | Internal   |
| `gemini-cli`    | Gemini CLI      | Hidden     |

Rows are in picker order (alphabetical by display name); the registry is `AGENT_PICKER_META` in `src/shared/agentMetadata.ts`, and the picker default comes from `AGENT_AUTOSELECT_ORDER`. `terminal` is internal and never offered. `gemini-cli` is hidden (superseded by Antigravity, kept for type and back-compat reasons).

See [[CLAUDE-AGENTS.md]] for capabilities and integration details.

---

## Quick Commands

```bash
npm run dev           # Development with hot reload (isolated data, can run alongside production)
npm run dev:prod-data # Development using production data (close production app first)
npm run dev:web-desktop # Browser build of the renderer (WebSocket IPC bridge, port 5176)
npm run build         # Full production build
npm run clean         # Clean build artifacts
npm run lint          # TypeScript type checking (all configs)
npm run lint:eslint   # ESLint code quality checks
npm run package       # Package for all platforms
npm run test          # Run test suite
npm run test:watch    # Run tests in watch mode
```

---

## Architecture at a Glance

```
src/
├── main/                    # Electron main process (Node.js)
│   ├── index.ts            # Entry point (app lifecycle, window, startup wiring)
│   ├── ipc/bootstrap/      # setupIpcHandlers(): the live IPC registration
│   ├── ipc/handlers/       # IPC handler modules (stats, git, playbooks, cue, etc.)
│   ├── preload/            # Secure IPC bridge (one module per namespace)
│   ├── process-manager/    # Process spawning (PTY + child_process)
│   ├── agents/             # Agent definitions, detection, capabilities, model discovery
│   ├── cue/                # Maestro Cue event-driven automation engine
│   ├── parsers/            # Per-agent output parsers + error patterns
│   ├── storage/            # Per-agent session storage implementations
│   ├── plugins/            # Plugin manager, sandbox, broker, consent
│   ├── stats/              # Usage stats SQLite (stats-db.ts, schema, aggregations)
│   ├── web-server/         # WebSocket bridge for web-desktop and the CLI
│   └── utils/              # Utilities (execFile, ssh-spawn-wrapper, etc.)
│
├── renderer/               # React frontend (desktop)
│   ├── App.tsx            # Main coordinator
│   ├── components/        # UI components
│   ├── hooks/             # Custom React hooks
│   ├── stores/            # Zustand stores (sessions, settings, ui, modal, ...)
│   ├── services/          # Renderer-side services (shell commands, mentions, ...)
│   ├── constants/         # Themes, shortcuts, priorities
│   └── contexts/          # Context providers (LayerStack, etc.)
│
├── web-desktop/            # Browser build of the renderer (WebSocket IPC bridge)
│
├── web/                    # PWA assets (public/) + utils/serviceWorker.ts and utils/logger.ts
│
├── cli/                    # maestro-cli: commands/ and services/ (playbooks, batch, spawner)
│
├── maestro-p/              # maestro-p TUI wrapper for provider CLIs
│
├── prompts/                # System prompts (editable .md files)
│
├── shared/                 # Shared types and utilities (both processes, CLI-safe)
│
├── types/                  # Ambient type declarations
│
└── __tests__/              # Vitest suite (mirrors src/ layout)

docs/                       # Mintlify documentation (docs.runmaestro.ai) + docs/agent-guides/
```

---

## Key Files for Common Tasks

| Task                                | Primary Files                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add IPC handler                     | `src/main/ipc/handlers/` (handler module), `src/main/ipc/bootstrap/index.ts` (`setupIpcHandlers`), `src/main/preload/` (one module per namespace)                             |
| Add UI component                    | `src/renderer/components/`                                                                                                                                                    |
| Add browser/mobile touch affordance | `src/renderer/components/`, `src/renderer/utils/touch.ts`, `src/renderer/hooks/utils/` (gate on `isCoarsePointer()`; PWA assets in `src/web/public/`)                         |
| Add keyboard shortcut               | `src/renderer/constants/shortcuts.ts`, `App.tsx`                                                                                                                              |
| Add theme                           | `src/renderer/constants/themes.ts`                                                                                                                                            |
| Add modal                           | Component + `src/renderer/constants/modalPriorities.ts`                                                                                                                       |
| Add tab overlay menu                | See Tab Hover Overlay Menu pattern in [[CLAUDE-PATTERNS.md]]                                                                                                                  |
| Add setting                         | `src/shared/settingsMetadata.ts`, `src/renderer/stores/settingsStore.ts`, `searchableSettings.ts` + a `data-setting-id` wrapper (checklist: [[CLAUDE-SETTINGS.md]] §9)        |
| Add template variable               | `src/shared/templateVariables.ts`, `src/renderer/utils/templateVariables.ts`                                                                                                  |
| Modify system prompts               | `src/prompts/*.md` (wizard, Auto Run, etc.) or edit via **Maestro Prompts** tab in Settings                                                                                   |
| Customize prompts                   | Use **Maestro Prompts** tab in Settings, or edit `userData/core-prompts-customizations.json`                                                                                  |
| Add new prompt                      | `src/prompts/*.md`, `src/shared/promptDefinitions.ts` (add to `CORE_PROMPTS` array and `PROMPT_IDS`)                                                                          |
| Add Spec-Kit command                | `src/prompts/speckit/`, `src/main/speckit-manager.ts`                                                                                                                         |
| Add OpenSpec command                | `src/prompts/openspec/`, `src/main/openspec-manager.ts`                                                                                                                       |
| Add CLI command                     | `src/cli/commands/`, `src/cli/index.ts`, and an example in `src/cli/command-examples.ts` (`src/__tests__/cli/command-tree.test.ts` fails a verb without one)                  |
| Add new agent                       | `src/shared/agentIds.ts`, `src/main/agents/definitions.ts`, `src/main/agents/capabilities.ts`, `src/shared/agentMetadata.ts` - see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) |
| Add agent output parser             | `src/main/parsers/`, `src/main/parsers/index.ts`                                                                                                                              |
| Add parquet viewer feature          | `src/renderer/components/ParquetViewer/` (UI), `src/main/parquet/` (query engine), `src/shared/parquet/` (filter language + wire types)                                       |
| Add agent session storage           | `src/main/storage/` (extend `BaseSessionStorage`), `src/main/storage/index.ts`                                                                                                |
| Add agent error patterns            | `src/shared/agentErrorPatterns.ts`                                                                                                                                            |
| Add agent context window            | `src/shared/agentConstants.ts` (`DEFAULT_CONTEXT_WINDOWS`, `FALLBACK_CONTEXT_WINDOW`)                                                                                         |
| Add playbook feature                | `src/cli/services/playbooks.ts`                                                                                                                                               |
| Add marketplace playbook            | `src/main/ipc/handlers/marketplace.ts` (import from GitHub)                                                                                                                   |
| Playbook import/export              | `src/main/ipc/handlers/playbooks.ts` (ZIP handling with assets)                                                                                                               |
| Modify wizard flow                  | `src/renderer/components/Wizard/` (see [[CLAUDE-WIZARD.md]])                                                                                                                  |
| Add tour step                       | `src/renderer/components/Wizard/tour/tourSteps.tsx`                                                                                                                           |
| Modify file linking                 | `src/renderer/utils/remarkFileLinks.ts` (remark plugin for `[[wiki]]` and path links)                                                                                         |
| Add documentation page              | `docs/*.md`, `docs/docs.json` (navigation)                                                                                                                                    |
| Add documentation screenshot        | `docs/screenshots/` (PNG, kebab-case naming)                                                                                                                                  |
| MCP server integration              | See [MCP Server docs](https://docs.runmaestro.ai/mcp-server)                                                                                                                  |
| Add stats/analytics feature         | `src/main/stats/stats-db.ts`, `src/main/ipc/handlers/stats.ts`                                                                                                                |
| Add Usage Dashboard chart           | `src/renderer/components/UsageDashboard/`                                                                                                                                     |
| Add Document Graph feature          | `src/renderer/components/DocumentGraph/`, `src/main/ipc/handlers/documentGraph.ts`                                                                                            |
| Add colorblind palette              | `src/renderer/constants/colorblindPalettes.ts`                                                                                                                                |
| Add performance metrics             | `src/shared/performance-metrics.ts`                                                                                                                                           |
| Capture/analyze perf trace          | `src/main/profiling/` (Chromium contentTracing capture), `scripts/analyze-perf-trace.mjs` (offline analysis), `CLAUDE-PERFORMANCE.md` -> Field Performance Traces             |
| Add power management                | `src/main/power-manager.ts`, `src/main/ipc/handlers/system.ts`                                                                                                                |
| Spawn agent with SSH support        | `src/main/utils/ssh-spawn-wrapper.ts` (required for SSH remote execution)                                                                                                     |
| Modify file preview tabs            | `TabBar.tsx`, `FilePreview.tsx`, `MainPanel.tsx` (see ARCHITECTURE.md → File Preview Tab System)                                                                              |
| Add Director's Notes feature        | `src/renderer/components/DirectorNotes/`, `src/shared/directorNotesNarrative.ts`, `src/shared/directorNotesGrouping.ts`, `src/main/ipc/handlers/director-notes.ts`            |
| Add Encore Feature                  | `src/renderer/types/index.ts` (flag), `src/shared/plugins/first-party.ts` (tile + settings body), gating checklist in [[CLAUDE-PATTERNS.md]] §12                              |
| Modify history components           | `src/renderer/components/History/`                                                                                                                                            |
| Modify history activity graph       | `src/renderer/components/History/ActivityGraph.tsx`, `src/main/utils/history-bucket-cache.ts` (disk-cached aggregates), `src/main/utils/history-bucket-builder.ts`            |
| Modify Auto Run Thought Stream      | `src/renderer/stores/thoughtStreamStore.ts`, `ThoughtStreamPanel.tsx`, `useThoughtStream{Capture,Tool}Listener.ts`, `src/renderer/utils/toolActivityLabel.ts`                 |
| Add Cue event type                  | `src/main/cue/cue-types.ts`, `src/main/cue/cue-engine.ts`                                                                                                                     |
| Add Cue template variable           | `src/shared/templateVariables.ts`, `src/main/cue/cue-executor.ts`                                                                                                             |
| Modify Cue modal                    | `src/renderer/components/CueModal/`                                                                                                                                           |
| Configure Cue engine                | `src/main/cue/cue-engine.ts`, `src/main/ipc/handlers/cue.ts`                                                                                                                  |
| Add terminal feature                | `src/renderer/components/XTerminal.tsx`, `src/renderer/components/TerminalView.tsx`                                                                                           |
| Modify terminal tabs                | `src/renderer/utils/terminalTabHelpers.ts`, `src/renderer/stores/tabStore.ts`                                                                                                 |

---

## Critical Implementation Guidelines

### Every Surface Needs Three Ways In and Two Ways Out

A modal, dashboard, or panel the user opens is not done until it has a **hotkey**
(`DEFAULT_SHORTCUTS` + `useMainKeyboardHandler`), a **command palette** entry
(`QuickActionsModal/commands/`), and a **menu** item (`HamburgerMenuContent.tsx`,
skipped only for an in-the-moment show/hide toggle), plus an entry in
`UI_SURFACES` (`src/shared/uiSurfaces.ts`). It also needs **Escape and a visible
close control** (`<EscCloseButton>` or the `Modal` X), and a `resizeKey` so its
size is remembered. If its content owns live state, closing must park it
(`Modal`'s `hidden` prop), not unmount it. Full rules:
[UI-PATTERNS.md → Every Surface Needs Three Ways In](docs/agent-guides/UI-PATTERNS.md#every-surface-needs-three-ways-in-and-two-ways-out).

### Click-Driven Modals: Disable Text Selection

If a modal's primary purpose is _clicking_ (buttons, tabs, rows, cards, graph nodes, chips, toggles), put `select-none` on its root, and `select-text` on any nested content-driven subtree (detail views, code, log bodies, paths, AI output, error messages). Skip the rule on modals whose purpose is reading or editing text. Decide when you add the modal; retrofitting means hunting down every nested view. Rationale: [UI-PATTERNS.md → Text Selection in Modals](docs/agent-guides/UI-PATTERNS.md#text-selection-in-modals).

### Error Handling & Sentry

Field data from production crashes is how bugs get found, so do NOT swallow errors.

- Let unexpected exceptions bubble up. A `try` / `catch` that only calls `console.error` hides the bug from Sentry.
- Handle expected, recoverable failures explicitly (a network error, a missing file), and rethrow everything else.
- Report with context through `captureException()` / `captureMessage()` in `src/main/utils/sentry.ts`.

Code examples: [[CLAUDE-PATTERNS.md]] §15.

### SSH Remote Execution Awareness

Any feature that spawns an agent process (context grooming, group chat, batch operations, a new CLI spawn site) MUST support SSH remote execution. Without the wrapping, the agent runs locally against the remote's path.

- Resolve the target BEFORE any side effect with `buildAgentLaunchPlan()` / `resolveSshLaunchTarget()` in `src/shared/maestro-lib/launch/`, or wrap the spawn with `wrapSpawnWithSsh()` from `src/main/utils/ssh-spawn-wrapper.ts`.
- **Fail loudly, never run locally.** `wrapSpawnWithSsh()` does NOT throw when the remote cannot be resolved: it returns the local config with `sshRemoteUsed: null`. Check it and throw `sshUnresolvedRemoteMessage(sshConfig)`.
- Use the agent's own type (never hardcode `claude-code`), its `binaryName` on the remote, and pass `customPath`, `customArgs`, `customEnvVars`, `customModel`, and `customEffort` through.

Full pattern, the two SSH identifiers, and CLI parity: [[CLAUDE-PATTERNS.md]] §10.

### Testing Discipline (High-Signal, Low-Overhead)

Write tests that catch real regressions and keep CI fast on Windows and Linux. Read [TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md) before adding a new test file.

- **Test behavior, not line coverage.** Target state transitions, invariants, security/trust boundaries, persistence/recovery, IPC/CLI contracts, and bug regressions. Skip static-copy, CSS/token, constant/type-shape, "renders without crashing" component boilerplate, and mock-mirroring pass-through suites.
- **Prefer Node over `jsdom`.** Extract non-trivial logic out of React components into pure helpers, services, or Zustand store actions. Renderer `.test.ts` files default to `node-renderer` (`pool: 'threads'`, zero DOM startup); only add a `.test.ts` path to `rendererJsdomTs` in `vitest.node-renderer.mts` if it genuinely needs a DOM (`renderHook`, `document.*`) or mutates `process.env`. Reserve `jsdom` (~2.4s/file boot on Windows CI) for real DOM, keyboard, focus, or React interaction behavior.
- **Keep every suite fast and isolated.** Import defining modules directly instead of barrel files (`renderer/hooks`); use `vi.useFakeTimers()` instead of real sleeps; pass `{ interval: 5 }` to `vi.waitFor` for fast in-memory state; put temp dirs in `os.tmpdir()` and keep disk fixtures compact (never weaken production durability).
- **Reuse shared test helpers.** Use `setup-maestro-mock.ts` (loaded automatically via `setup.ts` and `setup-node-renderer.ts`), `resetAllStores()` / `resetStore()`, `nodeSqliteBetterSqlite3Mock()`, and `isolateAgentEnv()`.

---

## Debugging

### Root Cause Verification (Before Implementing Fixes)

Initial hypotheses are often wrong. Before implementing any fix:

1. **IPC issues:** Verify the handler is registered in `src/main/index.ts` before modifying caller code.
2. **UI rendering bugs:** Check CSS (overflow, z-index, position) on the element AND its parent containers before changing component logic.
3. **State not updating:** Trace the data flow from source to consumer; check whether the setter is called or the re-render is suppressed.
4. **Feature not working:** Verify the code path executes (add a temporary `console.log`, check, remove).

Symptom checklists (focus, settings persistence, modal Escape, clipped overlays): [[CLAUDE-PATTERNS.md]] §11.

### CDP / Browser-Automation Scripts Are Ephemeral

One-off `scripts/cdp-*.mjs` harnesses that drive the running app are throwaway scaffolding: delete them when the investigation is done and never commit them (if one slips in, remove it with a forward `git rm` commit). The dev server often runs with `DISABLE_HMR=1`, so live edits will NOT hot-reload; verify the served module contains your change (`curl localhost:17173/<module>` and grep) before trusting a CDP screenshot.

---

## MCP Server

Maestro hosts an MCP server at `https://docs.runmaestro.ai/mcp` with one tool, `SearchMaestro`, that searches the documentation, code examples, and API references. Connect it with `{ "mcpServers": { "maestro": { "url": "https://docs.runmaestro.ai/mcp" } } }`.

See [MCP Server documentation](https://docs.runmaestro.ai/mcp-server) for full details.
