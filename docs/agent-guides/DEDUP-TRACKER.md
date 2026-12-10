<!-- Verified 2026-12-09 against origin/rc (0a0ea84b06) -->

# Deduplication Tracker

Consolidated tracking of all duplicate/dead code in the Maestro codebase. Grep-verified counts from scan files.

<!-- doc-refs-ignore -->

> **Note:** This `agent-guides` branch does not include the underlying `SCAN-*.md` evidence files (they live on the companion `docs/codebase-dedup-guides` branch). The tracker below references them by name for cross-reference; counts here were grep-verified as of the "Refreshed" date at the top. To re-verify against current code, grep the patterns described in each finding.

**Status markers (as of 2026-12-09 verification against rc 0a0ea84b06):**

- This is a targeted refresh of P0, P1, and the formatter group (#12, #22-#24), not a full re-scan of P2/P3. P2/P3 findings that still quote April 2026 counts should be re-grepped before treating those numbers as current.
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
- **Count (2026-12-09):** 12 exports with 0 non-test external references across `settingsStore.ts` (8 of 17 exports, mostly types plus `getSettingsState`/`getSettingsActions` and 4 AutoRun/preview helpers) and `tabStore.ts` (4 of 5 exports, all types: `TerminalCloseReason`, `TabStoreState`, `TabStoreActions`, `TabStore`). Of the 31 named exports across the other 8 store files, 28 have been removed and 3 are now used (`selectModalOpen`, `selectConfig`, `selectIsAnySessionBusy`).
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

### 6. setSessions Prop-Drilling (520 matches, 101 files)

- **Evidence:** SCAN-STATE.md, "setSessions calls"; SCAN-BLOCKS.md, "setSessions Calls by File"
- **Count (2026-12-09):** 520 `setSessions` matches across 101 non-test files (up from 463 across 68+ files; includes direct store usage as well as prop-drilling sites)
- **KEEP:** `sessionStore.ts` definition and direct store usage
- **Consolidate:** Replace remaining prop-drilling with direct `useSessionStore()` access. Top offenders in original scan: `useTabHandlers.ts` (68), `useWizardHandlers.ts` (25), `App.tsx` (22), `useInputProcessing.ts` (18), `useFileTreeManagement.ts` (18), `useRemoteIntegration.ts` (17)
- **Estimated savings:** ~200 lines of prop-passing interfaces/boilerplate

### 7. Nested aiTabs.map/filter Duplication (161 matches, 74 files)

- **Evidence:** SCAN-BLOCKS.md, "Nested aiTabs.map Calls"
- **Count (2026-12-09):** 161 `aiTabs.map`/`aiTabs.filter` matches across 74 non-test files (up from 82 across 25 files)
- **KEEP:** `sessionStore.ts` as canonical location for session update helpers
- **Consolidate:** Migrate the remaining callers to `updateAiTab()` (already exported at `src/renderer/stores/sessionStore.ts:508`), and extract `updateActiveAiTab(sessionId, updater)` if still needed. Top offenders in original scan: `useWizardHandlers.ts` (12), `useInputProcessing.ts` (10), `useTabHandlers.ts` (8), `useAgentListeners.ts` (8), `useInterruptHandler.ts` (6), `useBatchedSessionUpdates.ts` (5)
- **Estimated savings:** ~400 lines of nested map boilerplate

### 8. Modal registerLayer/unregisterLayer Boilerplate (11 calls in 8 files on rc; 9 in 6 overlays after #2285)

- **Evidence:** SCAN-BLOCKS.md, "registerLayer/unregisterLayer by File"
- **Count (2026-12-09):** `useModalLayer` is now used in 79 non-test files (163 matches). On `rc`, 11 manual `registerLayer(` calls remain across 8 non-test files (excluding `useModalLayer.ts` and the JSDoc example in `LayerStackContext.tsx`): `DocumentGraphView.tsx` (4), `useFileTreeFilter.ts` (1), `FilePreview.tsx` (1), `LightboxModal.tsx` (1), `MemoryViewer.tsx` (1), `TerminalSearchBar.tsx` (1), `WorktreeConfigModal.tsx` (1), and `useOutputSearchLayer.ts` (1).
- **PR #2285 (merged into `main`, not yet on `rc`):** Migrates `WorktreeConfigModal.tsx` and `MemoryViewer.tsx` onto `useModalLayer`, leaving 9 manual `registerLayer(` calls in 6 files, all `type: 'overlay'`, which `useModalLayer` does not cover.
- **KEEP:** `renderer/hooks/ui/useModalLayer.ts` (existing hook for modal layers)
- **Consolidate:** Only the 9 overlay-specific layer registrations in 6 files remain outside `useModalLayer` once #2285 reaches `rc`; the 50-file modal migration is otherwise complete.
- **Estimated savings:** ~10 lines (remaining modal migration in #2285; ~200 lines already realized)

### 9. Test Mock Factories - createMockSession (28 remaining definitions; down from 66)

- **Evidence:** SCAN-MOCKS.md, "createMockSession definitions"
- **Count (2026-12-09):** 28 local `createMockSession` definitions across 28 test files remain outside `src/__tests__/helpers/mockSession.ts` (down from 66)
- **KEEP:** Shared `src/__tests__/helpers/mockSession.ts`
- **REMOVE:** Remaining 28 local definitions, replace with imports from shared helper
- **Estimated savings:** ~280 lines (down from ~660 lines)

### 10. Test Mock Factories - createMockTheme + mockTheme (2 remaining fixture definitions; down from 154)

- **Evidence:** SCAN-MOCKS.md, "createMockTheme definitions" (31) + "mockTheme object definitions" (66)
- **Count (2026-12-09):** 0 local `createMockTheme` definitions (was 35) and 2 local `mockTheme` definitions (`MarketplaceModal/_fixtures.ts`, `SymphonyModal/_fixtures.ts`) remain outside `src/__tests__/helpers/mockTheme.ts` (down from 154 total).
- **KEEP:** Shared `src/__tests__/helpers/mockTheme.ts`
- **REMOVE:** Remaining 2 fixture definitions, or import from shared helper
- **Estimated savings:** ~20 lines (down from ~500 lines)

### 11. Test window.maestro Mock Setup (42 instances across 24 files; down from 117)

- **Evidence:** SCAN-MOCKS.md, "Test files with window.maestro mock setup"
- **Count (2026-12-09):** 42 local `window.maestro` mock setups across 24 test files remain outside `src/__tests__/setup.ts` (down from 117)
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

### 13. SpecKit/OpenSpec Parallel Implementation (partially consolidated; ~1,794 lines total across manager/panel/IPC/service files)

- **Evidence:** SCAN-PATTERNS.md, "SpecKit vs OpenSpec"
- **Status (2026-12-09):**
  - **Managers (base extracted):** `src/main/spec-command-manager.ts` (316 lines, `createSpecCommandManager`) now provides the shared manager base; `speckit-manager.ts` (332, down from 530) and `openspec-manager.ts` (249, down from 471) wrap it with separate refresh logic.
  - **Settings panel (DONE via PR #2284, `0a0ea84b06`):** Consolidated onto `src/renderer/components/SpecCommandsPanel.tsx` (559 lines); `SpecKitCommandsPanel.tsx` (12) and `OpenSpecCommandsPanel.tsx` (12) are thin config wrappers (down from 424 + 426).
- **KEEP:** `src/main/spec-command-manager.ts` and `src/renderer/components/SpecCommandsPanel.tsx`
- **OPEN REMAINDER:** `speckit-manager.ts` / `openspec-manager.ts` refresh wrappers, `ipc/handlers/speckit.ts` (100) / `ipc/handlers/openspec.ts` (100), `services/speckit.ts` (57) / `services/openspec.ts` (57), `prompts/speckit/` / `prompts/openspec/`, and `EditingCommand` (still 3 definitions: `AICommandsPanel.tsx`, `BmadCommandsPanel.tsx`, `SpecCommandsPanel.tsx`).
- **Estimated savings:** ~300-400 lines remaining (down from ~1,100 lines)

### 14. Duplicate Type/Interface Definitions (top offenders reduced; full 28-interface list not re-scanned)

- **Evidence:** SCAN-TYPES.md, all sections
- **Count (2026-12-09):** Top offenders from the original scan are consolidated onto `shared/types.ts` and `import(...)` type aliases in `renderer/global.d.ts`: `AgentCapabilities` (1 canonical, was 6), `UsageStats` (2: `shared/types.ts` + `Partial<BaseUsageStats>` in `web/hooks/useWebSocket.ts`, was 6), `SessionInfo` (1 canonical, was 6 -> 3), `AgentConfigsData` (1 canonical in `main/stores/types.ts`, was 5). `AgentConfig` (was 5) has 1 canonical serializable definition (`shared/types.ts:982`) plus 2 intentional domain-specific types (`shared/maestro-lib/providers/definitions.ts:120` extends `BaseAgentConfig` with main-process CLI `argBuilder` fields; `main/stores/agent-configs-store-file.ts:24` is `Record<string, unknown>` for the stored JSON file). Full 28-interface list not re-scanned.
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

### 15. sessions.find Lookups (71 calls, should use store selectors)

- **Evidence:** SCAN-STATE.md, "sessions.find calls"
- **Count:** 71 `sessions.find(s => s.id === ...)` calls; `useTabHandlers.ts` alone has 13 identical `sessions.find` calls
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

### 17. setTimeout Focus Pattern (45 calls, 28 files)

- **Evidence:** SCAN-HOOKS.md, "setTimeout Focus Pattern"
- **Count:** 45 `setTimeout(() => ref.current?.focus(), N)` calls across 28 files, with varying delays (0ms, 50ms, 100ms)
- **KEEP:** Create shared `useFocusAfterRender(ref, delay?)` hook
- **CONSOLIDATE:** Replace 45 inline setTimeout-focus patterns with the shared hook
- **Estimated savings:** ~90 lines

### 18. addEventListener/removeEventListener Boilerplate (63+ files)

- **Evidence:** SCAN-HOOKS.md, "addEventListener/removeEventListener Pairs by File"
- **Count:** 63+ files with manual add/remove event listener pairs; top offenders: `activityBus.ts` (10), `MarketplaceModal.tsx` (10), `useMainKeyboardHandler.ts` (8), `SymphonyModal.tsx` (8), `App.tsx` (8)
- **KEEP:** Create or promote shared `useEventListener(target, event, handler)` hook
- **CONSOLIDATE:** Replace manual add/remove pairs in 63+ files
- **Estimated savings:** ~250 lines

### 19. Ghost Icon Button Pattern (100+ instances, 40+ files)

- **Evidence:** SCAN-COMPONENTS.md, "Ghost Icon Button Pattern Locations"
- **Count:** 39+ exact `p-1 rounded hover:bg-white/10 transition-colors` matches plus `p-1.5` variants and `opacity-0 group-hover:opacity-100` variants, totaling 100+ instances across 40+ files
- **KEEP:** Create shared `<GhostIconButton>` component in `renderer/components/ui/`
- **CONSOLIDATE:** Replace 100+ inline button patterns
- **Estimated savings:** ~300 lines

### 20. Spinner Instances (95+ instances, 43 files)

- **Evidence:** SCAN-COMPONENTS.md, "Spinner Instances"
- **Count:** 95+ `<Loader2 className="... animate-spin" />` instances across 43 files; top offenders: `SymphonyModal.tsx` (9), `AgentSessionsBrowser.tsx` (7), `DocumentGraphView.tsx` (5)
- **KEEP:** Create shared `<Spinner size="sm|md|lg">` component in `renderer/components/ui/`
- **CONSOLIDATE:** Replace 95+ inline Loader2 usages
- **Estimated savings:** ~200 lines

### 21. console.log in Group Chat Router (130 calls)

- **Evidence:** SCAN-MAIN.md, "console.log vs logger Usage by File"
- **Count:** 130 `console.log` calls in `main/group-chat/group-chat-router.ts` alone; 26 in `group-chat-agent.ts`; total raw console.log across codebase significantly higher than structured logger usage in these files
- **KEEP:** `main/utils/logger.ts` (structured logging)
- **CONSOLIDATE:** Replace 130+ console.log calls with logger.debug/info/warn/error in group chat files. Also address 14 in `useRemoteHandlers.ts`, 14 in `phaseGenerator.ts`, 11 in `graphDataBuilder.ts`, 11 in `groupChat.ts` IPC handler
- **Estimated savings:** Improved debuggability, no line count change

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
- **Count (2026-12-09):** All 5 UsageDashboard copies (`AgentComparisonChart.tsx`, `AutoRunStats.tsx`, `LocationDistributionChart.tsx`, `SourceDistributionChart.tsx`, `SummaryCards.tsx`) and `symphony.ts:928` are gone. 1 local `formatNumber` remains (`src/main/ipc/handlers/symphony/lifecycle.ts:83`), which uses `n.toLocaleString('en-US')`.
- **RESOLVED 2026-12-10:** Kept as intentional; `src/main/ipc/handlers/symphony/lifecycle.ts:83` formats token counts in a GitHub PR comment body (`gh pr comment ... --body`) where locale-invariant `en-US` grouping is required, whereas `formatCount()` uses the user's locale.
- **KEEP:** `src/shared/formatters.ts:138` (`formatNumber`) and `src/shared/formatters.ts:157` (`formatCount`)
- **Estimated savings:** 0 lines (remaining 1 is intentional; ~38 lines already realized)

### 25. Catch-Console.error Without Sentry (252 blocks, 118 files)

- **Evidence:** SCAN-PATTERNS.md, "try-catch with console.error only"
- **Count:** 252 catch blocks use `console.error` without `captureException`/`captureMessage`; 118 files have `console.error` but zero Sentry usage
- **KEEP:** Sentry utilities at `main/utils/sentry.ts` and `renderer/components/ErrorBoundary.tsx`
- **CONSOLIDATE:** Audit 252 catch blocks; add `captureException` where errors are unexpected. Prioritize: 14 CLI files, 4 main process files, 40+ renderer component files, 24 renderer hook files, 14 renderer service/store/util files
- **Estimated savings:** Improved production error visibility, no line count change

### 26. Group Chat Spawn Boilerplate (5 sites, ~150 lines each)

- **Evidence:** SCAN-PATTERNS.md, "Group chat spawn sites"
- **Count:** 5 `processManager.spawn` call sites in `main/group-chat/`, each repeating ~30 lines of SSH wrapping + Windows config
- **KEEP:** Create `spawnGroupChatAgent(config)` helper in `main/group-chat/`
- **CONSOLIDATE:** `group-chat-agent.ts:226`, `group-chat-router.ts:583`, `group-chat-router.ts:976`, `group-chat-router.ts:1352`, `group-chat-router.ts:1553`
- **Estimated savings:** ~120 lines

### 27. resolve() in Zustand Stores (5 identical copies)

- **Evidence:** SCAN-PATTERNS.md, "resolve() definitions in stores"
- **Count:** 1 confirmed `resolve<T>()` helper (was listed as 5, re-vetted 2026-04-01 - only `batchStore.ts:86` confirmed on rc)
- **KEEP:** Extract to `renderer/stores/utils.ts` if pattern is still used inline elsewhere
- **REMOVE:** Confirmed copy in `batchStore.ts:86`
- **Estimated savings:** ~8 lines (reduced from ~40)

### 41. Inline "is the caret in a text field" Guards (6 redundant, 3 legitimate)

Numbered out of document order: this came from a targeted 2026-09-14 grep, not the original scan, and inserting it here keeps it under P2 without renumbering #28-40.

- **Evidence:** grep-verified 2026-09-14 for `tagName === 'INPUT'` / `isContentEditable` across `src/renderer/`
- **Why it matters more than a formatter:** this guard decides whether a surface-level shortcut steals a keystroke from whatever the user is typing into. A copy that is missing a branch does not look like a shortcut conflict, it looks like the app randomly misbehaving, which is how the Files-tree Enter bug fixed in `116feec1a` presented.
- **KEEP:** `isTextInputTarget()` / `isTextEntryTarget()` in `renderer/utils/messageScrollNavigation.ts`; `isEditingTextTarget()` / `isEditingTextFocused()` in `renderer/utils/editableTarget.ts`. See [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md) for which to pick.
- **CONSOLIDATE (6 sites, all exactly equivalent to a canonical helper):** `DocumentGraphView.tsx:1618`, `useKeyboardNavigation.ts:392`, `useKeyboardNavigation.ts:604` (all three are `isTextInputTarget`); `AnnotatorCanvas.tsx:355`, `useMainKeyboardHandler.ts:120` (`isEditableTarget`), `useTextEditorUndo.ts:36` (`isTextField`) - those last three are byte-identical to `isEditingTextTarget`.
- **DO NOT TOUCH (3 sites that differ on purpose):** `usePipelineKeyboard.ts:85` also counts `SELECT` and deliberately only suppresses for inputs INSIDE the editor container, so the AI composer behind the Cue modal cannot eat its shortcuts. `GitDiffViewer.tsx:40` (`isFormControl`) also counts `BUTTON`, `SELECT`, and `A`, which is a different question (does this element own the key) than "is the caret in text". `MediaViewer.tsx:490` tests `INPUT` only, but its handler is scoped to the player container and the only inputs in that subtree are two `type="range"` sliders, so there is no textarea or contenteditable for it to miss.
- **Estimated savings:** ~35 lines, but the value is drift prevention rather than line count.

### 42. Per-character Text Width Estimates (3 inline copies, 3 different constants)

Numbered out of document order for the same reason as #41: a targeted 2026-09-15 grep, kept under P2 without renumbering.

- **Evidence:** grep-verified 2026-09-15 for `CHAR_WIDTH` / `charWidth` across `src/renderer/`
- **Why it matters:** each copy answers "how wide must this container be to show its longest label", and each picked its own px-per-character constant with no font size written down - `7.5` in `Wizard/shared/DocumentSelector.tsx:114`, `7.5` in `FilePreview/FilePreview.tsx:682`, `7` in `DocumentGraph/mindMapLayouts.ts:158`. A constant that does not name the font size it was tuned for silently stops matching when the surface's type scale changes, and the symptom is a clipped label rather than an error.
- **KEEP:** `estimateLabelWidth()` / `widestLabelWidth()` in `renderer/utils/labelWidth.ts`, which take the font size and derive the advance from it. `PipelineSelector` uses it.
- **CONSOLIDATE (2 sites):** `DocumentSelector.tsx:112-117` is the same computation exactly (widest filename -> dropdown width, clamped) and should pass its real `text-*` size. `FilePreview.tsx:678-693` is the same per-label loop plus a per-entry indent, so it needs either a per-label lead argument or to keep its loop and call `estimateLabelWidth` inside it.
- **DO NOT TOUCH:** `mindMapLayouts.ts` - `NODE_PILL_CHAR_WIDTH` is also read back by `MindMap.tsx:537` to decide where to TRUNCATE a label, so the sizing constant and the truncation constant must stay the same number. Converting it means moving both together.
- **Estimated savings:** ~20 lines; the value is that a font-size change stops silently clipping labels.

### 43. Two `ipcErrorMessage()` Implementations (main and rc each grew one)

Numbered out of document order like #41: found while back-merging main into rc on 2026-11-12.

- **Evidence:** `src/renderer/utils/ipcErrorMessage.ts` (rc, one argument, strips one wrapper) and `src/shared/serializeError.ts` (main, `fallback` argument, keeps the innermost of nested `: Error:` layers). After the merge, `FilePreview.tsx` and `useGroupChatHandlers.ts` import the shared one; every other caller imports the renderer one.
- **Why it matters:** the two disagree on input that is not an `Error` (`String(error)` vs. the fallback) and on a re-thrown handler error (`Failed to write file: Error: Unable to connect...` keeps its prefix in one and not the other), so the same failure reads differently in two surfaces.
- **KEEP:** the shared one in `src/shared/serializeError.ts`: it is a superset, and main already ships it.
- **CONSOLIDATE:** make `src/renderer/utils/ipcErrorMessage.ts` re-export it, check the renderer tests that pin the one-argument behaviour, then move the callers and delete the file. Update the CLAUDE.md index entry in the same change.
- **Estimated savings:** ~25 lines; the value is one error string per failure.

---

## P3 - Nice to Have

### 28. Duplicate Constants - AUTO_RUN_FOLDER_NAME (RESOLVED 2026-08-26)

- **Evidence:** SCAN-TYPES.md, "Duplicate Constant Definitions"
- **Count:** 3 identical definitions of `AUTO_RUN_FOLDER_NAME = PLAYBOOKS_DIR`
- **KEEP:** `PLAYBOOKS_DIR` from `shared/maestro-paths.ts:14` (already canonical)
- **2026-08-26: RESOLVED.** No `AUTO_RUN_FOLDER_NAME` constant remains. Call sites use `PLAYBOOKS_DIR`. Template placeholder `{{AUTO_RUN_FOLDER_NAME}}` in wizard prompts is a string token, not a duplicate constant.
- **Estimated savings:** ~6 lines

### 29. DEFAULT_CAPABILITIES Duplication (2 definitions)

- **Evidence:** SCAN-TYPES.md, "DEFAULT_CAPABILITIES"
- **Count:** 2 definitions: `main/agents/capabilities.ts:98` and `renderer/hooks/agent/useAgentCapabilities.ts:89`
- **KEEP:** `main/agents/capabilities.ts:98`
- **CONSOLIDATE:** Import from canonical source or share via preload
- **Estimated savings:** ~20 lines

### 30. generateId/generateUUID (7 definitions)

- **Evidence:** SCAN-FORMATTERS.md, "generateId / generateUUID definitions"
- **Count:** 7 definitions: canonical at `shared/uuid.ts:10` and `renderer/utils/ids.ts:2`; 4 more local copies
- **KEEP:** `shared/uuid.ts` as canonical
- **REMOVE:** `main/stats/utils.ts:29`, `useBatchedSessionUpdates.ts:99`, `useLayerStack.ts:35`, `useCommandHistory.ts:67`, `useOfflineQueue.ts:107`
- **Estimated savings:** ~30 lines

### 31. estimateTokens Duplication (4 redundant, 2 identical pairs)

- **Evidence:** SCAN-FORMATTERS.md, "estimateTokens / estimateTokenCount definitions"
- **Count:** 7 total definitions; canonical at `shared/formatters.ts:176` and `renderer/utils/tokenCounter.ts:55`; 2 identical pairs (`MergeSessionModal`/`SendToAgentModal` and `useMergeSession`/`useSendToAgent`)
- **KEEP:** `shared/formatters.ts:176` or `renderer/utils/tokenCounter.ts:55`
- **REMOVE:** 4 local copies plus reconcile the 2 canonical sources into 1
- **Estimated savings:** ~40 lines

### 32. stripAnsi Duplication (RESOLVED 2026-12-10)

- **Evidence:** SCAN-FORMATTERS.md, "stripAnsi definitions"
- **RESOLVED 2026-12-10:** Removed the main-process `stripAnsi` wrapper and its test file (all 12 cases already covered in `src/__tests__/shared/stringUtils.test.ts`). Migrated the 4 main-process callers (`claude-slash-command-probe.ts`, `model-discovery.ts`, `probeRemoteMaestroP.ts`, `ipc/handlers/agents.ts`) to import `stripAnsiCodes` directly from `src/shared/stringUtils.ts`, and dropped the pass-through mock in `agents.test.ts`.
- **KEEP:** `src/shared/stringUtils.ts` (`stripAnsiCodes`)
- **Estimated savings:** ~30 lines (realized)

### 33. formatFileSize (pending #2286, merged into main, not yet on rc)

- **Evidence:** SCAN-FORMATTERS.md, "Local re-definitions of formatFileSize"
- **Status:** Canonical `formatSize()` lives at `src/shared/formatters.ts:124`.
  - `FilePreview/filePreviewUtils.ts:416` (`formatFileSize`) and `renderer/utils/documentStats.ts:99` (`formatFileSize`) still exist on `rc` as thin wrappers that delegate to `formatSize()` with a non-positive/negative byte guard. PR #2286 (merged into `main` at `8ad204d859`, not yet on `rc`) moves that zero/negative guard into `formatSize()` and removes these last two wrappers.
  - `FileExplorerPanel/utils/pathHelpers.ts` (`formatBytes`) and `UsageDashboardModal/formatters.ts` (`formatDatabaseSize`) were removed and their callers (`FileExplorerPanel.tsx` and `UsageDashboardModal.tsx`) switched to `formatSize()`.

### 34. createMockTab/createMockAITab (12 definitions)

- **Evidence:** SCAN-MOCKS.md, "createMockAITab / createMockTab definitions"
- **Count:** 12 local definitions across test files
- **KEEP:** Create shared `src/__tests__/helpers/mockTab.ts`
- **REMOVE:** 12 local definitions
- **Estimated savings:** ~80 lines

### 35. Empty State Inline Patterns (26+ locations)

- **Evidence:** SCAN-COMPONENTS.md, "Empty State Pattern Locations"
- **Count:** 26+ distinct empty state locations; `EmptyStateView` component exists but is only used in `App.tsx:3340`
- **KEEP:** `renderer/components/EmptyStateView.tsx`
- **CONSOLIDATE:** Extend `EmptyStateView` to accept icon/message/action props, adopt across 26+ locations
- **Estimated savings:** ~150 lines

### 36. activeSession Re-derivation (28 files)

- **Evidence:** SCAN-HOOKS.md, "Files That Re-derive activeSession from Store"
- **Count:** 28 files re-derive `activeSession` from the store; some files do it 3 times internally
- **KEEP:** Store selector `getActiveSession` in `sessionStore.ts`
- **CONSOLIDATE:** Use `useSessionStore(selectActiveSession)` consistently
- **Estimated savings:** ~50 lines

### 37. Debounce/Throttle Inline Implementations (15+ files)

- **Evidence:** SCAN-HOOKS.md, "Debounce/Throttle Implementations by File"
- **Count:** 15+ files implement debounce/throttle inline despite shared hooks existing (`useSessionDebounce`, `useThrottle`, `useDebouncedPersistence`)
- **KEEP:** Existing shared hooks in `renderer/hooks/utils/`
- **CONSOLIDATE:** Migrate 15+ inline implementations to use shared hooks
- **Estimated savings:** ~100 lines

### 38. Repeated CSS className Strings (1,704 repetitions in top 20)

- **Evidence:** SCAN-TYPES.md, "Top 20 Most-Duplicated CSS className Strings"; SCAN-COMPONENTS.md, "Most Repeated className Combinations"
- **Count:** Top 20 classNames repeated 1,704 times. Compound patterns like `"w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"` appear 23 times; `"block text-xs font-bold opacity-70 uppercase mb-2"` appears 20 times
- **KEEP:** Tailwind utility classes are normal, but compound patterns should be extracted
- **CONSOLIDATE:** Extract compound className strings (5+ tokens) into shared constants or components. Icon size classes (`w-4 h-4`, `w-3 h-3`, etc.) account for 1,062 occurrences but are standard Tailwind usage
- **Estimated savings:** ~100 lines for compound patterns only

### 39. Oversized Files (82 files over 800-line limit)

- **Evidence:** SCAN-OVERSIZED.md, "Source Files Over 800 Lines"
- **Count:** 82 source files exceed 800 lines. `App.tsx` is 3,631 on `rc` as of 2026-08-27 (down from the April 4,034 peak). `TabBar.tsx` FULLY RESOLVED (split into `TabBar/` directory). `FilePreview/FilePreview.tsx` is 2,622 (the April "1,320 after split" figure did not hold). Also decomposed into directories on rc: `MainPanel/`, `AutoRun/`, `NewInstanceModal/`, `CueModal/`.
- **Action:** Decompose top offenders as part of dedup work (many contain the duplicated patterns listed above). Prioritize `App.tsx` (worst offender, growing), `SymphonyModal.tsx`, `useTabHandlers.ts`, `useInputProcessing.ts`
- **Estimated savings:** No direct line savings, but improved maintainability

### 40. Oversized Test Files (28 files over 2,000 lines)

- **Evidence:** SCAN-OVERSIZED.md, "Test Files Over 2000 Lines"
- **Count:** 28 test files exceed 2,000 lines; worst: `symphony.test.ts` (6,203), `useBatchProcessor.test.ts` (5,988), `TabBar.test.tsx` (5,752)
- **Action:** Split into focused test modules; shared mock consolidation (#9, #10, #11) will reduce many of these
- **Estimated savings:** Indirect via mock consolidation

---

## Summary

_Last validated: 2026-04-01 against origin/rc. All 40 findings re-verified. Changes since 2026-03-28 noted inline._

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

| Priority  | Open   | Resolved | Estimated Lines Saved | Key Themes                                                                                            |
| --------- | ------ | -------- | --------------------- | ----------------------------------------------------------------------------------------------------- |
| P0        | 1      | 4        | ~40                   | Dead code removal (#1, #3, #4, #5 resolved; #2 remaining)                                             |
| P1        | 8      | 2        | ~2,000                | State management patterns, remaining test mocks (#10 nearly done), #13/#14 partial                    |
| P2        | 12     | 4        | ~1,155                | UI components, logging, selectors, hooks, error handling (#16, #22, #23, #24 resolved)                |
| P3        | 11     | 2        | ~591                  | Constants (#28 resolved), minor formatters (#32 resolved; #33 pending #2286), CSS patterns, file size |
| **Total** | **32** | **12**   | **~3,786+**           | 44 headings total; P0, P1, and #22-#24 refreshed 2026-12-09; P2/P3 largely April 2026                 |

---

## Recommended Execution Order

1. **Delete remaining dead code (P0 #2)** - #1, #3, #4, and #5 are resolved (or intentional). Verify remaining #2 removals with `rtk tsc` after each batch.

2. **Consolidate remaining test mock factories (P1 #9, #10, #11, P3 #34)** - `src/__tests__/helpers/` now exists (`mockSession`, `mockTheme`, `mockTab`). `mockTheme` (#10) is down to 2 fixture files; remaining work is migrating the 28 `createMockSession` (#9) and 42 `window.maestro` (#11) setups.

3. **Delete remaining formatter wrappers (P3 #31, #33)** - #12 (`formatDuration`), #22 (`formatElapsedTime`), #23 (`formatTime`/`formatTimestamp`), #24 (`formatNumber`), and #32 (`stripAnsi`) are resolved; #33 (`formatFileSize`) is pending #2286 (merged into `main`, not yet on `rc`). Remaining work is consolidating `estimateTokenCount` (#31).

4. **Finish SpecKit/OpenSpec unification (P1 #13)** - `SpecCommandManager` (`src/main/spec-command-manager.ts`) and `SpecCommandsPanel.tsx` (#2284) are done. Remaining work is the IPC handlers, services, prompts, manager refresh wrappers, and `EditingCommand`. Saves ~300-400 lines.

5. **Fix remaining type duplication (P1 #14)** - Top offenders (`AgentCapabilities`, `SessionInfo`, `AgentConfigsData`, `UsageStats`, `AgentConfig`) are consolidated or intentional; audit remaining interfaces from the 28-interface list.

6. **Extract session update helpers (P1 #6, #7, P2 #15)** - Migrate remaining callers to `updateAiTab()` (`src/renderer/stores/sessionStore.ts:508`) and add `updateActiveAiTab()` if needed. Replace `sessions.find` with `getSessionById`. Eliminate `setSessions` prop-drilling. Saves ~700 lines.

7. **Create shared UI components (P2 #19, #20, P3 #35)** - `<GhostIconButton>`, `<Spinner>`, and `<EmptyStatePlaceholder>` now exist. Remaining work is replacing leftover hand-rolled copies, not creating the primitives.

8. **Extract shared hooks (P2 #17, #18, P3 #36, #37)** - `useFocusAfterRender`, `useEventListener`, and debounce hooks now exist. Remaining work is migrating inline callers and `activeSession` derivations to selectors. Saves ~490 lines.

9. **Consolidate group chat spawning and store `resolve()` (P2 #26, #27)** - `useModalLayer` (#8) migration is complete once #2285 (merged into `main`, not yet on `rc`) reaches `rc` (11 calls in 8 files on `rc`, leaving 9 `type: 'overlay'` calls in 6 files). `spawnGroupChatAgent.ts` now exists; finish any remaining P2 #26/#27 cleanup.
