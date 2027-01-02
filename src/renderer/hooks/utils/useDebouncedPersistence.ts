/**
 * useDebouncedPersistence.ts
 *
 * A hook that debounces session persistence to reduce disk writes.
 * During AI streaming, sessions can change 100+ times per second.
 * Ordinary changes are debounced for 2 seconds, with a maximum wait of five
 * debounce intervals. Queue changes flush on the next task so consumed entries
 * do not linger in peer clients while another agent is streaming.
 *
 * Persistence path (after PR-A 1.1):
 *  - During a successful initial load: capture the loaded sessions array as
 *    the diff baseline (`previouslyPersistedRef`).
 *  - Subsequent flushes: diff `sessionsRef.current` against that baseline
 *    using reference equality per session, then ship only the changed
 *    sessions plus the ids of any removed sessions via
 *    `sessions:setMany`. With Zustand's immutable update pattern, every
 *    mutated session gets a fresh object reference - so the diff catches
 *    every real change in O(N) without needing per-mutator dirty
 *    tracking.
 *  - `sessions:setAll` remains a fallback if the hook did not observe the
 *    initial load, such as after a development remount.
 *
 * Why diff in the hook rather than tracking dirty IDs in the store: the
 * 200+ existing `setSessions((prev) => prev.map(...))` call sites use
 * the functional updater form. Wrapping every site to record dirty IDs
 * would risk regressions; reference-diff captures the same information
 * in one place with no caller-side changes.
 *
 * Features:
 * - Configurable debounce delay (default 2 seconds)
 * - Flush-on-unmount to prevent data loss
 * - isPending state for UI feedback
 * - flushNow() for immediate persistence at critical moments
 * - After the first save, a scroll-only change never starts a save: the offset
 *   goes out with the next save, and is lost if the app closes first
 */

import { useEffect, useRef, useCallback, useState } from 'react';
import { flushSync } from 'react-dom';
import type { AITab, QueuedItem, Session } from '../../types';
import { unloadedFileTreeState } from '../../utils/fileExplorer';
import { isLimitError } from '../../../shared/types';
import {
	isEphemeralBrowserTab,
	sanitizeBrowserTabForPersistence,
} from '../../utils/browserTabPersistence';
import { isScrollOnlyChange } from '../../utils/scrollOnlyChange';
import { useSessionStore, mapSessionTab } from '../../stores/sessionStore';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { compactSessionToolOutputs } from '../../../shared/toolOutput';
import {
	foldParkedIntoOpenTabs,
	withRestingOrphans,
	withRestingTurnState,
} from '../../../shared/aiTabTurnState';
import {
	compactRemoteSessionPairForWire,
	trimPersistedTabLogs,
} from '../../../shared/deferredSessionContent';
import { closedTabHistoryContext, projectClosedTabHistory } from '../../../shared/closedTabHistory';
import { persistClientSessionView } from '../../utils/activeSessionPersistence';
import { isWebDesktop } from '../../utils/runtimeContext';
import {
	isBridgeTransportError,
	isBridgeTransportReady,
	isExpectedBridgeError,
	WEB_BRIDGE_STATE_EVENT,
} from '../../../shared/bridgeError';
import {
	buildSparseSessionDeltaPair,
	hasRemotePersistedDiff,
	isSparseRow,
	mergeSessionPersistenceChanges,
	samePersistedValue,
} from '../../../shared/sessionPersistenceMerge';
import { withHostWizardRows } from '../../utils/wizardMirror';
import { useEventListener } from './useEventListener';

/**
 * Thrown by `persistInternal` when the session registry was never read back
 * from disk. Matched by message in `persistSessions` so it is kept out of
 * Sentry - it is a user-environment condition (an unmounted sync folder, a
 * corrupt file), not a Maestro bug, and reporting it on every mutation for
 * the rest of the run would only be noise.
 */
export const SESSIONS_NOT_READ_MESSAGE =
	'sessions were never read from disk; refusing to persist an unverified tree';

// Maximum persisted file-preview content per tab. Preview tabs hold the full
// file in `content`, but the viewer only renders a truncated slice (see
// LARGE_FILE_PREVIEW_LIMIT) and re-reads from disk on activation. Persisting
// whole files is pure bloat: a single 500k-line .jsonl stored 363MB in one tab,
// ballooning sessions.json to 500MB+ and OOM-ing the main process on startup
// (it JSON.parses the whole file at boot). Tabs over this cap persist with
// content stripped and reload from disk when opened. Small files persist as-is
// so unsaved edit state survives a restart.
const MAX_PERSISTED_PREVIEW_CONTENT = 256 * 1024;

/** Bound the logs and reset the live state of an AI tab that is held outside `aiTabs`. */
const prepareParkedAiTab = (tab: AITab): AITab => ({
	...tab,
	logs: trimPersistedTabLogs(tab, tab.logs),
	state: 'idle',
	thinkingStartTime: undefined,
	agentError: undefined,
	wizardState: undefined,
});

/**
 * Prepare a session for persistence by:
 * 1. Filtering out tabs with active wizard state (incomplete wizards should not persist)
 * 2. Truncating logs in each AI tab to MAX_PERSISTED_SESSION_LOGS entries (tool
 *    and thinking rows go first, see trimPersistedLogs), retaining document chat
 *    history in full
 * 3. Resetting runtime-only state (busy state, thinking time, etc.)
 * 4. Excluding runtime-only fields (closedTabHistory, agentError, etc.)
 * 5. Reducing the closed-tab stack (`unifiedClosedTabHistory`) to its stored
 *    form via `projectClosedTabHistory()`: pointers, not transcripts
 * 6. Keeping a closed tab only while the execution queue still holds a message for it
 *
 * Exception: a limit pause (a token/API/credit/rate limit the agent can resume
 * from) is deliberately persisted - `state: 'error'`, `agentError`,
 * `agentErrorPaused`, `agentErrorTabId`, and the paused tab's `agentError`. This
 * is what lets Auto-Resume On Limit survive an app restart: on a cold start the
 * coordinator re-finds the paused session and resumes the agent conversation
 * (via the agent's native `--resume`) once its provider window reopens. Every
 * OTHER error stays stripped - a stale auth/crash error must not survive a
 * restart. Note: the in-memory Auto Run / goal-run ORCHESTRATION loop is NOT
 * persisted; only the agent session and its `executionQueue` resume.
 *
 * This ensures sessions don't get stuck in busy state after app restart,
 * since underlying processes are gone after restart.
 *
 * Incomplete wizard tabs are discarded because:
 * - They represent temporary wizard sessions that haven't completed
 * - Completed wizards have their wizardState cleared and tab converted to regular sessions
 * - Restoring incomplete wizard state would leave the user in a broken state
 *
 * This is a local copy to avoid circular imports in session persistence logic.
 */
