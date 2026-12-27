<!-- Verified 2026-12-14 against origin/rc (51f5092cef) -->

# Deduplication Tracker

Consolidated tracking of all duplicate/dead code in the Maestro codebase. Grep-verified counts from scan files.

<!-- doc-refs-ignore -->

> **Note:** This `agent-guides` branch does not include the underlying `SCAN-*.md` evidence files (they live on the companion `docs/codebase-dedup-guides` branch). The tracker below references them by name for cross-reference; counts here were grep-verified as of the "Refreshed" date at the top. To re-verify against current code, grep the patterns described in each finding.

**Status markers (as of 2026-12-14 verification against rc 51f5092cef, plus the removals in #2303):**

- Re-grepped all open findings (P0 to P3) after dedup rounds #2319 (`a3a8c990d5`), #2320, and #2323 (`d6087e9dd1`, `b092053226`). Findings that could not be re-verified from grep alone are explicitly marked "not re-verified".
- Component decomposition PARTIALLY RESOLVED: `MainPanel/`, `TabBar/`, `FilePreview/`, `AutoRun/`, `NewInstanceModal/`, `CueModal/` all exist as decomposed directories. Over-800-line files have grown since April: `AutoRun/AutoRun.tsx` (1,064), `NewInstanceModal/NewInstanceModal.tsx` (1,250), `FilePreview/FilePreview.tsx` (2,622). `DocumentGraphView.tsx` is 2,239.
- **Canonical duration engine now exists:** `src/shared/duration.ts` (`humanizeDuration` plus presets). Re-exported from `src/shared/formatters.ts`. Do not add another unit ladder. PR #1446 (`refactor/thinking-status-duration`) merged: `ThinkingStatusPill.tsx` now uses `formatElapsedTicker` from `src/shared/duration.ts` with no local `formatTime` ladder remaining.
- **Canonical `formatTimestamp` now exists** at `src/shared/formatters.ts`. Finding #23 is resolved: PR #1445 (`ParticipantCard.tsx`, `HistoryEntryItem.tsx`), PR #1446 (`ThinkingStatusPill.tsx`), and the remaining 4 wrappers (`tabExport.ts`, `groupChatExport.ts`, `HistoryDetailModal.tsx`, `GroupChatHistoryPanel.tsx`) are removed; the other local formats listed in #23 are intentional.
- **Shared hooks that now exist in rc:**
  - `useModalLayer` at `src/renderer/hooks/ui/useModalLayer.ts`
  - `useActiveSession` at `src/renderer/hooks/session/useActiveSession.ts`
  - `useFocusAfterRender` at `src/renderer/hooks/utils/useFocusAfterRender.ts`
  - `useEventListener` at `src/renderer/hooks/utils/useEventListener.ts`
  - `useDebouncedValue`, `useThrottledCallback`, `useDebouncedCallback` at `src/renderer/hooks/utils/useThrottle.ts`
- **Shared helpers that now exist in rc:**
  - `updateSessionWith` exported from `src/renderer/stores/sessionStore.ts`
  - `selectActiveSession` and `selectSessionById` in `src/renderer/stores/sessionStore.ts`
- **Canonical formatters in rc** (`src/shared/formatters.ts`): `formatSize`, `formatNumber`, `formatTokens`, `formatTokensCompact`, `formatRelativeTime`, `formatTimestamp`, `formatActiveTime`, `formatElapsedTime`, `formatCost`, `estimateTokenCount`, `formatElapsedTimeColon`, `truncatePath`, `getParentDir`, `truncateCommand`. **`formatDuration` is in `src/shared/performance-metrics.ts`** (not formatters.ts). Duration presets live in `src/shared/duration.ts`.
- **Shared widget library now exists** (`src/renderer/components/widgets/`). Full reference: [WIDGET-LIBRARY.md](WIDGET-LIBRARY.md).
- **Shared UI primitives that now exist** (April said missing): `GhostIconButton`, `Spinner`, `EmptyStatePlaceholder` in `src/renderer/components/ui/`. There is still no component named exactly `EmptyState`.
- **Test helpers that now exist:** `src/__tests__/helpers/` (`mockSession`, `mockTheme`, `mockTab`, `resetStores`, and others). Finding #9 is no longer "create the folder".
- **Resolved since August / still open:** `src/main/group-chat/spawnGroupChatAgent.ts` now exists and backs `desktop-engine.ts` and `consult-runner.ts`. `tabHelpers.ts` has been split into `src/renderer/utils/tabHelpers/` (`index.ts`, `focusFields.ts`, `groupFocus.ts`) (#1444 merged). `src/main/spec-command-manager.ts` (`createSpecCommandManager`) now provides the shared manager base for SpecKit and OpenSpec, and PR #2284 (`0a0ea84b06`) unified the settings panel onto `SpecCommandsPanel.tsx`; the IPC handlers, renderer services, prompts, and manager refresh wrappers remain separate (see #13).

## Priority Legend

- **P0** = Bugs/dead code (fix immediately)
- **P1** = High-impact (significant savings)
- **P2** = Medium-impact (maintenance burden)
- **P3** = Nice-to-have

---

## P0 - Bugs / Dead Code

### 1. Dead Component Files (RESOLVED 2026-12-09)

- **Evidence:** SCAN-DEADCODE.md, "Dead Component Files"
- **Count:** 7 component files with zero non-test imports
- **KEEP:** Nothing (all are unused)
- **REMOVE:** `AgentSessionsModal.tsx`, `GitWorktreeSection.tsx`, `GroupChatParticipants.tsx`, `MergeProgressModal.tsx`, `ShortcutEditor.tsx`, `SummarizeProgressModal.tsx`, `ThemePicker.tsx`
- **2026-08-26:** Six of the seven files are gone. `AgentSessionsModal.tsx` is still on disk; no production file imports that component (the modal store still has an `agentSessions` slot). Re-grep before deleting: the store surface may still be wired.
- **2026-09-03:** `AgentSessionsModal.tsx` removed on branch `refactor/remove-dead-components`. The `agentSessions` modal store slot is unaffected - it still backs `AgentSessionsBrowser.tsx`, which is what actually renders when that modal state is open; `AgentSessionsModal.tsx` had been fully superseded and orphaned. Same pass also found and removed three more zero-production-reference components not on this original list: `QRCode.tsx`, `RetryCountdownBanner.tsx` (superseded by `RetryStatusCard.tsx`), and `ScrollArea.tsx` (never adopted; codebase uses plain Tailwind `overflow-auto`). All 4 removals verified via full-repo grep (no dynamic imports, no barrel re-exports, no string references) plus tsc/ESLint/full test suite passing unchanged.
- **RESOLVED 2026-12-09:** Verified on `origin/rc` (`0a0ea84b06`): all 7 original files and all 3 additional components (`QRCode.tsx`, `RetryCountdownBanner.tsx`, `ScrollArea.tsx`) are absent from `src/`.
- **Estimated savings:** ~7 files deleted entirely (all 7 now confirmed gone), plus 3 additional dead components found beyond the original scan

### 2. Dead Store Selectors (12 exports across 2 store files; down from 53)

- **Evidence:** SCAN-DEADCODE.md, "Dead Store Selectors"
- **Count (2026-12-14):** Not re-verified for unused exports on `51f5092cef` (`settingsStore.ts` has 19 `export` statements, `tabStore.ts` has 5). Previously (2026-12-09): 12 exports with 0 non-test external references across `settingsStore.ts` and `tabStore.ts`.
- **KEEP:** Store files themselves (still contain used exports)
- **REMOVE:** Remaining unused value exports in `settingsStore.ts` (`getSettingsState`, `getSettingsActions`, etc., after checking test usage)
- **Estimated savings:** ~40 lines across 2 files (down from ~200 lines across 9 files)

### 3. Dead Shared Utility Exports (RESOLVED 2026-12-10)

- **Evidence:** SCAN-DEADCODE.md, "Dead Shared Utils"
- **Count (2026-12-09):** Of the 22 exported symbols listed below (excluding `ParsedSynopsis` in `src/shared/synopsis.ts:22`, which is a non-exported interface), 16 were removed, 4 became used externally (`CliServerInfo`, `TemplateSessionInfo`, `AGENT_DISPLAY_NAMES`, `BETA_AGENTS`), and 2 remained (`PipelineNodeType` in `src/shared/cue-pipeline-types.ts`, `SshRemoteStatus` in `src/shared/types.ts`).
- **RESOLVED 2026-12-10:** Removed unused `SshRemoteStatus` from `src/shared/types.ts` and dropped the `export` keyword from `PipelineNodeType` in `src/shared/cue-pipeline-types.ts` (still used internally). Checked `src/shared/cli-activity.ts`: all 5 exported functions are used externally, and `CliActivityStatus` is part of the exported signatures of `registerCliActivity` and `getCliActivityForSession`.
- **KEEP:** Files that still have used exports
- **NOTE (re-vetted 2026-03-28):** `ORPHANED_SESSION_ID` removed from this list - it IS used in `main/ipc/handlers/history.ts:18`
- **Estimated savings:** ~15 lines (realized; down from ~290 lines across 18 files)

### 4. Dead Main Process Exports (RESOLVED 2026-12-10)

- **Evidence:** SCAN-DEADCODE.md, "Dead Main Process Exports"
- **Count (2026-12-09):** Of the 22 named exports listed in the original finding, 13 are removed, 6 are used externally (`detectSessionNotFoundError`, `sanitizeDisplayName`, `registerAllHandlers`, `setupProcessListeners`, `initializeSessionStorages`, `needsWindowsShell`), and 3 remain (`extractPendingTasks` in `src/main/cue/cue-task-scanner.ts`, `getShellCommand` in `src/main/utils/shellDetector.ts`, `buildRemoteCommand` in `src/shared/maestro-lib/launch/ssh-command-builder.ts`). (Grouped module counts like `cue-db` or `cliDetection` were not re-scanned.)
- **RESOLVED 2026-12-10:** Removed `getShellCommand` from `src/main/utils/shellDetector.ts` (no production caller; only unit tests called it). Kept `extractPendingTasks` (`src/main/cue/cue-task-scanner.ts`) and `buildRemoteCommand` (`src/shared/maestro-lib/launch/ssh-command-builder.ts`) as intentional: each is used inside its own file and imported directly by unit tests (`cue-task-scanner.test.ts`, `ssh-command-builder.test.ts`, `shellTemplateVariables.test.ts`; `process.test.ts` also mocks `buildRemoteCommand`).
- **KEEP:** `src/main/cue/cue-task-scanner.ts` (`extractPendingTasks`) and `src/shared/maestro-lib/launch/ssh-command-builder.ts` (`buildRemoteCommand`)
- **Estimated savings:** ~29 lines (realized from removing `getShellCommand`; remaining 2 are intentional; ~440+ lines already realized)

### 5. Duplicate Interface with Self-Conflict (RESOLVED 2026-12-09)

- **Evidence:** SCAN-TYPES.md, "AgentCapabilities (6 definitions)"
- **RESOLVED 2026-12-09:** Verified on `origin/rc` (`0a0ea84b06`): `src/shared/types.ts:105` is the sole `AgentCapabilities` interface definition. `src/renderer/global.d.ts:145` now uses a single type import alias (`type AgentCapabilities = import('../shared/types').AgentCapabilities;`), eliminating both the duplicate definition in `global.d.ts` and the other redundant definitions.
- **KEEP:** `src/shared/types.ts:105`
- **Estimated savings:** ~50 lines (already realized)

---

## P1 - High Impact

### 6. setSessions Prop-Drilling (379 matches, 87 files)

- **Evidence:** SCAN-STATE.md, "setSessions calls"; SCAN-BLOCKS.md, "setSessions Calls by File"
- **Count (2026-12-14):** 379 `setSessions` matches across 87 files in `src/renderer/` (down from 520 across 101 in 2026-12-09; includes direct store usage as well as prop-drilling sites)
- **KEEP:** `sessionStore.ts` definition and direct store usage
- **Consolidate:** Replace remaining prop-drilling with direct `useSessionStore()` access. Top offenders in original scan: `useTabHandlers.ts` (68), `useWizardHandlers.ts` (25), `App.tsx` (22), `useInputProcessing.ts` (18), `useFileTreeManagement.ts` (18), `useRemoteIntegration.ts` (17)
- **Estimated savings:** ~200 lines of prop-passing interfaces/boilerplate

### 7. Nested aiTabs.map/filter Duplication (95 matches, 46 files; down from 117 across 58)

- **Evidence:** SCAN-BLOCKS.md, "Nested aiTabs.map Calls"
- **Count (2026-12-17):** 95 `aiTabs.map`/`aiTabs.filter` matches across 46 files in `src/renderer/` (down from 117 across 58 on 2026-12-14, and 161 across 74 on 2026-12-09). Single-tab-by-id store writes in components, hooks, services, and `agentStore.ts` have been migrated to `updateAiTab()` or `updateSessionWith()` + `mapSessionTab()` (and 1 local-ref copy in `useDebouncedPersistence.ts` to pure `mapSessionTab()`). Remaining sites are multi-tab maps, pure `utils/` helpers (`snoozeHelpers.ts`, `tabHelpers/index.ts`), and prop-drilled `setSessions` callers (`contextCommands.ts`, `useMergeSession.ts`).
- **KEEP:** `src/renderer/stores/sessionStore.ts` as canonical location for session/tab update helpers (`updateAiTab()`, `updateActiveAiTab()`, `updateFileTab()`, `updateBrowserTab()`, `updateSessionWith()`, `mapSessionTab()`).
- **Consolidate:** Migrate remaining prop-drilled `setSessions` single-tab callers once #6 removes their `setSessions` prop-drilling. Top offenders in original scan: `useWizardHandlers.ts` (12), `useInputProcessing.ts` (10), `useTabHandlers.ts` (8), `useAgentListeners.ts` (8), `useInterruptHandler.ts` (6), `useBatchedSessionUpdates.ts` (5)
- **Estimated savings:** ~300 lines of nested map boilerplate

### 8. Modal registerLayer/unregisterLayer Boilerplate (5 calls in 4 files on rc)

- **Evidence:** SCAN-BLOCKS.md, "registerLayer/unregisterLayer by File"
- **Count (2026-12-14):** On `51f5092cef`, 5 manual `registerLayer(` calls remain across 4 non-test files (excluding `useModalLayer.ts` and `LayerStackContext.tsx`): `DocumentGraphView.tsx` (2), `FilePreview.tsx` (1), `LightboxModal.tsx` (1), and `TerminalSearchBar.tsx` (1). `WorktreeConfigModal.tsx` and `MemoryViewer.tsx` were migrated in `278197b2a4`; `useFileTreeFilter.ts` and `useOutputSearchLayer.ts` no longer match.
- **KEEP:** `renderer/hooks/ui/useModalLayer.ts` (existing hook for modal layers)
- **Consolidate:** Only the 9 overlay-specific layer registrations in 6 files remain outside `useModalLayer` once #2285 reaches `rc`; the 50-file modal migration is otherwise complete.
- **Estimated savings:** ~10 lines (remaining modal migration in #2285; ~200 lines already realized)

### 9. Test Mock Factories - createMockSession (RESOLVED 2026-12-17)

- **Evidence:** SCAN-MOCKS.md, "createMockSession definitions"
- **RESOLVED 2026-12-17:** Checked on `rc` (`7fff1889d6`): 24 of the 27 local `createMockSession` definitions are thin wrappers that call the shared `src/__tests__/helpers/mockSession.ts` with file-specific defaults, and the other 3 build different types (`SessionInfo`, `SessionBroadcastData`): `src/__tests__/main/cue/cue-executor.test.ts`, `src/__tests__/main/cue/cue-test-helpers.ts`, `src/__tests__/main/web-server/services/broadcastService.test.ts`. No duplicate factory implementations remain.
- **KEEP:** Shared `src/__tests__/helpers/mockSession.ts`

### 10. Test Mock Factories - createMockTheme + mockTheme (RESOLVED 2026-12-17)

- **Evidence:** SCAN-MOCKS.md, "createMockTheme definitions" (31) + "mockTheme object definitions" (66)
- **RESOLVED 2026-12-17:** Checked on `rc` (`7fff1889d6`): 0 local `createMockTheme` definitions remain, and `MarketplaceModal/_fixtures.ts` already builds its theme with the shared `createMockTheme` from `src/__tests__/helpers/mockTheme.ts`.
- **KEEP:** Shared `src/__tests__/helpers/mockTheme.ts`

### 11. Test window.maestro Mock Setup (26 matches across 26 files; down from 117)

- **Evidence:** SCAN-MOCKS.md, "Test files with window.maestro mock setup"
- **Count (2026-12-14):** 26 `window.maestro =` setups across 26 test files remain outside `src/__tests__/setup.ts` (down from 42 in 2026-12-09 and 117 originally)
- **KEEP:** `src/__tests__/setup.ts` centralized mock
- **CONSOLIDATE:** Extend `setup.ts` to cover remaining namespaces, remove 42 local setups
- **Estimated savings:** ~630 lines (down from ~1,755 lines)

### 12. Formatter Duplication - formatDuration (RESOLVED 2026-08-12)

- **Evidence:** SCAN-FORMATTERS.md, "formatDuration / formatElapsed / formatTime definitions"
- **Count:** 22 local `formatDuration` definitions; 9 identical copies in UsageDashboard alone
- **NOTE (re-vetted 2026-03-28):** Count increased from 21 to 22 since original scan. New `formatDuration` added in `CueModal/cueModalUtils.ts:25` (Cue feature on rc).
- **NOTE (re-vetted 2026-04-01):** Count confirmed at 22. CueModal/cueModalUtils.ts:25 entry verified.
- **RESOLVED 2026-08-12:** Most call sites had already been converted to import
  aliases of the shared formatters. The rest were hand-rolled unit ladders, which
  is the part that mattered: they had drifted on ladder ceiling, zero-padding, and
  rounding. Consolidated onto one engine in `src/shared/duration.ts`
  (`humanizeDuration` plus presets), re-exported from `formatters.ts` so no import
  path broke. Every remaining ladder migrated: `ProcessMonitor/runtime.ts`,
  `PlaygroundPanel/utils/achievementTime.ts` (byte-identical twins),
  `RetryCountdownBanner.tsx`, `SessionDetailStatsPanel.tsx`,
  `AchievementShareButton.tsx`, three `formatYAxisDuration` copies in
  UsageDashboard, `conductorBadges.formatCumulativeTime`, `cli/commands/cue-schedule.ts`,
  `cli/commands/director-notes-history.ts`, `cli/services/agent-busy.ts`.
  Equivalence checked across ~16k boundary and random values per function.
- **KEEP:** `src/shared/duration.ts` (all humanized durations) and
  `src/shared/performance-metrics.ts` `formatDuration` (two-decimal profiling spans only)
- **STILL OPEN:** `conductorBadges.formatTimeRemaining` uses a 30-day month and appends
  " remaining"; `cli/output/formatter.ts formatDurationSeconds` uses an integer-seconds
  bracket. Both would change user-visible output if folded in.

### 13. SpecKit/OpenSpec Parallel Implementation (partially consolidated; IPC handlers and services unified)

- **Evidence:** SCAN-PATTERNS.md, "SpecKit vs OpenSpec"
- **Status (2026-12-14):**
  - **Managers (base extracted):** `src/main/spec-command-manager.ts` (`createSpecCommandManager`) provides the shared manager base; `speckit-manager.ts` and `openspec-manager.ts` wrap it with separate refresh logic.
  - **Settings panel (DONE via PR #2284, `0a0ea84b06`):** Consolidated onto `src/renderer/components/SpecCommandsPanel.tsx`; `SpecKitCommandsPanel.tsx` and `OpenSpecCommandsPanel.tsx` are thin config wrappers.
  - **IPC handlers and renderer services (DONE via `b1aaacade9`, superseding closed PR #2302):** `src/main/ipc/handlers/specCommandHandler.ts` and `src/renderer/services/specCommandService.ts` now exist on `51f5092cef` (with thin `speckit.ts` / `openspec.ts` entry files).
  - **EditingCommand (not a duplicate, checked 2026-12-15):** Down from 3 definitions to 2 (`src/renderer/components/AICommandsPanel.tsx:34` has `{ id, command, description, prompt }`; `src/renderer/components/SpecCommandsPanel.tsx:17` has `{ id, prompt }`). Different fields, so not duplicates.
- **KEEP:** `src/main/spec-command-manager.ts`, `src/main/ipc/handlers/specCommandHandler.ts`, `src/renderer/services/specCommandService.ts`, and `src/renderer/components/SpecCommandsPanel.tsx`
- **OPEN REMAINDER:** `speckit-manager.ts` / `openspec-manager.ts` refresh wrappers and `prompts/speckit/` / `prompts/openspec/`.

### 14. Duplicate Type/Interface Definitions (top offenders reduced; full 28-interface list not re-scanned)

- **Evidence:** SCAN-TYPES.md, all sections
- **Count (2026-12-14):** Not re-verified against the full 28-interface list on `51f5092cef`. Previously (2026-12-09): top offenders from the original scan are consolidated onto `shared/types.ts` and `import(...)` type aliases in `renderer/global.d.ts`: `AgentCapabilities` (1 canonical, was 6), `UsageStats` (2: `shared/types.ts` + `Partial<BaseUsageStats>` in `web/hooks/useWebSocket.ts`, was 6), `SessionInfo` (1 canonical, was 6 -> 3), `AgentConfigsData` (1 canonical in `main/stores/types.ts`, was 5). `AgentConfig` (was 5) has 1 canonical serializable definition (`shared/types.ts:982`) plus 2 intentional domain-specific types (`shared/maestro-lib/providers/definitions.ts:120` extends `BaseAgentConfig` with main-process CLI `argBuilder` fields; `main/stores/agent-configs-store-file.ts:24` is `Record<string, unknown>` for the stored JSON file). Full 28-interface list not re-scanned.
- **KEEP:** Canonical definitions in `shared/types.ts`, `shared/stats-types.ts`, or domain-specific files
- **CONSOLIDATE:** Any remaining duplicated interfaces from the un-scanned 28-interface list
- **Estimated savings:** ~100-150 lines remaining (down from ~370 lines)

### 41. fetch() Timeout Handling (6 hand-rolled implementations, 11 files with none) (RESOLVED 2026-08-18)

- **Evidence:** Grep-verified against rc `d10006926`. Not from a scan file; found while
  auditing the deferred `AbortSignal` finding from PR #1396.
- **Count:** 28 `fetch()` call sites in `src/main`. Three separate functions named
  `fetchWithTimeout` with three different signatures (`ipc/handlers/leaderboard.ts:209`,
  `cue/cue-telemetry.ts:464`, `bmad-manager.ts:151`), three more inline
  `AbortController` + `setTimeout` blocks (`checkin.ts`, `agents/detector.ts`,
  `agents/codex-usage-sampler.ts`), and 11 files whose fetches had no timeout at all.
- **Drift observed:** `codex-usage-sampler.ts` cleared its timer in both `catch` and
  `finally`; `bmad-manager.ts` used `AbortSignal.timeout` while the others used a manual
  controller; the two `fetchWithTimeout` copies disagreed on whether `options` was optional.
- **RESOLVED 2026-08-18:** Consolidated onto `src/main/utils/fetchWithTimeout.ts`. All six
  hand-rolled implementations removed and all 17 non-Symphony call sites migrated, each
  with a named per-domain budget constant. The shared helper composes a caller-supplied
  `signal` via `AbortSignal.any` instead of overwriting it (the old copies silently
  disabled caller cancellation) and aborts with a `TimeoutError` so a budget timeout is
  distinguishable from a user cancel. `bmad-manager.ts` keeps a thin local
  `fetchBmadResource()` wrapper for its Sentry reporting.
- **KEEP:** `src/main/utils/fetchWithTimeout.ts` only.
- **STILL OPEN:** The 12 Symphony fetch sites
  (`ipc/handlers/symphony/{discovery,sync,contributionStart,contributionFinish}.ts`,
  `services/symphony-runner.ts`) are excluded pending the #1369 decomposition merge, to
  avoid conflicting with that refactor. Migrating them is a mechanical follow-up.
- **Estimated savings:** ~60 lines, and removes an unbounded-hang class from 17 call sites

---

## P2 - Medium Impact

### 15. sessions.find Lookups (190 id lookups; 214 total calls)

- **Evidence:** SCAN-STATE.md, "sessions.find calls"
- **Count (2026-12-14):** 190 `sessions.find((...) => ...id === ...)` matches (214 total `sessions.find(` calls) in `src/renderer/` on `51f5092cef` (original April scan counted 71).
- **KEEP:** `sessionStore.ts` selectors: `getActiveSession` (line 320), `getSessionById` (line 331)
- **CONSOLIDATE:** Replace 71 inline finds with store selector usage. 8 wizard re-lookups are especially wasteful (re-finding `activeSession` that's already in scope)
- **Estimated savings:** ~100 lines

### 16. getSshRemoteById Re-definitions (RESOLVED)

- **Evidence:** SCAN-STATE.md, "getSshRemoteById - definitions"
- **Status:** Consolidated onto `src/main/stores/getters.ts:137` (`getSshRemoteById()`):
  - `git.ts` was already migrated prior to this cleanup.
  - `autorun.ts` and `marketplace.ts` now call the canonical getter directly (`marketplace.ts` preserves its `enabled` filter inline at its single call site).
  - `agentSessions.ts` intentionally keeps a thin wrapper over the canonical getter to preserve its `enabled` filter.
  - `agents.ts` intentionally keeps a thin wrapper over the canonical getter to preserve its "not found" warning.
- **KEEP:** `src/main/stores/getters.ts:137`

### 17. setTimeout Focus Pattern (22 files matching)

- **Evidence:** SCAN-HOOKS.md, "setTimeout Focus Pattern"
- **Count (2026-12-14):** 22 files match `setTimeout(.*focus(` in `src/renderer/` (down from 28 files in April); `useFocusAfterRender` now exists at `src/renderer/hooks/utils/useFocusAfterRender.ts`.
- **KEEP:** Create shared `useFocusAfterRender(ref, delay?)` hook
- **CONSOLIDATE:** Replace 45 inline setTimeout-focus patterns with the shared hook
- **Estimated savings:** ~90 lines

### 18. addEventListener/removeEventListener Boilerplate (82 files with addEventListener; not re-verified for pairs)

- **Evidence:** SCAN-HOOKS.md, "addEventListener/removeEventListener Pairs by File"
- **Count (2026-12-14):** 82 files in `src/renderer/` call `addEventListener(` (raw count includes non-paired and non-hook listeners; manual pair count not re-verified). `useEventListener` now exists at `src/renderer/hooks/utils/useEventListener.ts`.
- **KEEP:** Create or promote shared `useEventListener(target, event, handler)` hook
- **CONSOLIDATE:** Replace manual add/remove pairs in 63+ files
- **Estimated savings:** ~250 lines

### 19. Ghost Icon Button Pattern (GhostIconButton in 65 files; leftover inline copies not re-verified)

- **Evidence:** SCAN-COMPONENTS.md, "Ghost Icon Button Pattern Locations"
- **Count (2026-12-14):** `<GhostIconButton>` exists and is used in 65 files in `src/renderer/`. Leftover inline button count not re-verified.
- **KEEP:** Create shared `<GhostIconButton>` component in `renderer/components/ui/`
- **CONSOLIDATE:** Replace 100+ inline button patterns
- **Estimated savings:** ~300 lines

### 20. Spinner Instances (63 component files with animate-spin)

- **Evidence:** SCAN-COMPONENTS.md, "Spinner Instances"
- **Count (2026-12-14):** 63 files in `src/renderer/components/` contain `animate-spin` (includes `<Spinner>` internals and other spinners; raw `<Loader2>` count not re-verified). `<Spinner>` now exists in `src/renderer/components/ui/`.
- **KEEP:** Create shared `<Spinner size="sm|md|lg">` component in `renderer/components/ui/`
- **CONSOLIDATE:** Replace 95+ inline Loader2 usages
- **Estimated savings:** ~200 lines

### 21. console.log in Group Chat Router (RESOLVED 2026-12-14)

- **Evidence:** SCAN-MAIN.md, "console.log vs logger Usage by File"
- **RESOLVED 2026-12-14:** Verified on `51f5092cef`: 0 `console.log(` calls remain in `src/main/group-chat/` or `src/main/ipc/handlers/groupChat.ts` (last `console.log` removal in `group-chat-router.ts` seen in `262a795ffc`).
- **KEEP:** `main/utils/logger.ts` (structured logging)

### 22. formatElapsedTime Re-definitions (RESOLVED 2026-08-26)

- **Evidence:** SCAN-FORMATTERS.md, "formatElapsed / formatElapsedTime re-definitions"
- **Count:** 5 local `formatElapsedTime` definitions; canonical exists at `shared/formatters.ts:144`
- **KEEP:** `src/shared/duration.ts` (`formatElapsedTime`), re-exported from `src/shared/formatters.ts`
- **2026-08-26: RESOLVED.** Grep finds no local `function formatElapsedTime` outside `src/shared/duration.ts`. The listed modal/overlay copies are gone.
- **Estimated savings:** ~50 lines

### 23. formatTime/formatTimestamp (RESOLVED 2026-12-10)

- **Evidence:** SCAN-FORMATTERS.md, "formatTime / formatTimestamp re-definitions"
- **Count (April):** 15 local `formatTime`/`formatTimestamp` definitions with no canonical source
- **KEEP:** Canonical `formatTimestamp(timestamp, style)` in `src/shared/formatters.ts`. Relative "just now" / "Xm ago" is `formatRelativeTime`. Elapsed tickers belong in `src/shared/duration.ts`, not this finding.
- **RESOLVED 2026-12-10:** Canonical `formatTimestamp` exists and PRs #1445 (`ParticipantCard.tsx`, `HistoryEntryItem.tsx`) and #1446 (`ThinkingStatusPill.tsx`) merged. Of the 6 remaining items from the 2026-12-09 check:
  - Removed local wrappers/aliases (4): `src/renderer/utils/tabExport.ts` and `src/renderer/utils/groupChatExport.ts` now call `formatTimestamp(..., 'full')` directly; `src/renderer/components/HistoryDetailModal.tsx` (`'datetime'`) and `src/renderer/components/GroupChatHistoryPanel.tsx` (`'smart'`) inlined their one-line `formatTime` aliases.
  - Intentional formats/layouts not covered by `formatTimestamp` styles (`time`, `datetime`, `smart`, `full`) (5): `src/renderer/components/GroupChatMessages.tsx` (returns two-line JSX for non-today dates while reusing `formatTimestamp(..., 'time')`), `src/renderer/components/CueModal/BackupTab.tsx` (local `YYYY-MM-DD HH:mm` with year; `'datetime'` drops year and `'full'` is locale-dependent with seconds), `ParquetViewer/parquetFormat.ts` (ISO-ordered `YYYY-MM-DD HH:MM:SS[.mmm]`), `cli/commands/cue-policy.ts` (`toISOString()`), `cli/commands/steer-auto-run.ts` (includes seconds).
  - Not a timestamp: `AgentRunDashboard/dashboardHelpers.ts`
- **Estimated savings:** ~18 lines (realized from the 4 removed wrappers/aliases; remaining local helpers are intentional)

### 24. formatNumber Re-definitions (RESOLVED 2026-12-10)

- **Evidence:** SCAN-FORMATTERS.md, "formatNumber / formatSize / formatFileSize definitions"
- **Count (2026-12-09):** All 5 UsageDashboard copies (`AgentComparisonChart.tsx`, `AutoRunStats.tsx`, `LocationDistributionChart.tsx`, `SourceDistributionChart.tsx`, `SummaryCards.tsx`) and `symphony.ts:928` are gone. No local `formatNumber` remains.
- **RESOLVED 2026-12-10:** `src/main/ipc/handlers/symphony/lifecycle.ts` no longer has its own `formatNumber`. Its GitHub PR comment body formats token counts with `formatCount()`, so the grouping follows the user's locale.
- **KEEP:** `src/shared/formatters.ts:139` (`formatNumber`) and `src/shared/formatters.ts:158` (`formatCount`)
- **Estimated savings:** ~38 lines (realized)

### 25. Catch-Console.error Without Sentry (252 blocks, 118 files)

- **Evidence:** SCAN-PATTERNS.md, "try-catch with console.error only"
- **Count (2026-12-14):** 118 non-test files in `src/` contain `console.error(` (Sentry coverage per catch block not re-verified). Original April count: 252 catch blocks use `console.error` without `captureException`/`captureMessage`.
- **KEEP:** Sentry utilities at `main/utils/sentry.ts` and `renderer/components/ErrorBoundary.tsx`
- **CONSOLIDATE:** Audit 252 catch blocks; add `captureException` where errors are unexpected. Prioritize: 14 CLI files, 4 main process files, 40+ renderer component files, 24 renderer hook files, 14 renderer service/store/util files
- **Estimated savings:** Improved production error visibility, no line count change

### 26. Group Chat Spawn Boilerplate (RESOLVED 2026-12-14)

- **Evidence:** SCAN-PATTERNS.md, "Group chat spawn sites"
- **RESOLVED 2026-12-14:** Consolidated via `33f6968558` (`spawnGroupChatAgent`). Verified on `51f5092cef`: `processManager.spawn(` in `src/main/group-chat/` appears only inside `src/main/group-chat/spawnGroupChatAgent.ts:320`.
- **KEEP:** `src/main/group-chat/spawnGroupChatAgent.ts`

### 27. resolve() in Zustand Stores (RESOLVED 2026-12-17)

- **Evidence:** SCAN-PATTERNS.md, "resolve() definitions in stores"
- **RESOLVED 2026-12-17:** Extracted generic `resolve<T>()` to `src/renderer/stores/utils.ts` (with unit tests in `src/__tests__/renderer/stores/utils.test.ts`) and removed all 6 local copies from `batchStore.ts`, `composerInputStore.ts`, `fileExplorerStore.ts`, `groupChatStore.ts`, `sessionStore.ts`, and `uiStore.ts`.
- **KEEP:** `src/renderer/stores/utils.ts` (`resolve`)
- **Estimated savings:** ~24 lines (realized)

### 41. Inline "is the caret in a text field" Guards (RESOLVED 2026-12-16)

Numbered out of document order: this came from a targeted 2026-09-14 grep, not the original scan, and inserting it here keeps it under P2 without renumbering #28-40.

- **Evidence:** grep-verified 2026-12-16 against rc `63109fe0bf` (plus `231ac40a4e`) for `tagName === 'INPUT'` / `isContentEditable` across `src/renderer/`
- **RESOLVED 2026-12-16:** All 6 original redundant sites (`DocumentGraphView.tsx`, `useKeyboardNavigation.ts` x2, `AnnotatorCanvas.tsx`, `useMainKeyboardHandler.ts`, `useTextEditorUndo.ts`) were consolidated on `51f5092cef` (superseding closed PR #2313). The 2 redundant newer sites (`src/renderer/components/Crew/CrewUmlDiagram.tsx` and `src/renderer/components/OmpWorkbench/OmpBackgroundJobsModal.tsx`) now use `isTextInputTarget()` in `231ac40a4e` (also fixing missing `contentEditable` coverage in `OmpBackgroundJobsModal`).
- **KEEP:** `isTextInputTarget()` / `isTextEntryTarget()` in `renderer/utils/messageScrollNavigation.ts`; `isEditingTextTarget()` / `isEditingTextFocused()` in `renderer/utils/editableTarget.ts`. See [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md) for which to pick.
- **DO NOT TOUCH (5 sites that differ on purpose):**
  - `src/renderer/hooks/cue/usePipelineKeyboard.ts:86`, `src/renderer/components/GitDiffViewer.tsx:94`, `src/renderer/components/FilePreview/MediaViewer.tsx:564` (3 original sites).
  - `src/renderer/components/Crew/CrewModal.tsx:362`: Escape rung 2 blurs a specific focused filter `<input>` (matched by `boardFilterInputRef.current` or `aria-label` containing `'filter'`), not a generic text-entry guard.
  - `src/renderer/hooks/usePluginKeybindings.ts:107`: `isEditableTarget` also excludes `SELECT` (native select typeahead), which neither `isTextInputTarget()` nor `isEditingTextTarget()` checks.

### 42. Per-character Text Width Estimates (3 inline copies, 3 different constants)

Numbered out of document order for the same reason as #41: a targeted 2026-09-15 grep, kept under P2 without renumbering.

- **Evidence:** grep-verified 2026-12-14 on `51f5092cef` for `CHAR_WIDTH` / `charWidth` across `src/renderer/`
- **Status (2026-12-14):** `DocumentSelector.tsx` and `FilePreview.tsx` no longer match `CHAR_WIDTH`. One inline constant remains outside `mindMapLayouts.ts`: `src/renderer/components/Toc/tocWidth.ts:15` (`const CHAR_WIDTH = 7.5;`). `mindMapLayouts.ts:158` (`NODE_PILL_CHAR_WIDTH = 7`) stays DO NOT TOUCH.
- **KEEP:** `estimateLabelWidth()` / `widestLabelWidth()` in `renderer/utils/labelWidth.ts`, which take the font size and derive the advance from it.
- **DO NOT TOUCH:** `mindMapLayouts.ts` - `NODE_PILL_CHAR_WIDTH` is also read back by `MindMap.tsx:537` to decide where to TRUNCATE a label, so the sizing constant and the truncation constant must stay the same number. Converting it means moving both together.
- **Estimated savings:** ~20 lines; the value is that a font-size change stops silently clipping labels.

### 43. Two `ipcErrorMessage()` Implementations (main and rc each grew one)

Numbered out of document order like #41: found while back-merging main into rc on 2026-11-12.

- **Evidence:** `src/renderer/utils/ipcErrorMessage.ts` (rc, one argument, strips one wrapper) and `src/shared/serializeError.ts` (main, `fallback` argument, keeps the innermost of nested `: Error:` layers). After the merge, `FilePreview.tsx` and `useGroupChatHandlers.ts` import the shared one; every other caller imports the renderer one.
- **Why it matters:** the two disagree on input that is not an `Error` (`String(error)` vs. the fallback) and on a re-thrown handler error (`Failed to write file: Error: Unable to connect...` keeps its prefix in one and not the other), so the same failure reads differently in two surfaces.
- **KEEP:** the shared one in `src/shared/serializeError.ts`: it is a superset, and main already ships it.
- **CONSOLIDATE:** make `src/renderer/utils/ipcErrorMessage.ts` re-export it, check the renderer tests that pin the one-argument behaviour, then move the callers and delete the file. Update its index line in the same change (find it with `npm run -s utils:find`).
- **Estimated savings:** ~25 lines; the value is one error string per failure.

---

## P3 - Nice to Have

### 28. Duplicate Constants - AUTO_RUN_FOLDER_NAME (RESOLVED 2026-08-26)

- **Evidence:** SCAN-TYPES.md, "Duplicate Constant Definitions"
- **Count:** 3 identical definitions of `AUTO_RUN_FOLDER_NAME = PLAYBOOKS_DIR`
- **KEEP:** `PLAYBOOKS_DIR` from `shared/maestro-paths.ts:14` (already canonical)
- **2026-08-26: RESOLVED.** No `AUTO_RUN_FOLDER_NAME` constant remains. Call sites use `PLAYBOOKS_DIR`. Template placeholder `{{AUTO_RUN_FOLDER_NAME}}` in wizard prompts is a string token, not a duplicate constant.
- **Estimated savings:** ~6 lines

### 29. DEFAULT_CAPABILITIES Duplication (RESOLVED 2026-12-14)

- **Evidence:** SCAN-TYPES.md, "DEFAULT_CAPABILITIES"
- **RESOLVED 2026-12-14:** Verified on `51f5092cef` (consolidated in `ee122ba93f`): sole `AgentCapabilities` `DEFAULT_CAPABILITIES` definition is `src/shared/types.ts:254`; both `src/shared/maestro-lib/providers/capabilities.ts` and `src/renderer/hooks/agent/useAgentCapabilities.ts` import and re-export it. (`src/shared/ompWorkbench.ts:324` is a separate `HarnessWorkbenchCapabilities` constant.)
- **KEEP:** `src/shared/types.ts:254`

### 30. generateId/generateUUID (3 definitions; down from 7)

- **Evidence:** SCAN-FORMATTERS.md, "generateId / generateUUID definitions"
- **Count (2026-12-14):** Verified on `51f5092cef`: `src/shared/uuid.ts:10` (`generateUUID`, canonical), `src/renderer/utils/ids.ts:9` (`export const generateId = generateUUID` alias), and `src/shared/maestro-lib/stats/utils.ts:15` (`generateId`). The other 4 local copies listed originally are gone.
- **KEEP:** `src/shared/uuid.ts` (`generateUUID`) and `src/renderer/utils/ids.ts` (`generateId` alias)
- **REMOVE:** `src/shared/maestro-lib/stats/utils.ts:15` (if it can delegate to `generateUUID`)
- **Estimated savings:** ~10 lines

### 31. estimateTokens Duplication (RESOLVED 2026-12-14)

- **Evidence:** SCAN-FORMATTERS.md, "estimateTokens / estimateTokenCount definitions"
- **RESOLVED 2026-12-14:** Removed the `const estimateTokens = estimateTokensFromLogs` aliases in `MergeSessionModal.tsx` and `SendToAgentModal.tsx` (both now call `estimateTokensFromLogs` directly, matching `useMergeSession.ts` and `useSendToAgent.ts`). Kept `src/renderer/utils/tokenCounter.ts:137` (`export const estimateTokens = (text: string): number => estimateTokenCount(text)`) as the renderer's documented entry point in `SHARED-UTILS.md`, wrapping canonical `estimateTokenCount` from `src/shared/formatters.ts`. `src/renderer/utils/contextExtractor.ts` `estimateTokenCount(context)` takes a different input and stays.
- **KEEP:** `src/shared/formatters.ts` (`estimateTokenCount`, `estimateTokensFromLogs`) and `src/renderer/utils/tokenCounter.ts` (`estimateTokens` documented renderer entry point)
- **Estimated savings:** ~4 lines (realized in this PR; earlier duplicates already gone)

### 32. stripAnsi Duplication (RESOLVED 2026-12-10)

- **Evidence:** SCAN-FORMATTERS.md, "stripAnsi definitions"
- **RESOLVED 2026-12-10:** Removed the main-process `stripAnsi` wrapper. Migrated the 4 main-process callers (`claude-slash-command-probe.ts`, `model-discovery.ts`, `probeRemoteMaestroP.ts`, `ipc/handlers/agents.ts`) to import `stripAnsiCodes` directly from `src/shared/stringUtils.ts`. Kept `src/__tests__/main/utils/stripAnsi.test.ts`, which now tests `stripAnsiCodes` directly. The pass-through `stripAnsiCodes` mock in `src/__tests__/main/ipc/handlers/agents.test.ts` remains.
- **KEEP:** `src/shared/stringUtils.ts` (`stripAnsiCodes`)
- **Estimated savings:** ~30 lines (realized)

### 33. formatFileSize (RESOLVED 2026-12-14)

- **Evidence:** SCAN-FORMATTERS.md, "Local re-definitions of formatFileSize"
- **RESOLVED 2026-12-14:** Verified on `51f5092cef` (removed in `ef28449121`): 0 `formatFileSize`, `formatBytes`, or `formatDatabaseSize` definitions remain in `src/`. Canonical `formatSize()` in `src/shared/formatters.ts` handles zero and negative sizes directly.

### 34. createMockTab/createMockAITab (RESOLVED 2026-12-17)

- **Evidence:** SCAN-MOCKS.md, "createMockAITab / createMockTab definitions"
- **RESOLVED 2026-12-17:** Checked on `rc` (`7fff1889d6`): 11 of the 12 local `createMockTab` definitions wrap the shared `createMockAITab` from `src/__tests__/helpers/mockTab.ts` with file-specific defaults, and the 12th (`src/__tests__/main/web-server/services/broadcastService.test.ts`) builds `AITabData`. No duplicate factory implementations remain.
- **KEEP:** `src/__tests__/helpers/mockTab.ts`

### 35. Empty State Inline Patterns (26+ locations)

- **Evidence:** SCAN-COMPONENTS.md, "Empty State Pattern Locations"
- **Count (2026-12-14):** `EmptyStatePlaceholder` / `EmptyStateView` used in 14 files in `src/renderer/`. Leftover inline empty-state count not re-verified.
- **KEEP:** `renderer/components/EmptyStateView.tsx`
- **CONSOLIDATE:** Extend `EmptyStateView` to accept icon/message/action props, adopt across 26+ locations
- **Estimated savings:** ~150 lines

### 36. activeSession Re-derivation (14 files)

- **Evidence:** SCAN-HOOKS.md, "Files That Re-derive activeSession from Store"
- **Count (2026-12-14):** 14 files match `sessions.find.*activeSessionId` in `src/renderer/` (down from 28).
- **KEEP:** Store selector `getActiveSession` in `sessionStore.ts`
- **CONSOLIDATE:** Use `useSessionStore(selectActiveSession)` consistently
- **Estimated savings:** ~50 lines

### 37. Debounce/Throttle Inline Implementations (15+ files)

- **Evidence:** SCAN-HOOKS.md, "Debounce/Throttle Implementations by File"
- **Count (2026-12-14):** Not re-verified. Original April count: 15+ files implement debounce/throttle inline despite shared hooks existing (`useSessionDebounce`, `useThrottle`, `useDebouncedPersistence`).
- **KEEP:** Existing shared hooks in `renderer/hooks/utils/`
- **CONSOLIDATE:** Migrate 15+ inline implementations to use shared hooks
- **Estimated savings:** ~100 lines

### 38. Repeated CSS className Strings (1,704 repetitions in top 20)

- **Evidence:** SCAN-TYPES.md, "Top 20 Most-Duplicated CSS className Strings"; SCAN-COMPONENTS.md, "Most Repeated className Combinations"
- **Count (2026-12-14):** Not re-verified. Original April count: top 20 classNames repeated 1,704 times. Compound patterns like `"w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"` appear 23 times; `"block text-xs font-bold opacity-70 uppercase mb-2"` appears 20 times
- **KEEP:** Tailwind utility classes are normal, but compound patterns should be extracted
- **CONSOLIDATE:** Extract compound className strings (5+ tokens) into shared constants or components. Icon size classes (`w-4 h-4`, `w-3 h-3`, etc.) account for 1,062 occurrences but are standard Tailwind usage
- **Estimated savings:** ~100 lines for compound patterns only

### 39. Oversized Files (341 files over 800-line limit)

- **Evidence:** SCAN-OVERSIZED.md, "Source Files Over 800 Lines"
- **Count (2026-12-14):** 341 non-test `.ts`/`.tsx` files under `src/` (excluding every `__tests__/` directory and every `*.test.*` / `*.spec.*` file) exceed 800 lines on `51f5092cef` (up from 82 in April).
- **Action:** Decompose top offenders as part of dedup work (many contain the duplicated patterns listed above). Prioritize `App.tsx` (worst offender, growing), `SymphonyModal.tsx`, `useTabHandlers.ts`, `useInputProcessing.ts`
- **Estimated savings:** No direct line savings, but improved maintainability

### 40. Oversized Test Files (71 files over 2,000 lines)

- **Evidence:** SCAN-OVERSIZED.md, "Test Files Over 2000 Lines"
- **Count (2026-12-14):** 71 test `.ts`/`.tsx` files under `src/` (in any `__tests__/` directory or matching `*.test.*` / `*.spec.*`; 69 of them in `src/__tests__/`) exceed 2,000 lines on `51f5092cef` (up from 28 in April).
- **Action:** Split into focused test modules; shared mock consolidation (#9, #10, #11) will reduce many of these
- **Estimated savings:** Indirect via mock consolidation

---

## Summary

_Last validated: 2026-12-14 against origin/rc (51f5092cef). All 44 headings checked; findings that could not be re-verified by grep are noted inline._

**What improved (2026-04-01):**

- TabBar.tsx: FULLY RESOLVED (2839 -> 542 lines, split into 4 files)
- FilePreview.tsx: PARTIALLY RESOLVED (2662 -> 1320 lines, split into 5 files)
- SessionInfo type: reduced from 6 to 3 definitions (3 Cue pipeline defs removed)
- catch(error: any): reduced from 17 to 15 (2 migrated to unknown)
- Cross-boundary imports: 1 resolved (App.tsx estimateContextUsage)

**What regressed (2026-04-01):**

- App.tsx: grew from 3619 to 4034 lines (+415)
- `as any` casts: 108 -> 115 (+7)
- Test mock proliferation accelerating: mockTheme 66->119, window.maestro 64->117
- lucide-react redundant mocks: 51 -> 54
- Logger mocks: 128 -> 133
- 2000ms timeouts: 25 -> 32
- Port generation duplication: 5 -> 6 locations
- keydown listeners: 38 -> 43

| Priority  | Open   | Resolved | Estimated Lines Saved | Key Themes                                                                              |
| --------- | ------ | -------- | --------------------- | --------------------------------------------------------------------------------------- |
| P0        | 1      | 4        | ~40                   | Dead code removal (#1, #3, #4, #5 resolved; #2 not re-verified)                         |
| P1        | 6      | 4        | ~1,700                | State management (#7 reduced), #9/#10 resolved, #11 remains, #13 IPC/services done      |
| P2        | 8      | 8        | ~1,000                | #16, #21, #22, #23, #24, #26, #27, #41 resolved; #42/#43 and hooks/UI remain            |
| P3        | 7      | 6        | ~270                  | #28, #29, #31, #32, #33, #34 resolved; #30 down to 3, #35-#40 remain                    |
| **Total** | **22** | **22**   | **~3,010+**           | 44 headings total; #7, #9, #10, #27, #34 updated 2026-12-17 against `rc` (`7fff1889d6`) |

---

## Recommended Execution Order

1. **Delete remaining dead code (P0 #2)** - #1, #3, #4, and #5 are resolved (or intentional). Verify remaining #2 removals with `rtk tsc` after each batch.

2. **Consolidate remaining test mock setup (P1 #11)** - #9 (`createMockSession`), #10 (`mockTheme`), and #34 (`createMockTab`) are resolved (wrappers over shared `src/__tests__/helpers/` or different types). Remaining work is migrating 26 `window.maestro` (#11) setups to `src/__tests__/setup.ts`.

3. **Delete remaining formatter wrappers (P3 #30)** - #12 (`formatDuration`), #22 (`formatElapsedTime`), #23 (`formatTime`/`formatTimestamp`), #24 (`formatNumber`), #31 (`estimateTokens`), #32 (`stripAnsi`), and #33 (`formatFileSize`) are resolved. Remaining work is checking `src/shared/maestro-lib/stats/utils.ts` `generateId` (#30).

4. **Finish SpecKit/OpenSpec unification (P1 #13)** - `SpecCommandManager`, `SpecCommandsPanel.tsx` (#2284), `specCommandHandler.ts`, and `specCommandService.ts` (`b1aaacade9`) are done. Remaining work is the manager refresh wrappers and `prompts/speckit/` / `prompts/openspec/` (the 2 `EditingCommand` definitions are not duplicates, see #13).

5. **Fix remaining type duplication (P1 #14)** - Top offenders (`AgentCapabilities`, `SessionInfo`, `AgentConfigsData`, `UsageStats`, `AgentConfig`) are consolidated or intentional; audit remaining interfaces from the 28-interface list.

6. **Finish session update helpers (P1 #6, #7, P2 #15)** - `updateAiTab()`, `updateActiveAiTab()`, and `mapSessionTab()` exist in `src/renderer/stores/sessionStore.ts`; single-tab-by-id store writes have been migrated (#7). Replace `sessions.find` with `getSessionById`, eliminate `setSessions` prop-drilling (#6), and migrate remaining prop-drilled `setSessions` tab callers.

7. **Create shared UI components (P2 #19, #20, P3 #35)** - `<GhostIconButton>`, `<Spinner>`, and `<EmptyStatePlaceholder>` now exist. Remaining work is replacing leftover hand-rolled copies, not creating the primitives.

8. **Extract shared hooks (P2 #17, #18, P3 #36, #37)** - `useFocusAfterRender`, `useEventListener`, and debounce hooks now exist. Remaining work is migrating inline callers and `activeSession` derivations to selectors. Saves ~490 lines.

9. **Finish modal overlay layer migration (P1 #8)** - `useModalLayer` (#8) is down to 5 `registerLayer(` calls in 4 files on `51f5092cef`. #26 (`spawnGroupChatAgent.ts`) and #27 (`src/renderer/stores/utils.ts` `resolve()`) are resolved.