export const prepareSessionForPersistence = (live: Session): Session => {
	const session = foldParkedIntoOpenTabs(live);
	// Filter out tabs with active wizard state - incomplete wizards should not persist
	// When a wizard completes, wizardState is cleared (set to undefined) and the tab
	// becomes a regular session that should persist.
	//
	// Note: aiTabs may be missing or empty (edge case - shouldn't happen
	// after migration). We don't early-return for that case anymore: the
	// shared sanitization below (terminal/browser tab cleanup, runtime-field
	// stripping, SSH state reset) must still run regardless of aiTabs
	// presence so a stuck busy state can't survive a restart.
	const sourceTabs = session.aiTabs ?? [];
	const nonWizardTabs = sourceTabs.filter((tab) => !tab.wizardState?.isActive);

	// A limit pause is the one error state we persist so Auto-Resume On Limit can
	// re-attach after an app restart (see the block comment above). All other
	// error state stays stripped below.
	const isLimitPause =
		!!session.agentError && session.agentErrorPaused === true && isLimitError(session.agentError);

	// "All tabs were wizard tabs" fallback - only fires when there were
	// originally tabs but every one was a wizard. For truly-empty input
	// (aiTabs missing or already empty) we keep aiTabs empty rather than
	// invent a synthetic tab the caller never had.
	let tabsToProcess: Session['aiTabs'];
	if (nonWizardTabs.length > 0) {
		tabsToProcess = nonWizardTabs;
	} else if (sourceTabs.length > 0) {
		tabsToProcess = [
			{
				id: sourceTabs[0].id, // Keep the first tab's ID for consistency
				agentSessionId: null,
				name: null,
				starred: false,
				logs: [],
				inputValue: '',
				stagedImages: [],
				createdAt: Date.now(),
				state: 'idle' as const,
			},
		];
	} else {
		tabsToProcess = [];
	}

	// Document chat history is read directly from this saved transcript on reopen.
	// Keep it in full; the ordinary tab log budget must not discard its earlier turns.
	// Reset runtime state in every tab.
	const truncatedTabs = tabsToProcess.map((tab) => ({
		// Reset runtime-only tab state - processes don't survive app restart
		...withRestingTurnState(tab),
		logs: trimPersistedTabLogs(tab, tab.logs),
		// Keep the paused tab's limit-pause error so it round-trips a restart;
		// every other tab error is transient and stripped. Gate on the paused tab
		// id so a stale limit error on a non-paused tab can't revive error UI.
		agentError:
			isLimitPause &&
			tab.id === session.agentErrorTabId &&
			tab.agentError &&
			isLimitError(tab.agentError)
				? tab.agentError
				: undefined,
		// Clear wizard state entirely from persistence (even inactive wizard state)
		wizardState: undefined,
	}));

	// Return session without runtime-only fields

	const {
		closedTabHistory: _closedTabHistory,
		unifiedClosedTabHistory: liveClosedTabHistory,
		orphanedThinkingTabs,
		agentError: _agentError,
		agentErrorPaused: _agentErrorPaused,
		agentErrorTabId: _agentErrorTabId,
		sshConnectionFailed: _sshConnectionFailed,
		filePreviewHistory: _filePreviewHistory,
		...sessionWithoutRuntimeFields
	} = session;

	// Ensure activeTabId points to a valid tab (it might have been a wizard tab that got filtered)
	const activeTabExists = truncatedTabs.some((tab) => tab.id === session.activeTabId);
	const newActiveTabId = activeTabExists ? session.activeTabId : truncatedTabs[0]?.id;

	// Strip terminal tab runtime state - PTY processes don't survive app restart
	const cleanedTerminalTabs = (session.terminalTabs || []).map(
		({ ptyInitialized: _ptyInitialized, ...tab }) => ({
			...tab,
			pid: 0,
			state: 'idle' as const,
			exitCode: undefined,
		})
	);

	// Validate activeTerminalTabId against the cleaned terminal tabs list
	const activeTerminalTabExists = cleanedTerminalTabs.some(
		(tab) => tab.id === session.activeTerminalTabId
	);
	const newActiveTerminalTabId = activeTerminalTabExists
		? session.activeTerminalTabId
		: (cleanedTerminalTabs[0]?.id ?? null);
	// Ephemeral (incognito) tabs never reach disk: their in-memory partition is
	// gone after restart, so persisting the tab would resurrect it with no state.
	const cleanedBrowserTabs = (session.browserTabs || [])
		.filter((tab) => !isEphemeralBrowserTab(tab))
		.map((tab) => sanitizeBrowserTabForPersistence(tab, session.id));
	const activeBrowserTabExists = cleanedBrowserTabs.some(
		(tab) => tab.id === session.activeBrowserTabId
	);
	const newActiveBrowserTabId = activeBrowserTabExists ? session.activeBrowserTabId : null;

	// Strip oversized file-preview content and transient reload flags. Preview
	// tabs hold the full file in `content`, which the viewer truncates at render
	// time and re-reads from disk on activation, so persisting megabytes of file
	// bytes is pure bloat (a 363MB .jsonl OOM'd startup). Transient `isLoading`,
	// `loadRequestId`, and `loadError` must never survive a restart, or an
	// evicted tab caught mid-reload would reopen stuck in loading forever.
	// Snoozed file tabs preserve unsaved `editContent` without prompting on
	// snooze, so callers can opt into keeping `editContent` while still dropping
	// oversized cached `content`.
	const sanitizeFileTabForPersistence = <T extends Session['filePreviewTabs'][number]>(
		tab: T,
		options?: { preserveEditContent?: boolean }
	): T => {
		const isOversized = Boolean(tab.content && tab.content.length > MAX_PERSISTED_PREVIEW_CONTENT);
		const hasTransientLoadState =
			tab.isLoading !== undefined || tab.loadRequestId !== undefined || tab.loadError !== undefined;
		if (!isOversized && !hasTransientLoadState) return tab;
		const {
			isLoading: _isLoading,
			loadRequestId: _loadRequestId,
			loadError: _loadError,
			...cleanTab
		} = tab;
		if (!isOversized) return cleanTab as T;
		const keepDraft = options?.preserveEditContent === true && cleanTab.editContent !== undefined;
		return {
			...cleanTab,
			content: '',
			...(keepDraft ? {} : { editContent: undefined }),
			...(cleanTab.path ? { contentEvicted: true } : {}),
		} as T;
	};
	const cleanedFilePreviewTabs = (session.filePreviewTabs || []).map((tab) =>
		sanitizeFileTabForPersistence(tab)
	);

	// Snoozed tabs each hold a full conversation and DO persist (a snooze has to
	// survive a quit), so they get the same log budget and runtime-state reset as
	// live tabs - otherwise a pile of snoozes reintroduces the session-file bloat
	// the aiTabs truncation above exists to prevent.
	// Snoozed file tabs (standalone or inside a snoozed group) strip transient
	// loading/error state and oversized cached file bytes while keeping unsaved
	// `editContent` intact.
	const cleanedSnoozedTabs = (session.snoozedTabs || []).map((entry) => {
		if (entry.type === 'file') {
			const cleanTab = sanitizeFileTabForPersistence(entry.tab, { preserveEditContent: true });
			return cleanTab === entry.tab ? entry : { ...entry, tab: cleanTab };
		}
		if (entry.type === 'group') {
			let changed = false;
			const cleanedMembers = entry.members.map((member) => {
				if (member.type !== 'file') return member;
				const cleanTab = sanitizeFileTabForPersistence(member.tab, { preserveEditContent: true });
				if (cleanTab === member.tab) return member;
				changed = true;
				return { ...member, tab: cleanTab };
			});
			return changed ? { ...entry, members: cleanedMembers } : entry;
		}
		if (entry.type !== 'ai') return entry;
		return { ...entry, tab: prepareParkedAiTab(entry.tab) };
	});

	// The closed-tab stack persists as pointers (see src/shared/closedTabHistory.ts):
	// main applies the same projection at load and at every write, so the stored
	// stack always equals what this produces and the three-way merge can accept
	// the next change. An empty stack stays off disk. A web-desktop client keeps
	// its own runtime-only stack and never writes the host's.
	const storedClosedTabs = isWebDesktop()
		? undefined
		: projectClosedTabHistory<Session['unifiedClosedTabHistory'][number]>(
				liveClosedTabHistory,
				closedTabHistoryContext(session)
			);

	// The queue persists, so a closed tab it still points at has to persist too.
	// Without it a restart strands the message on a tab id nothing can resolve:
	// it shows under no tab, and dispatch sends it to whichever tab is active.
	const queuedOrphans = (
		withRestingOrphans({
			orphanedThinkingTabs,
			executionQueue: session.executionQueue,
		}).orphanedThinkingTabs ?? []
	).map(prepareParkedAiTab);

	const prepared = {
		...sessionWithoutRuntimeFields,
		...(storedClosedTabs ? { unifiedClosedTabHistory: storedClosedTabs } : {}),
		aiTabs: truncatedTabs,
		activeTabId: newActiveTabId,
		executionQueue: sessionWithoutRuntimeFields.executionQueue || [],
		snoozedTabs: cleanedSnoozedTabs,
		...(queuedOrphans.length > 0 && { orphanedThinkingTabs: queuedOrphans }),
		filePreviewTabs: cleanedFilePreviewTabs,
		// Reset terminal tab runtime state
		terminalTabs: cleanedTerminalTabs,
		activeTerminalTabId: newActiveTerminalTabId,
		browserTabs: cleanedBrowserTabs,
		activeBrowserTabId: newActiveBrowserTabId,
		// Reset runtime-only session state - processes don't survive app restart.
		// A limit pause is the exception: keep it in 'error' so Auto-Resume can
		// re-find it on restart (see the block comment above).
		state: isLimitPause ? 'error' : 'idle',
		// Restore the limit-pause fields stripped by the destructuring above so
		// they round-trip to disk. Only set on a limit pause; otherwise they stay
		// undefined (stripped).
		...(isLimitPause
			? {
					agentError: session.agentError,
					agentErrorPaused: true,
					agentErrorTabId: session.agentErrorTabId,
				}
			: {}),
		busySource: undefined,
		thinkingStartTime: undefined,
		currentCycleTokens: undefined,
		currentCycleBytes: undefined,
		statusMessage: undefined,
		// Clear runtime SSH state - these are populated from process:ssh-remote event after each spawn
		// They represent the state of the LAST spawn, not configuration. On app restart,
		// they'll be repopulated based on sessionSshRemoteConfig when the agent next spawns.
		// Persisting them could cause stale SSH state to leak across restarts.
		sshRemote: undefined,
		sshRemoteId: undefined,
		remoteCwd: undefined,
		// Don't persist the file tree or anything describing its scan. The tree is
		// ephemeral cache data (100K+ file trees ballooned sessions.json to 300MB+)
		// and re-scans on activation. A scan marker such as `fileTreeLoadedCap`
		// persisted beside the stripped tree made the auto-loader treat the empty
		// tree as already loaded, so the Files panel stayed empty after a restart.
		...unloadedFileTreeState(),
		// Don't persist file preview history - stores full file content that can be
		// re-read from disk on demand. Another major contributor to session file bloat.
		filePreviewHistory: undefined,
		filePreviewHistoryIndex: undefined,
		// Type assertion: this function deliberately strips runtime-only and cache
		// fields from Session for persistence. The resulting object is a valid
		// persisted session but missing non-persisted fields.
	} as unknown as Session;
	return compactSessionToolOutputs(prepared).session;
};

// WeakMap caches keyed by immutable Session object identity (separate maps for
// desktop vs web-desktop because `prepareSessionForPersistence` projects
// `unifiedClosedTabHistory` differently). Unchanged baselines hit in O(1)
// without re-running log trimming or tool-output compaction.
const desktopPreparedSessionCache = new WeakMap<Session, Session>();
const webPreparedSessionCache = new WeakMap<Session, Session>();

function getPreparedSession(session: Session): Session {
	const cache = isWebDesktop() ? webPreparedSessionCache : desktopPreparedSessionCache;
	const cached = cache.get(session);
	if (cached) return cached;
	const prepared = prepareSessionForPersistence(session);
	cache.set(session, prepared);
	return prepared;
}

// WeakMap cache of fileTree-stripped copies keyed by immutable Session identity
// so repeated baseline snapshots reuse the exact same stripped object reference.
const strippedSessionCache = new WeakMap<Session, Session>();

/**
 * Strip heavy non-persisted file-tree caches before storing a session in
 * `previouslyPersistedRef` or `peerBaselinesRef` so persistence baselines never
 * pin evicted 100K-node `fileTree` arrays in RAM. Returns the original reference
 * untouched when no heavy file-tree fields are populated (zero allocation), and
 * reuses the same stripped copy for the same immutable session reference.
 */
function stripHeavyFileTreeFields(session: Session): Session {
	if (
		(!session.fileTree || session.fileTree.length === 0) &&
		session.fileTreeStats === undefined &&
		session.fileTreeLoadingProgress === undefined
	) {
		return session;
	}
	const cached = strippedSessionCache.get(session);
	if (cached) return cached;
	const stripped: Session = {
		...session,
		fileTree: [],
		fileTreeStats: undefined,
		fileTreeLoadingProgress: undefined,
	};
	strippedSessionCache.set(session, stripped);
	// Share any cached prepared projection with the stripped baseline copy so
	// `getPreparedSession(stripped)` remains an O(1) cache hit.
	const desktopCached = desktopPreparedSessionCache.get(session);
	if (desktopCached) desktopPreparedSessionCache.set(stripped, desktopCached);
	const webCached = webPreparedSessionCache.get(session);
	if (webCached) webPreparedSessionCache.set(stripped, webCached);
	return stripped;
}

export interface UseDebouncedPersistenceReturn {
	/** True if there are pending changes that haven't been persisted yet */
	isPending: boolean;
	/**
	 * Force immediate persistence of pending changes.
	 *
	 * Optionally pass the freshest sessions array. Callers that fire flushNow
	 * synchronously right after a store mutation (e.g. a modal's onSave) run
	 * BEFORE React has re-rendered, so the hook's internal `sessions` ref and
	 * `isPending` flag are both still stale - the no-arg path would flush old
	 * data or nothing at all. Passing the post-mutation sessions snapshot lets
	 * the flush persist the just-made change without waiting for the debounce.
	 *
	 * Resolves once the write is done with `true` when the change reached disk
	 * (or nothing was pending) and `false` when the write failed or could not run
	 * (`isPending` stays set for retry). Callers that must answer only after the
	 * change is durable, like `maestro-cli tab reopen` or thread archiving, await
	 * and check this boolean.
	 */
	flushNow: (latestSessions?: Session[]) => Promise<boolean>;
}

/** Default debounce delay in milliseconds */
export const DEFAULT_DEBOUNCE_DELAY = 2000;
export const SESSION_PERSISTENCE_BASELINE_EVENT = 'maestro:session-persistence-baseline';
export const SESSION_PERSISTENCE_DEHYDRATE_EVENT = 'maestro:session-persistence-dehydrate';
export const SESSION_PERSISTENCE_BASELINE_SWAP_EVENT = 'maestro:session-persistence-baseline-swap';
const SESSION_PERSISTENCE_REBASE_EVENT = 'maestro:session-persistence-rebase';

export interface SessionPersistenceDehydrateDetail {
	candidates: Map<Session, Session>;
	accepted: Map<Session, Session>;
}

export interface SessionPersistenceBaselineSwapDetail {
	mode: 'dehydrate' | 'hydrate' | 'peer-sync';
	candidates?: Map<Session, Session>;
	accepted?: Map<Session, Session>;
	removedSessions?: ReadonlySet<Session>;
	hydratedTabId?: string | null;
	hydratedCommands?: boolean;
}

/** Pairwise persistence diff that short-circuits on reference equality and first mismatch. */
function sessionsDifferForPersistence(current: Session[], baseline: Session[]): boolean {
	if (current === baseline) return false;
	if (current.length !== baseline.length) return true;
	for (let i = 0; i < current.length; i++) {
		const a = current[i];
		const b = baseline[i];
		if (a === b) continue;
		if (!samePersistedValue(getPreparedSession(a), getPreparedSession(b))) {
			return true;
		}
	}
	return false;
}

/** Reconcile unsent persistence intent with host state before restoring the view. */
export function rebasePendingSessionChanges(hostSessions: Session[]): Session[] {
	const detail = { sessions: hostSessions };
	window.dispatchEvent(new CustomEvent(SESSION_PERSISTENCE_REBASE_EVENT, { detail }));
	return detail.sessions;
}

export interface SessionPersistenceBaseline {
	sessions: Session[];
	recovered?: boolean;
}

type QueueRemovalIntent = { item: QueuedItem };
type QueueRemovalObservations = Map<string, Map<string, QueueRemovalIntent>>;

/** Use only queue IDs this client actually removed, without rebasing unrelated edits. */
function withObservedQueueRemovals(
	baseline: Session,
	outgoing: Session,
	removals: ReadonlyMap<string, QueueRemovalIntent> | undefined
): Session {
	if (!removals?.size) return baseline;
	const queue = new Map((baseline.executionQueue ?? []).map((item) => [item.id, item]));
	const present = new Set((outgoing.executionQueue ?? []).map((item) => item.id));
	for (const [itemId, removal] of removals) {
		if (!present.has(itemId)) queue.set(itemId, removal.item);
	}
	return { ...baseline, executionQueue: [...queue.values()] };
}

/**
 * Diff two sessions arrays by reference identity per element.
 *
 * Returns the subset of `curr` whose session reference differs from the
 * matching id in `prev` (these are the sessions that need to be shipped),
 * plus the ids of any sessions that existed in `prev` but not in `curr`
 * (tombstones).
 *
 * Reference equality works because mutators always create new session
 * objects via spread (`{ ...session, ...updates }`) - that's the React/Zustand
 * paradigm and the same constraint that React.memo relies on.
 */
function diffSessions(
	prev: Session[],
	curr: Session[],
	cleanOriginals?: WeakMap<Session, Session>
): { dirty: Session[]; tombstones: string[] } {
	const prevById = new Map<string, Session>();
	for (const session of prev) prevById.set(session.id, session);

	const dirty: Session[] = [];
	const currIds = new Set<string>();
	for (const session of curr) {
		currIds.add(session.id);
		const prevSession = prevById.get(session.id);
		if (!prevSession || (prevSession !== session && cleanOriginals?.get(session) !== prevSession)) {
			dirty.push(session);
		}
	}

	const tombstones: string[] = [];
	for (const id of prevById.keys()) {
		if (!currIds.has(id)) tombstones.push(id);
	}

	return { dirty, tombstones };
}

/**
 * Hook that debounces session persistence to reduce disk writes.
 *
 * PERF: Owns its own `useSessionStore.subscribe` so App does not need a
 * reactive `sessions` subscription. Streaming updates reset the debounce
 * timer via the subscription without re-rendering App on every flush
 * (`isPending` only flips false→true once per dirty streak).
 *
 * @param initialLoadComplete - Ref indicating if initial load is done (prevents persisting on mount)
 * @param delay - Debounce delay in milliseconds (default 2000)
 * @returns Object with isPending state and flushNow function
 */
export function useDebouncedPersistence(
	initialLoadComplete: React.MutableRefObject<boolean>,
	delay: number = DEFAULT_DEBOUNCE_DELAY
): UseDebouncedPersistenceReturn {
	const [isPending, setIsPending] = useState(false);
	const mountedRef = useRef(true);
	// streaming tick after the first dirty mark (would re-render App).
	const isPendingRef = useRef(false);

	// Store the latest sessions in a ref for access in flush callbacks
	const sessionsRef = useRef<Session[]>(useSessionStore.getState().sessions);

	// Store the timer ID for cleanup
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Streaming must not defer durability forever. Queue changes bring this
	// deadline forward to the next task; ordinary changes get at most 5 delays.
	const persistenceDeadlineRef = useRef<number | null>(null);

	// Track if flush is in progress to prevent double-flushing
	const flushingRef = useRef(false);
	// A forced membership save must not disappear behind an older in-flight write.
	const flushRequestedRef = useRef(false);
	// Callers of a flush that was folded into the rerun above: they resolve when
	// that rerun has written, not when the older in-flight write lands.
	const rerunWaitersRef = useRef<Array<(saved: boolean) => void>>([]);

	// The last save failed, so real changes wait for any store write to retry them.
	const saveFailedRef = useRef(false);

	// Snapshot of the sessions array as it existed at the previous flush.
	// Captured from the successful initial load. If this hook did not observe
	// that load, the first flush establishes the baseline instead.
	// The first observed startup flush makes restored repairs durable, then every
	// later flush ships only the changed subset via setMany.
	const previouslyPersistedRef = useRef<Session[] | null>(null);
	// Maps a live store Session (which may hold a large fileTree) to its
	// fileTree-stripped baseline copy in `previouslyPersistedRef`. Because this
	// is a WeakMap, evicted fileTrees are GC-eligible the moment the store drops
	// the old Session reference, while unchanged live sessions still match in O(1).
	const cleanOriginalsRef = useRef(new WeakMap<Session, Session>());
	const getOrStripBaselineSession = useCallback((session: Session): Session => {
		const existing = cleanOriginalsRef.current.get(session);
		if (existing) return existing;
		const clean = stripHeavyFileTreeFields(session);
		if (clean !== session) {
			cleanOriginalsRef.current.set(session, clean);
		}
		return clean;
	}, []);
	const captureBaselineSnapshot = useCallback(
		(sessions: Session[]): Session[] => {
			let changed = false;
			const stripped = sessions.map((session) => {
				const clean = getOrStripBaselineSession(session);
				if (clean !== session) {
					changed = true;
				}
				return clean;
			});
			return changed ? stripped : sessions;
		},
		[getOrStripBaselineSession]
	);
	// If loading finished before the subscription mounted, retain that tree only
	// long enough to express a first-flush deletion through setMany. Initialize
	// lazily once so re-renders never re-run captureBaselineSnapshot.
	const mountedSessionsInitializedRef = useRef(false);
	const mountedSessionsRef = useRef<Session[] | null>(null);
	if (!mountedSessionsInitializedRef.current) {
		mountedSessionsInitializedRef.current = true;
		if (useSessionStore.getState().sessionsReadOk) {
			mountedSessionsRef.current = captureBaselineSnapshot(sessionsRef.current);
		}
	}
	// Restoring a session repairs its in-memory shape. Those repaired objects are
	// not durable yet, so the first incremental flush must include the whole tree.
	const startupBaselineNeedsFullFlushRef = useRef(false);
	// A peer can introduce an already-durable agent after our startup snapshot.
	// Retain its wire snapshot until our first successful save; restoration must
	// not turn that host-owned row into a client-created row without a baseline.
	const peerBaselinesRef = useRef(new Map<string, Session>());
	// Capture the incarnation actually removed from this client's visible queue.
	// Its saved snapshot can lag behind a peer recovery while a save is in flight.
	const queueRemovalsRef = useRef<QueueRemovalObservations>(new Map());
	// Unknown submissions are discarded on reconnect; only later removal intents
	// may be rebased. Keep the exact intent identities sent by that attempt.
	const submittedQueueRemovalsRef = useRef<QueueRemovalObservations | null>(null);
	const recoveryGenerationRef = useRef(0);
	// A submitted write may have reached the host even if its reply was lost.
	// Recovery must discard that attempted diff and retain only later local edits.
	const attemptedSessionsRef = useRef<Session[] | null>(null);
	const uncertainBaselineRef = useRef<Session[] | null>(null);

	/**
	 * Run one persistence pass. Throws on failure so callers can decide
	 * whether to clear the pending flag - without that, a transient ENOSPC
	 * would silently mark dirty sessions as persisted AND clear isPending,
	 * leaving beforeunload with no signal to attempt one more retry before
	 * the window closes.
	 *
	 * - With a startup baseline: the first flush ships the restored tree so
	 *   startup repairs become durable, then later flushes ship only the changed
	 *   subset via setMany. Baseline advances ONLY if the IPC resolves truthy.
	 * - Without a baseline: uses explicit tombstones when a mounted session was
	 *   removed, otherwise falls back to setAll. Captures the current tree ONLY
	 *   if the IPC resolves truthy.
	 * - On rejection or `ok === false`: leave previouslyPersistedRef
	 *   untouched (so the next diff retries the still-dirty sessions) and
	 *   throw - caller decides whether to surface and how to handle.
	 *
	 * Sync callers (unmount, beforeunload) wrap the returned Promise in a
	 * .catch - those contexts can't propagate the throw anyway, but they
	 * still need to log so the failure is visible.
	 */
	const persistInternal = useCallback(async (): Promise<void> => {
		// Never write a tree we never read. sessions:getAll answers [] both for
		// a new install and for a registry it could not read (the store lives
		// under the configurable sync path, and a cloud folder that has not
		// mounted yet is exactly that), and the restoration hook sets the
		// in-memory tree to [] on failure. Every flush path funnels through
		// here - the debounce timer, flushNow, unmount, beforeunload - which is
		// the point: `initialLoadComplete` is set in a `finally`, so it is true
		// even when the read failed, and flushNow with a snapshot skips it
		// entirely. This is the one gate they all share.
		if (!useSessionStore.getState().sessionsReadOk) {
			throw new Error(SESSIONS_NOT_READ_MESSAGE);
		}
		const recoveryGeneration = recoveryGenerationRef.current;
		const current = sessionsRef.current;
		const peerBaselines = peerBaselinesRef.current;
		// A peer save that lands while this write is in flight is not in `current`,
		// so its baseline must outlive this write.
		const peerBaselinesAtStart = new Map(peerBaselines);
		const releaseSavedPeerBaselines = (saved: Session[], savedFrom: Session[]) => {
			const savedById = new Map(saved.map((session) => [session.id, session]));
			const fromById = new Map(savedFrom.map((session) => [session.id, session]));
			for (const session of current) {
				const retained = peerBaselines.get(session.id);
				if (retained === peerBaselinesAtStart.get(session.id)) {
					peerBaselines.delete(session.id);
					continue;
				}
				// That peer save was folded into the baseline from before this write.
				// Apply what this write saved on top of it, as the host did, or an edit
				// that undoes this one diffs as unchanged and is never written.
				const savedSession = savedById.get(session.id);
				const savedBaseline = fromById.get(session.id);
				if (retained && savedSession && savedBaseline)
					peerBaselines.set(
						session.id,
						structuredClone(
							mergeSessionPersistenceChanges(
								savedSession,
								retained,
								savedBaseline,
								isWebDesktop(),
								false
							)
						)
					);
			}
		};
		const queueRemovals = new Map(
			[...queueRemovalsRef.current].map(([id, items]) => [id, new Map(items)])
		);
		submittedQueueRemovalsRef.current = queueRemovals;
		const forgetSavedQueueRemovals = () => {
			for (const [id, items] of queueRemovals) {
				const pending = queueRemovalsRef.current.get(id);
				for (const [itemId, item] of items) {
					if (pending?.get(itemId) === item) pending.delete(itemId);
				}
				if (pending?.size === 0) queueRemovalsRef.current.delete(id);
			}
		};
		const observedBaselines = (previous: Session[] | null, toPersist: Session[]): Session[] => {
			const sessionsById = new Map(toPersist.map((session) => [session.id, session]));
			const ids = new Set(sessionsById.keys());
			const byId = new Map(
				(previous ?? [])
					.filter((session) => ids.has(session.id))
					.map((session) => [session.id, getPreparedSession(session)])
			);
			for (const [id, snapshot] of peerBaselines) {
				if (ids.has(id)) byId.set(id, snapshot);
			}
			for (const [id, items] of queueRemovals) {
				const baseline = byId.get(id);
				const outgoing = sessionsById.get(id);
				if (baseline && outgoing)
					byId.set(id, withObservedQueueRemovals(baseline, outgoing, items));
			}
			return [...byId.values()];
		};
		if (previouslyPersistedRef.current === null) {
			const sessionsForPersistence = current.map(getPreparedSession);
			const tombstones = mountedSessionsRef.current
				? diffSessions(mountedSessionsRef.current, current, cleanOriginalsRef.current).tombstones
				: [];
			const startupBaselines = observedBaselines(mountedSessionsRef.current, current);
			const ok =
				tombstones.length > 0
					? await window.maestro.sessions.setMany(
							sessionsForPersistence,
							tombstones,
							startupBaselines
						)
					: await window.maestro.sessions.setAll(sessionsForPersistence, startupBaselines);
			if (recoveryGeneration !== recoveryGenerationRef.current) return;
			if (ok === false) {
				throw new Error('Session persistence returned false (recoverable disk error)');
			}
			previouslyPersistedRef.current = captureBaselineSnapshot(current);
			releaseSavedPeerBaselines(sessionsForPersistence, startupBaselines);
			forgetSavedQueueRemovals();
			startupBaselineNeedsFullFlushRef.current = false;
			return;
		}
		const { dirty, tombstones } = diffSessions(
			previouslyPersistedRef.current,
			current,
			cleanOriginalsRef.current
		);
		const sessionsToPersist = startupBaselineNeedsFullFlushRef.current ? current : dirty;
		if (sessionsToPersist.length === 0 && tombstones.length === 0) {
			// Nothing changed - safe to advance the baseline (it would be
			// identical anyway).
			previouslyPersistedRef.current = captureBaselineSnapshot(current);
			startupBaselineNeedsFullFlushRef.current = false;
			return;
		}
		const baselines = observedBaselines(previouslyPersistedRef.current, sessionsToPersist);
		const observedById = new Map(baselines.map((session) => [session.id, session]));
		const dirtyForPersistence = sessionsToPersist.map((session) =>
			withHostWizardRows(getPreparedSession(session), session, observedById.get(session.id))
		);
		let wireUpdates = dirtyForPersistence;
		let wireBaselines = baselines;
		if (isWebDesktop()) {
			const baselineById = new Map(baselines.map((session) => [session.id, session]));
			wireUpdates = [];
			wireBaselines = [];
			for (const session of dirtyForPersistence) {
				const compacted = compactRemoteSessionPairForWire(
					session as unknown as Parameters<typeof compactRemoteSessionPairForWire>[0],
					baselineById.get(session.id) as unknown as Parameters<
						typeof compactRemoteSessionPairForWire
					>[1]
				);
				if (compacted.baseline && !startupBaselineNeedsFullFlushRef.current) {
					// Skip sessions whose host-persisted fields are identical to their observed baseline
					// (for example when only client-local view fields or non-persisted runtime state changed).
					if (!hasRemotePersistedDiff(compacted.incoming, compacted.baseline)) {
						continue;
					}
					const sparse = buildSparseSessionDeltaPair(compacted.incoming, compacted.baseline);
					if (!sparse) continue;
					const update = sparse.update as unknown as Record<string, unknown>;
					const baseline = sparse.baseline as unknown as Record<string, unknown>;
					const deferred = session.deferredContent;
					if (deferred) {
						const emittedTabIdsWithLogs = new Set<string>();
						const collectEmittedTabs = (tabs: unknown) => {
							if (!Array.isArray(tabs)) return;
							for (const tab of tabs) {
								if (!tab || typeof tab !== 'object') continue;
								const record = tab as Record<string, unknown>;
								if (typeof record.id === 'string' && (!isSparseRow(record) || 'logs' in record)) {
									emittedTabIdsWithLogs.add(record.id);
								}
							}
						};
						collectEmittedTabs(update.aiTabs);
						if (Array.isArray(update.snoozedTabs)) {
							for (const entry of update.snoozedTabs) {
								if (!entry || typeof entry !== 'object') continue;
								const rec = entry as Record<string, unknown>;
								if (rec.type === 'ai' && rec.tab && typeof rec.tab === 'object') {
									const tabRec = rec.tab as Record<string, unknown>;
									if (typeof tabRec.id === 'string' && (!isSparseRow(rec) || 'logs' in tabRec)) {
										emittedTabIdsWithLogs.add(tabRec.id);
									}
								} else if (rec.type === 'group' && Array.isArray(rec.members)) {
									for (const member of rec.members) {
										if (
											member &&
											typeof member === 'object' &&
											(member as Record<string, unknown>).type === 'ai'
										) {
											const tabRec = (member as Record<string, unknown>).tab as
												| Record<string, unknown>
												| undefined;
											if (tabRec && typeof tabRec.id === 'string' && 'logs' in tabRec) {
												emittedTabIdsWithLogs.add(tabRec.id);
											}
										}
									}
								}
							}
						}
						const neededTabIds = (deferred.tabIds ?? []).filter((id) =>
							emittedTabIdsWithLogs.has(id)
						);
						const needsCommands =
							deferred.commands === true &&
							('aiLogs' in update ||
								'aiLogs' in baseline ||
								'shellLogs' in update ||
								'shellLogs' in baseline ||
								'agentCommands' in update ||
								'agentCommands' in baseline ||
								'aiCommandHistory' in update ||
								'aiCommandHistory' in baseline);
						if (neededTabIds.length > 0 || needsCommands) {
							update.deferredContent = {
								tabIds: neededTabIds,
								...(needsCommands ? { commands: true as const } : {}),
								...(deferred.ownerUnavailable ? { ownerUnavailable: true as const } : {}),
							};
						}
					}
					wireUpdates.push(update as unknown as Session);
					wireBaselines.push(baseline as unknown as Session);
				} else {
					wireUpdates.push(compacted.incoming as unknown as Session);
					if (compacted.baseline) {
						wireBaselines.push(compacted.baseline as unknown as Session);
					}
				}
			}
			if (wireUpdates.length === 0 && tombstones.length === 0) {
				previouslyPersistedRef.current = captureBaselineSnapshot(current);
				releaseSavedPeerBaselines(dirtyForPersistence, baselines);
				forgetSavedQueueRemovals();
				startupBaselineNeedsFullFlushRef.current = false;
				return;
			}
		} else if (!startupBaselineNeedsFullFlushRef.current) {
			const baselineById = new Map(baselines.map((session) => [session.id, session]));
			wireUpdates = [];
			wireBaselines = [];
			for (const session of dirtyForPersistence) {
				const baseline = baselineById.get(session.id);
				if (!baseline) {
					// Brand-new session without a prior baseline: ship the full prepared object.
					wireUpdates.push(session);
					continue;
				}
				const sparse = buildSparseSessionDeltaPair(session, baseline);
				if (!sparse) {
					// Runtime-only or non-persisted mutation (e.g. fileTree scan, busy indicator):
					// nothing persisted changed, so omit from desktop IPC.
					continue;
				}
				wireUpdates.push(sparse.update);
				wireBaselines.push(sparse.baseline);
			}
			if (wireUpdates.length === 0 && tombstones.length === 0) {
				previouslyPersistedRef.current = captureBaselineSnapshot(current);
				releaseSavedPeerBaselines(dirtyForPersistence, baselines);
				forgetSavedQueueRemovals();
				startupBaselineNeedsFullFlushRef.current = false;
				return;
			}
		}
		const ok = await window.maestro.sessions.setMany(wireUpdates, tombstones, wireBaselines);
		if (recoveryGeneration !== recoveryGenerationRef.current) return;
		if (ok === false) {
			throw new Error('sessions:setMany returned false (recoverable disk error)');
		}
		previouslyPersistedRef.current = captureBaselineSnapshot(current);
		releaseSavedPeerBaselines(dirtyForPersistence, baselines);
		forgetSavedQueueRemovals();
		startupBaselineNeedsFullFlushRef.current = false;
	}, [captureBaselineSnapshot]);

	/**
	 * Wrapper invoked by the debounce timer and flushNow. Awaits
	 * persistInternal and ONLY clears `isPending` when the persist
	 * actually succeeded and no real change arrived while it ran -
	 * otherwise the beforeunload listener (which gates its sync flush on
	 * `isPending`) would never get the chance to retry.
	 *
	 * Failures are logged + reported to Sentry but not rethrown to the
	 * timer callback - there's no caller above that could meaningfully
	 * handle it, and an unhandled rejection here would just produce noise.
	 */
	const persistSessions = useCallback(async (): Promise<boolean> => {
		// Reconnect is control flow. Keep the dirty streak without producing a
		// rejected invoke for every background flush; connected retries it below.
		if (!isBridgeTransportReady() || uncertainBaselineRef.current) return false;
		if (flushingRef.current) {
			flushRequestedRef.current = true;
			return new Promise<boolean>((resolve) => rerunWaitersRef.current.push(resolve));
		}

		flushingRef.current = true;
		const snapshot = sessionsRef.current;
		const recoveryGeneration = recoveryGenerationRef.current;
		attemptedSessionsRef.current = snapshot;
		let saved = false;
		try {
			await persistInternal();
			if (recoveryGeneration !== recoveryGenerationRef.current) return false;
			saved = true;
			saveFailedRef.current = false;
			uncertainBaselineRef.current = null;
			// A scroll made while this save ran starts no save of its own.
			if (isScrollOnlyChange(snapshot, sessionsRef.current) && !flushRequestedRef.current) {
				isPendingRef.current = false;
				if (mountedRef.current) setIsPending(false);
			}
		} catch (err) {
			if (recoveryGeneration !== recoveryGenerationRef.current) return false;
			saveFailedRef.current = true;
			const uncertain = isBridgeTransportError(err)
				? err.submission === 'unknown'
				: err instanceof Error && err.message.startsWith('Submission uncertainty:');
			if (uncertain) uncertainBaselineRef.current = snapshot;
			if (mountedRef.current) setIsPending(true);
			if (uncertain || isExpectedBridgeError(err)) return false;
			logger.warn('[Persistence] flush failed; pending changes retained for retry', undefined, err);
			// persistInternal throws a "recoverable disk error" only when the main
			// process deliberately returned false from setAll/setMany (e.g. a
			// transient ENOSPC) - it throws purely to preserve `isPending` for the
			// retry below. That's an expected, user-environment condition, not a
			// Maestro bug, so keep it out of Sentry. Genuine flush failures (real
			// exceptions) still report. (MAESTRO-QF)
			const message = err instanceof Error ? err.message : String(err);
			if (!message.includes('recoverable disk error') && message !== SESSIONS_NOT_READ_MESSAGE) {
				captureException(err instanceof Error ? err : new Error(String(err)), {
					extra: { operation: 'useDebouncedPersistence.persistSessions' },
				});
			}
			// The dirty streak survives. Reconnect, the next mutation, or
			// beforeunload can retry once the bridge is ready.
		} finally {
			if (attemptedSessionsRef.current === snapshot) attemptedSessionsRef.current = null;
			if (!uncertainBaselineRef.current && recoveryGeneration === recoveryGenerationRef.current)
				submittedQueueRemovalsRef.current = null;
			flushingRef.current = false;
			if (pendingBaselineSwapsRef.current.length > 0) {
				const queuedSwaps = pendingBaselineSwapsRef.current.splice(0);
				for (const swap of queuedSwaps) {
					applyBaselineSwapRef.current?.(swap);
				}
			}
			const waiters = rerunWaitersRef.current;
			rerunWaitersRef.current = [];
			if (flushRequestedRef.current) {
				flushRequestedRef.current = false;
				void persistSessions().then((rerunSaved) => {
					waiters.forEach((resolve) => resolve(rerunSaved));
				});
			} else {
				waiters.forEach((resolve) => resolve(saved));
			}
		}
		return saved;
	}, [persistInternal]);

	/**
	 * Force immediate persistence of pending changes.
	 * Use this for critical moments like:
	 * - Session deletion/rename
	 * - App quit/visibility change
	 * - Tab switching
	 */
	const flushNow = useCallback(
		(latestSessions?: Session[]) => {
			// Clear any pending timer
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
				persistenceDeadlineRef.current = null;
			}

			// When the caller hands us the post-mutation snapshot, seed the ref
			// with it and flush unconditionally. The render-synced `isPending`
			// flag can't be trusted here: flushNow is called synchronously from
			// the mutating event handler, before React re-renders, so a change
			// just written to the store reads as "not pending" yet. persistInternal
			// diffs against the baseline, so a no-op flush is harmless.
			if (latestSessions) {
				sessionsRef.current = latestSessions;
				isPendingRef.current = true;
				if (!isBridgeTransportReady() || uncertainBaselineRef.current) setIsPending(true);
				return persistSessions();
			}

			// No snapshot: only flush if there are known pending changes.
			if (isPendingRef.current) {
				return persistSessions();
			}
			return Promise.resolve(true);
		},
		[persistSessions]
	);

	useEventListener(SESSION_PERSISTENCE_REBASE_EVENT, (event) => {
		if (!isPendingRef.current && !attemptedSessionsRef.current) return;
		const baseline =
			uncertainBaselineRef.current ??
			attemptedSessionsRef.current ??
			previouslyPersistedRef.current ??
			mountedSessionsRef.current;
		if (!baseline) return;
		const detail = (event as CustomEvent<{ sessions: Session[] }>).detail;
		const before = new Map(baseline.map((session) => [session.id, session]));
		const local = new Map(sessionsRef.current.map((session) => [session.id, session]));
		const hostIds = new Set(detail.sessions.map((session) => session.id));
		detail.sessions = detail.sessions.flatMap((host) => {
			const current = local.get(host.id);
			const observed = before.get(host.id) ?? peerBaselinesRef.current.get(host.id);
			if (!current) return before.has(host.id) ? [] : [host];
			if (!observed) return [host];
			const submitted = submittedQueueRemovalsRef.current?.get(host.id);
			const laterRemovals = new Map(
				[...(queueRemovalsRef.current.get(host.id) ?? [])].filter(
					([id, intent]) => submitted?.get(id) !== intent
				)
			);
			const rebased = mergeSessionPersistenceChanges(
				getPreparedSession(current),
				host,
				getPreparedSession(withObservedQueueRemovals(observed, current, laterRemovals)),
				true,
				true
			);
			// Transcript rows and runtime remain authoritative even when a local
			// metadata edit was waiting to be saved alongside newer host events,
			// except when this browser just hydrated an empty bound external session.
			const hostTabs = new Map(host.aiTabs.map((tab) => [tab.id, tab]));
			const observedTabs = new Map(observed.aiTabs.map((tab) => [tab.id, tab]));
			return [
				{
					...rebased,
					aiLogs: host.aiLogs,
					shellLogs: host.shellLogs,
					aiTabs: rebased.aiTabs.map((tab) => {
						const hostLogs = hostTabs.get(tab.id)?.logs;
						const observedLogsCount = observedTabs.get(tab.id)?.logs?.length ?? 0;
						const keepHydratedExternalLogs =
							hostLogs?.length === 0 &&
							observedLogsCount === 0 &&
							tab.logs.length > 0 &&
							Boolean(tab.agentSessionId);
						return {
							...tab,
							logs: keepHydratedExternalLogs ? tab.logs : (hostLogs ?? tab.logs),
						};
					}),
				},
			];
		});
		for (const session of local.values()) {
			if (!hostIds.has(session.id) && !before.has(session.id))
				detail.sessions.push(getPreparedSession(session));
		}
	});
	useEventListener(WEB_BRIDGE_STATE_EVENT, (event) => {
		if ((event as CustomEvent<{ state: string }>).detail?.state === 'connected') void flushNow();
	});
	useEventListener(SESSION_PERSISTENCE_BASELINE_EVENT, (event) => {
		const { sessions, recovered } = (event as CustomEvent<SessionPersistenceBaseline>).detail;
		if (recovered) {
			recoveryGenerationRef.current++;
			if (timerRef.current) clearTimeout(timerRef.current);
			timerRef.current = null;
			persistenceDeadlineRef.current = null;
			flushRequestedRef.current = false;
			peerBaselinesRef.current.clear();
			queueRemovalsRef.current.clear();
			submittedQueueRemovalsRef.current = null;
			sessionsRef.current = useSessionStore.getState().sessions;
			previouslyPersistedRef.current = captureBaselineSnapshot(sessions);
			uncertainBaselineRef.current = null;
			attemptedSessionsRef.current = null;
			startupBaselineNeedsFullFlushRef.current = false;
			// Restoration can preserve unsent edits and client workflows. The
			// recovered host is their new baseline, not proof they were saved.
			isPendingRef.current = sessionsDifferForPersistence(sessionsRef.current, sessions);
			flushSync(() => setIsPending(isPendingRef.current));
		}
		for (const session of sessions) {
			peerBaselinesRef.current.set(session.id, structuredClone(stripHeavyFileTreeFields(session)));
		}
	});
	const pendingBaselineSwapsRef = useRef<SessionPersistenceBaselineSwapDetail[]>([]);
	const applyBaselineSwapRef = useRef<
		((detail: SessionPersistenceBaselineSwapDetail) => void) | null
	>(null);
	const applyBaselineSwap = useCallback(
		(detail: SessionPersistenceBaselineSwapDetail) => {
			const hasCandidates = (detail.candidates?.size ?? 0) > 0;
			const hasRemovals = (detail.removedSessions?.size ?? 0) > 0;
			if (!hasCandidates && !hasRemovals) return;
			// Never silently drop hydrate/peer-sync baseline swaps while a flush is in flight:
			// queue them so they apply right after the flush settles instead of leaving
			// previouslyPersistedRef stale with empty logs.
			if (flushingRef.current && detail.mode !== 'dehydrate') {
				pendingBaselineSwapsRef.current.push(detail);
				return;
			}
			if (
				flushingRef.current ||
				attemptedSessionsRef.current !== null ||
				uncertainBaselineRef.current !== null ||
				!previouslyPersistedRef.current
			) {
				return;
			}
			if (
				detail.mode === 'dehydrate' &&
				startupBaselineNeedsFullFlushRef.current &&
				!isWebDesktop()
			) {
				return;
			}
			const cleanSet = new Set(previouslyPersistedRef.current);
			const prevById = isWebDesktop()
				? new Map(previouslyPersistedRef.current.map((session) => [session.id, session]))
				: null;
			const acceptedByPersisted = new Map<Session, Session>();
			if (detail.candidates) {
				for (const [before, after] of detail.candidates) {
					const mappedBefore = cleanOriginalsRef.current.get(before);
					let persistedMatch: Session | undefined = cleanSet.has(before)
						? before
						: mappedBefore && cleanSet.has(mappedBefore)
							? mappedBefore
							: undefined;
					if (!persistedMatch && prevById) {
						const candidatePrev = prevById.get(before.id);
						if (
							candidatePrev &&
							!hasRemotePersistedDiff(getPreparedSession(before), getPreparedSession(candidatePrev))
						) {
							persistedMatch = candidatePrev;
						}
					}
					if (!persistedMatch) continue;
					const cleanAfter = getOrStripBaselineSession(after);
					acceptedByPersisted.set(persistedMatch, cleanAfter);
					detail.accepted?.set(before, after);
				}
			}
			const cleanRemoved = new Set<Session>();
			if (detail.removedSessions) {
				for (const removed of detail.removedSessions) {
					const mappedRemoved = cleanOriginalsRef.current.get(removed);
					if (cleanSet.has(removed)) {
						cleanRemoved.add(removed);
					} else if (mappedRemoved && cleanSet.has(mappedRemoved)) {
						cleanRemoved.add(mappedRemoved);
					} else if (prevById) {
						const candidatePrev = prevById.get(removed.id);
						if (
							candidatePrev &&
							!hasRemotePersistedDiff(
								getPreparedSession(removed),
								getPreparedSession(candidatePrev)
							)
						) {
							cleanRemoved.add(candidatePrev);
						}
					}
				}
			}
			if (acceptedByPersisted.size === 0 && cleanRemoved.size === 0) return;
			previouslyPersistedRef.current = previouslyPersistedRef.current
				.filter((session) => !cleanRemoved.has(session))
				.map((session) => acceptedByPersisted.get(session) ?? session);

			if (detail.mode === 'dehydrate') {
				for (const after of acceptedByPersisted.values()) {
					const existingPeer = peerBaselinesRef.current.get(after.id);
					if (existingPeer) {
						// Strip only the dehydrated log arrays from the existing peer baseline so any
						// queued peer metadata edits already folded into peerBaselinesRef are preserved.
						const deferredTabIds = new Set(after.deferredContent?.tabIds ?? []);
						peerBaselinesRef.current.set(after.id, {
							...existingPeer,
							aiTabs: existingPeer.aiTabs.map((tab) =>
								deferredTabIds.has(tab.id) && tab.logs.length > 0 ? { ...tab, logs: [] } : tab
							),
							aiLogs: [],
							shellLogs: [],
							agentCommands: undefined,
							aiCommandHistory: undefined,
							deferredContent: {
								...existingPeer.deferredContent,
								tabIds: [
									...new Set([...(existingPeer.deferredContent?.tabIds ?? []), ...deferredTabIds]),
								],
								commands: true,
							},
						});
					}
				}
			} else if (detail.mode === 'hydrate') {
				for (const after of acceptedByPersisted.values()) {
					const existingPeer = peerBaselinesRef.current.get(after.id);
					if (!existingPeer) continue;
					const preparedAfter = getPreparedSession(after);
					const hydratedTab = detail.hydratedTabId
						? preparedAfter.aiTabs.find((tab) => tab.id === detail.hydratedTabId)
						: undefined;
					const nextTabIds = (existingPeer.deferredContent?.tabIds ?? []).filter(
						(id) => id !== detail.hydratedTabId
					);
					const stillDeferredCommands =
						existingPeer.deferredContent?.commands === true && !detail.hydratedCommands;
					peerBaselinesRef.current.set(after.id, {
						...existingPeer,
						...(hydratedTab
							? {
									aiTabs: mapSessionTab(existingPeer.aiTabs, hydratedTab.id, {
										logs: hydratedTab.logs,
										agentSessionId: hydratedTab.agentSessionId,
										usageStats: hydratedTab.usageStats,
									}),
								}
							: {}),
						...(detail.hydratedCommands
							? {
									shellLogs: preparedAfter.shellLogs,
									agentCommands: preparedAfter.agentCommands,
									aiCommandHistory: preparedAfter.aiCommandHistory,
								}
							: {}),
						deferredContent:
							nextTabIds.length > 0 || stillDeferredCommands
								? {
										...existingPeer.deferredContent,
										tabIds: nextTabIds,
										...(stillDeferredCommands ? { commands: true as const } : {}),
									}
								: undefined,
					});
				}
			}
		},
		[getOrStripBaselineSession]
	);
	applyBaselineSwapRef.current = applyBaselineSwap;
	useEventListener(SESSION_PERSISTENCE_DEHYDRATE_EVENT, (event) => {
		const detail = (event as CustomEvent<SessionPersistenceDehydrateDetail>).detail;
		if (!detail) return;
		applyBaselineSwap({
			mode: 'dehydrate',
			candidates: detail.candidates,
			accepted: detail.accepted,
		});
	});
	useEventListener(SESSION_PERSISTENCE_BASELINE_SWAP_EVENT, (event) => {
		const detail = (event as CustomEvent<SessionPersistenceBaselineSwapDetail>).detail;
		if (!detail) return;
		applyBaselineSwap(detail);
	});

	// Debounced persistence via store subscribe (no App-level sessions subscription)
	useEffect(() => {
		const unsubscribePeerSnapshots = window.maestro.sessions.onLifecycleSync?.((payload) => {
			for (const session of payload.added ?? []) {
				if (
					!peerBaselinesRef.current.has(session.id) &&
					!previouslyPersistedRef.current?.some((known) => known.id === session.id)
				) {
					peerBaselinesRef.current.set(
						session.id,
						structuredClone(stripHeavyFileTreeFields(session))
					);
				}
			}
			// A peer's save is durable, so fold it into this client's baseline as the
			// live merge folds it into the agent. Otherwise a change the peer made
			// that this client later undoes diffs as "unchanged" and the store keeps
			// it: a message queued on a phone and run here stayed queued on disk,
			// showed as queued on every client, and ran again after a restart.
			const peerBefore = new Map((payload.baselines ?? []).map((s) => [s.id, s]));
			for (const update of payload.updated ?? []) {
				const before = peerBefore.get(update.id);
				const persisted = previouslyPersistedRef.current?.find((s) => s.id === update.id);
				const base =
					peerBaselinesRef.current.get(update.id) ?? (persisted && getPreparedSession(persisted));
				if (!before || !base) continue;
				peerBaselinesRef.current.set(
					update.id,
					mergeSessionPersistenceChanges(update, base, before, true, true)
				);
			}
			for (const id of payload.removedIds ?? []) peerBaselinesRef.current.delete(id);
		});
		const schedulePersist = (queueChanged: boolean) => {
			if (!initialLoadComplete.current) {
				return;
			}

			// Mark pending once per dirty streak - avoid setState on every stream tick
			if (!isPendingRef.current) {
				isPendingRef.current = true;
				setIsPending(true);
			}

			const now = Date.now();
			if (queueChanged) persistenceDeadlineRef.current = now;
			else persistenceDeadlineRef.current ??= now + delay * 5;

			// Keep the earliest deadline even when another agent keeps streaming.
			if (timerRef.current) {
				clearTimeout(timerRef.current);
			}

			// Set new debounce timer
			timerRef.current = setTimeout(
				() => {
					timerRef.current = null;
					persistenceDeadlineRef.current = null;
					void persistSessions();
				},
				Math.max(0, Math.min(delay, persistenceDeadlineRef.current - now))
			);
		};

		const unsubscribe = useSessionStore.subscribe((state, prevState) => {
			// Restoration writes the loaded tree BEFORE it marks the read as ok, so
			// the read succeeding is the moment that tree becomes the baseline.
			// Missing it left the first flush on setAll, which keeps every id the
			// client omits, so an agent removed during startup (a worktree child
			// the startup scan found gone) came back on the next launch.
			const readJustSucceeded = state.sessionsReadOk && !prevState.sessionsReadOk;
			if (state.sessions === prevState.sessions && !readJustSucceeded) return;
			if (state.sessions === sessionsRef.current && !readJustSucceeded) return;
			sessionsRef.current = state.sessions;
			// O(S) indexed fast path: avoid allocating a Map on every store tick when
			// session order/length did not change (the 99.9% streaming case).
			let previousById: Map<string, Session> | null = null;
			const getPrevSession = (session: Session, index: number): Session | undefined => {
				const sameSlot = prevState.sessions[index];
				if (sameSlot && sameSlot.id === session.id) return sameSlot;
				if (!previousById) {
					previousById = new Map();
					for (let j = 0; j < prevState.sessions.length; j++) {
						const prev = prevState.sessions[j];
						previousById.set(prev.id, prev);
					}
				}
				return previousById.get(session.id);
			};
			if (initialLoadComplete.current && isWebDesktop()) {
				for (let i = 0; i < state.sessions.length; i++) {
					const session = state.sessions[i];
					const before = getPrevSession(session, i);
					if (session !== before) persistClientSessionView(session, before);
				}
			}
			if (
				!initialLoadComplete.current &&
				state.sessionsReadOk &&
				previouslyPersistedRef.current === null
			) {
				previouslyPersistedRef.current = captureBaselineSnapshot(state.sessions);
				// Web-desktop boots from a projected host snapshot; only the host owns startup disk repairs.
				startupBaselineNeedsFullFlushRef.current = !isWebDesktop();
				return;
			}
			if (state.sessions === prevState.sessions) return;
			// If every session in the new store array is already reference-equal to our clean
			// persisted baseline (for example after LRU dehydration of inactive web sessions),
			// do not schedule a no-op persistence flush.
			const persisted = previouslyPersistedRef.current;
			if (
				persisted &&
				!startupBaselineNeedsFullFlushRef.current &&
				persisted.length === state.sessions.length &&
				state.sessions.every(
					(session, index) =>
						session === persisted[index] ||
						cleanOriginalsRef.current.get(session) === persisted[index]
				)
			) {
				return;
			}
			// Any save rewrites the whole sessions file, so a scroll does not start
			// one, and does not push back one already armed. `sessionsRef` holds the
			// new offset, so the next save carries it. Closing the app before then
			// loses only the offset.
			// After a failed save every change retries it, a scroll included. The first
			// save after startup sends every agent, so a scroll starts that one too:
			// the longer it waits, the older the copies it would write.
			const firstSaveDone = persisted !== null && !startupBaselineNeedsFullFlushRef.current;
			if (
				firstSaveDone &&
				!saveFailedRef.current &&
				isScrollOnlyChange(prevState.sessions, state.sessions)
			) {
				return;
			}
			let queueChanged = false;
			for (let i = 0; i < state.sessions.length; i++) {
				const session = state.sessions[i];
				const beforeSession = getPrevSession(session, i);
				if (session === beforeSession) continue;
				const before = beforeSession?.executionQueue;
				if (
					session.executionQueue === before ||
					samePersistedValue(session.executionQueue ?? [], before ?? [])
				)
					continue;
				queueChanged = true;
				const present = new Set((session.executionQueue ?? []).map((item) => item.id));
				for (const item of before ?? []) {
					if (present.has(item.id)) continue;
					let removed = queueRemovalsRef.current.get(session.id);
					if (!removed) queueRemovalsRef.current.set(session.id, (removed = new Map()));
					removed.set(item.id, { item });
				}
			}
			schedulePersist(queueChanged);
		});

		return () => {
			unsubscribe();
			unsubscribePeerSnapshots?.();
			persistenceDeadlineRef.current = null;
			if (timerRef.current) {
				clearTimeout(timerRef.current);
			}
		};
	}, [captureBaselineSnapshot, delay, initialLoadComplete, persistSessions]);

	// Flush on unmount to prevent data loss
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			// On unmount, if there are pending changes, persist immediately
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
				persistenceDeadlineRef.current = null;
			}
			// Only flush if initial load is complete - otherwise we might save an empty array
			// before sessions have been loaded, wiping out the user's data
			if (initialLoadComplete.current) {
				// Share the serialized path with active writes. Offline work remains
				// pending rather than submitting a second, uncertain mutation.
				void persistSessions();
			}
		};
	}, []);

	// Flush on visibility change (user switching away from app)
	useEffect(() => {
		const handleVisibilityChange = () => {
			if (document.hidden && isPendingRef.current) {
				flushNow();
			}
		};

		document.addEventListener('visibilitychange', handleVisibilityChange);

		return () => {
			document.removeEventListener('visibilitychange', handleVisibilityChange);
		};
	}, [flushNow]);

	// Flush on beforeunload (app closing)
	useEffect(() => {
		const handleBeforeUnload = () => {
			if (isPendingRef.current) {
				// Serialize with an in-flight write instead of submitting its diff
				// twice. The shared path retains failed saves and handles errors.
				void persistSessions();
			}
		};

		window.addEventListener('beforeunload', handleBeforeUnload);

		return () => {
			window.removeEventListener('beforeunload', handleBeforeUnload);
		};
	}, [persistSessions]);

	return { isPending, flushNow };
}
