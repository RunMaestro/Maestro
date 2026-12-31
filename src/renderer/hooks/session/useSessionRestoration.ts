import {
	applyRelayConversationRuntime,
	deriveRelayConversationRuntime,
} from '../../services/relayConversations';
/**
 * useSessionRestoration - extracted from App.tsx (Phase 2E)
 *
 * Owns session loading, restoration, migration, and corruption recovery.
 * Reads from Zustand stores directly - no parameters needed.
 *
 * Functions:
 *   - restoreSession: migrates legacy fields, recovers corrupted data, resets runtime state
 *   - fetchGitInfoInBackground: async git info fetch for SSH remote sessions
 *
 * Effects:
 *   - Session & group loading on mount (with React Strict Mode guard)
 *   - Re-derives busy state from the main process's live turns after load
 *   - Sets initialLoadComplete + sessionsLoaded flags for splash coordination
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Session, SessionState, ToolType, LogEntry } from '../../types';
import { isLimitError } from '../../../shared/types';
import {
	mapSessionTab,
	updateSession,
	updateSessionWith,
	useSessionStore,
} from '../../stores/sessionStore';
import { useModalStore } from '../../stores/modalStore';
import { useUIStore } from '../../stores/uiStore';
import { useGroupChatStore } from '../../stores/groupChatStore';
import { loadAllSettings, useSettingsStore, whenSettingsLoaded } from '../../stores/settingsStore';
import { readParkedTranscript } from '../../../shared/parkedTranscript';
import { startTranscriptParking } from '../../services/parkedTranscripts';
import { useOwnedSideEffectGate } from '../agent/internal/useOwnedSessionGate';
import { isAgentDormant } from '../../../shared/agentVisibility';
import { isPairedStationRemoteId, isPairedStationSession } from '../../../shared/executionTarget';
import { readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { gitService } from '../../services/git';
import { generateId } from '../../utils/ids';
import { isEphemeralBrowserTab, rehydrateBrowserTab } from '../../utils/browserTabPersistence';
import { applyLiveAiTurns, settleEndedToolCalls } from '../../utils/liveTurnReattach';
import { fetchLiveAiTurns } from '../../services/process';
import { useOwnedSessionGate } from '../agent/internal/useOwnedSessionGate';
import {
	agentHasVisibleTab,
	createBlankAiTab,
	ensureAgentHasVisibleTab,
	focusAiTabInSession,
	getRepairedUnifiedTabOrder,
	getValidTabSelection,
} from '../../utils/tabHelpers';
import { foldParkedIntoOpenTabs, withRestingOrphans } from '../../../shared/aiTabTurnState';
import { ownWizardState } from '../../utils/wizardMirror';
import {
	collectLeafTabRefs,
	normalizeTabGroups,
	resolveActiveTabRef,
} from '../../utils/panelLayout';
import { migrateLegacySnoozedTabs } from '../../utils/snoozeHelpers';
import { unloadedFileTreeState } from '../../utils/fileExplorer';
import { collectTerminalScrollbackKeys } from '../../utils/terminalTabHelpers';
import { isMediaStreamUrl } from '../../../shared/mediaTypes';
import { isImageFile } from '../../../shared/gitUtils';
import { PLAYBOOKS_DIR } from '../../../shared/maestro-paths';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import {
	readPersistedActiveSessionId,
	restoreClientSessionView,
	takeRequestedActiveTabId,
} from '../../utils/activeSessionPersistence';
import { useSessionLifecycleSync } from './useSessionLifecycleSync';
import { applyRuntime } from './useSessionTranscriptSync';
import type { SessionRuntimeSnapshot } from '../../../shared/sessionTranscript';
import { useEventListener } from '../utils/useEventListener';
import {
	SESSION_PERSISTENCE_BASELINE_EVENT,
	SESSION_PERSISTENCE_DEHYDRATE_EVENT,
	SESSION_PERSISTENCE_BASELINE_SWAP_EVENT,
	rebasePendingSessionChanges,
	type SessionPersistenceBaseline,
	type SessionPersistenceDehydrateDetail,
	type SessionPersistenceBaselineSwapDetail,
} from '../utils/useDebouncedPersistence';
import {
	WEB_BRIDGE_RECONCILE_EVENT,
	type WebBridgeReconcileDetail,
} from '../../../shared/webClientConfig';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { requestWebBridgeReconcile } from '../../services/webBridgeReconcile';
import {
	releaseStoredTranslationHolds,
	releaseConnectionHeldQueueItems,
} from '../../utils/executionQueue';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isPhoneLayout } from '../ui/useViewportBreakpoint';
import { getSessionActivityTimestamp } from '../../utils/studioThreads';
import {
	PREFETCH_DEFERRED_SESSION_EVENT,
	writeCachedTabTail,
	type PrefetchDeferredSessionDetail,
} from '../../services/webTranscriptCache';
import {
	BridgeTransportError,
	isExpectedBridgeError,
	isBridgeTransportReady,
	WEB_BRIDGE_STATE_EVENT,
} from '../../../shared/bridgeError';
import { interruptConsultHolds } from '../../services/crossAgentConsultHold';
import { applyAutoRunMirrorSnapshot } from '../batch/useAutoRunStateMirror';
import { startReopenedTabContentLoader } from '../../services/reopenedTabContent';
import { closedTabHistoryContext, projectClosedTabHistory } from '../../../shared/closedTabHistory';
import {
	MAX_PERSISTED_AI_COMMAND_HISTORY,
	mergeDeferredItems,
	mergeDeferredLogs,
} from '../../../shared/deferredSessionContent';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';

const CONNECTION_RECONCILE_RETRY_MS = 1000;

/**
 * The closed-tab stack a restored agent starts with: the stored entries in their
 * stored form, so the first flush writes back exactly what main holds. Missing or
 * malformed data from an older store yields an empty stack.
 */
function restoreClosedTabHistory(session: Session): Session['unifiedClosedTabHistory'] {
	return (
		projectClosedTabHistory<Session['unifiedClosedTabHistory'][number]>(
			session.unifiedClosedTabHistory,
			closedTabHistoryContext(session)
		) ?? []
	);
}

/** The session fields every tab helper iterates with `.map` / `for...of`. */
const TAB_COLLECTION_FIELDS = [
	'aiTabs',
	'filePreviewTabs',
	'browserTabs',
	'terminalTabs',
	'unifiedTabOrder',
	'tabGroups',
] as const;

/**
 * Replace any tab collection that was persisted as something other than an
 * array with an empty one. `undefined` / `null` are left alone: every reader
 * already defaults those with `?? []`. A truthy non-array (an object) is the
 * case that defeats that default, so `(session.tabGroups || []).map` throws.
 *
 * It has to run before anything else in restoreSession and again on its error
 * fallback: when restoration threw on such a field, the fallback used to hand
 * the raw session to the store, and the tab strip then threw on every render,
 * so the app crashed on each launch (MAESTRO-16B).
 */
function withArrayTabCollections(session: Session): Session {
	let repaired: Session | null = null;
	for (const field of TAB_COLLECTION_FIELDS) {
		const value: unknown = session[field];
		if (value == null || Array.isArray(value)) continue;
		logger.warn(
			`[restoreSession] Session ${session.id} has a non-array ${field}; resetting it to []`
		);
		repaired = { ...(repaired ?? session), [field]: [] };
	}
	return repaired ?? session;
}

// ============================================================================
// Return type
// ============================================================================

export interface SessionRestorationReturn {
	/** Proxy ref that bridges .current API to sessionStore boolean */
	initialLoadComplete: React.MutableRefObject<boolean>;
	/** Restore a persisted session (migration + corruption recovery + runtime reset) */
	restoreSession: (session: Session) => Promise<Session>;
	/** Fetch git info in background for SSH remote sessions */
	fetchGitInfoInBackground: (
		sessionId: string,
		cwd: string,
		sshRemoteId: string | undefined
	) => Promise<void>;
}

// ============================================================================
// Hook
// ============================================================================

export function useSessionRestoration(): SessionRestorationReturn {
	// --- Store actions (stable, non-reactive) ---
	// Extract action references once via useMemo so they can be called inside
	// useCallback/useEffect without appearing in dependency arrays. Zustand
	// store actions returned by getState() are stable singletons that never
	// change, so the empty deps array is intentional.
	const {
		setSessions,
		setGroups,
		setActiveSessionId,
		hydrateActiveSessionId,
		setSessionsLoaded,
		setGroupsLoaded,
		setSessionsReadOk,
	} = useMemo(() => useSessionStore.getState(), []);
	const { setGroupChats } = useMemo(() => useGroupChatStore.getState(), []);

	// --- initialLoadComplete proxy ref ---
	// Bridges ref API (.current = true) to store boolean so both ref-style
	// and store-style consumers stay in sync.
	const initialLoadComplete = useMemo(() => {
		const ref = { current: useSessionStore.getState().initialLoadComplete };
		return new Proxy(ref, {
			set(_target, prop, value) {
				if (prop === 'current') {
					ref.current = value;
					useSessionStore.getState().setInitialLoadComplete(value);
					return true;
				}
				return false;
			},
			get(target, prop) {
				if (prop === 'current') {
					return useSessionStore.getState().initialLoadComplete;
				}
				return (target as Record<string | symbol, unknown>)[prop];
			},
		});
	}, []) as React.MutableRefObject<boolean>;

	// Window scoping for the live-turn reconcile below. A secondary window must
	// not light up an agent the primary owns, and the gate is the one place that
	// answers that (web-desktop's is a permit-all, which is what makes the
	// reconcile work there at all).
	const ownedGate = useOwnedSessionGate();
	// Scrollback pruning deletes files on disk, so only the primary desktop window
	// runs it: a secondary window or browser client reading a stale sessions file
	// would delete a tab's snapshot the primary just created.
	const isLifecycleOwner = useIsLifecycleOwner();
	const reconcileRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const runtimeReconciliation = useRef<{
		controller: AbortController;
		requested: boolean;
	} | null>(null);
	const retrySessionLoad = useRef<() => void>(() => {});
	const deferredLoadsInFlight = useRef(new Map<string, Promise<boolean>>());
	const deferredLoadGeneration = useRef(0);
	const authoritativeRecoverySignal = useRef<AbortSignal | null>(null);
	const deferredLoadsFailed = useRef(new Set<string>());
	const deferredLoadRetries = useRef(new Map<string, number>());
	const deferredRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(
		() => () => {
			if (reconcileRetryTimer.current) clearTimeout(reconcileRetryTimer.current);
			if (deferredRetryTimer.current) clearTimeout(deferredRetryTimer.current);
			runtimeReconciliation.current?.controller.abort();
			runtimeReconciliation.current = null;
		},
		[]
	);

	// --- validateAgentInBackground ---
	// Checks agent availability without blocking session restoration.
	// If the agent is unavailable, marks the session with error state.
	// Called after splash hides - never blocks startup.
	const validateAgentInBackground = useCallback(
		async (sessionId: string, toolType: string, sshRemoteId: string | undefined) => {
			try {
				const agent = await window.maestro.agents.get(toolType, sshRemoteId);
				if (!agent) {
					logger.error(`[validateAgentInBackground] Agent not found for toolType: ${toolType}`);
					updateSession(sessionId, {
						aiPid: -1,
						state: 'error' as SessionState,
					});
				}
			} catch (err) {
				if (isExpectedBridgeError(err)) return;
				// IPC failures are treated as transient (e.g. main process still
				// starting). We don't mark the session as 'error' here because the
				// agent may become available shortly after splash completes.
				logger.warn(
					`[validateAgentInBackground] Agent validation failed for ${toolType}:`,
					undefined,
					err
				);
			}
		},
		[]
	);

	// --- reattachLiveAiTurns ---
	// restoreSession resets every agent to idle. The main process can outlive
	// a desktop renderer crash or browser reload, so reconnect the restored tabs
	// to its running turns and recover the busy indicators. On a cold Electron
	// start the process table is empty.
	const reattachLiveAiTurns = useCallback(
		async (signal?: AbortSignal, requireHostReply = false) => {
			const turns = await fetchLiveAiTurns();
			signal?.throwIfAborted();
			if (requireHostReply && !turns) throw new Error('Host running-turn recovery failed');
			// null means the probe failed, which is not the same answer as "nothing is
			// running" - leave the restored state alone rather than guessing.
			if (!turns) {
				const hasConnectionHold = useSessionStore
					.getState()
					.sessions.some((session) =>
						(session.executionQueue ?? []).some((item) => item.waitingForConnection)
					);
				if (hasConnectionHold && !reconcileRetryTimer.current) {
					reconcileRetryTimer.current = setTimeout(() => {
						reconcileRetryTimer.current = null;
						requestWebBridgeReconcile();
					}, CONNECTION_RECONCILE_RETRY_MS);
				}
				return;
			}
			if (reconcileRetryTimer.current) {
				clearTimeout(reconcileRetryTimer.current);
				reconcileRetryTimer.current = null;
			}
			const owned = turns.filter((turn) =>
				ownedGate.current?.(`${turn.sessionId}-ai-${turn.tabId}`)
			);
			setSessions((prev) => {
				let queueChanged = false;
				const released = prev.map((session) => {
					const executionQueue = releaseConnectionHeldQueueItems(session.executionQueue || []);
					if (executionQueue === session.executionQueue) return session;
					queueChanged = true;
					return { ...session, executionQueue };
				});
				const settled = settleEndedToolCalls(queueChanged ? released : prev, turns);
				return owned.length === 0 ? settled : applyLiveAiTurns(settled, owned);
			});
		},
		[ownedGate]
	);

	// Reconnect also has to refresh background agents: selected deferred content
	// and process liveness cannot tell us whether the host still needs input.
	// Use the same private, metadata-only snapshots and stale-turn guard as
	// deferred runtime hydration; never load background transcripts here.
	const refreshWebRuntime = useCallback(async (signal?: AbortSignal) => {
		if (!isWebDesktop() || !useSessionStore.getState().sessionsReadOk) return;
		const baselines = new Map(
			useSessionStore.getState().sessions.map((session) => [session.id, session])
		);
		try {
			const bootstrap = await window.maestro.sessions.getBootstrap();
			signal?.throwIfAborted();
			for (const session of bootstrap) {
				const baseline = baselines.get(session.id);
				if (!baseline) continue;
				for (const snapshot of session.transcriptSnapshots ?? []) {
					if (snapshot.sessionId !== session.id || snapshot.tabId) continue;
					updateSessionWith(session.id, (current) => {
						const hydrated = applyRuntime(current, snapshot, baseline);
						return hydrated === current
							? current
							: {
									...hydrated,
									unifiedTabOrder: getRepairedUnifiedTabOrder(hydrated),
								};
					});
				}
			}
		} catch (error) {
			if (!signal?.aborted && !isExpectedBridgeError(error)) {
				logger.warn('Failed to refresh owning host runtime after reconnect', 'Sessions', error);
				captureException(error, { tags: { operation: 'refreshWebRuntime' } });
			}
		}
	}, []);
	const refreshGroupChats = useCallback(async (signal?: AbortSignal) => {
		if (!isWebDesktop() || !isBridgeTransportReady()) return;
		const generation = deferredLoadGeneration.current;
		try {
			const chats = await window.maestro.groupChat.list();
			if (!signal?.aborted && generation === deferredLoadGeneration.current) setGroupChats(chats);
		} catch (error) {
			if (!signal?.aborted && !isExpectedBridgeError(error)) {
				logger.warn('Failed to refresh group chats after reconnect', 'Sessions', error);
				captureException(error, { tags: { operation: 'refreshGroupChats' } });
			}
		}
	}, []);
	const applyDeferredTranscriptSnapshots = (
		current: Session,
		updated: Session,
		baselineSession: Session,
		snapshots: Parameters<typeof applyRuntime>[1][] | undefined,
		hydratedTabId: string | null,
		hydratedCommands: boolean
	): Session => {
		let next = updated;
		for (const patch of snapshots ?? []) {
			if (patch.sessionId !== baselineSession.id) continue;
			if (patch.tabId) {
				const baseline = baselineSession.aiTabs.find((tab) => tab.id === patch.tabId);
				if (!baseline) continue;
				next = {
					...next,
					aiTabs: mapSessionTab(next.aiTabs, patch.tabId, (tab) =>
						applyRuntime(tab, patch, baseline)
					),
				};
			} else {
				next = applyRuntime(next, patch, baselineSession);
				next.unifiedTabOrder = getRepairedUnifiedTabOrder(next);
			}
		}
		if (next !== current) {
			window.dispatchEvent(
				new CustomEvent<SessionPersistenceBaselineSwapDetail>(
					SESSION_PERSISTENCE_BASELINE_SWAP_EVENT,
					{
						detail: {
							mode: 'hydrate',
							candidates: new Map([[current, next]]),
							hydratedTabId,
							hydratedCommands,
						},
					}
				)
			);
		}
		return next;
	};

	const loadActiveDeferredContent = useCallback(async (recovering = false): Promise<boolean> => {
		if (!recovering && (authoritativeRecoverySignal.current || !isBridgeTransportReady()))
			return false;
		if (!isWebDesktop() || !useSessionStore.getState().sessionsReadOk) return true;
		if (typeof window.maestro.sessions.getDeferredContent !== 'function') return true;
		const { sessions, activeSessionId } = useSessionStore.getState();
		const session = sessions.find((item) => item.id === activeSessionId);
		const deferred = session?.deferredContent;
		if (!session || !deferred) return true;
		const activeRef = resolveActiveTabRef(session);
		const includeCommands = deferred.commands === true;
		const group = session.tabGroups?.find((item) => item.id === session.activeGroupId);
		const visibleAiTabIds = [
			...(activeRef?.type === 'ai' ? [activeRef.id] : []),
			...(group
				? collectLeafTabRefs(group.layout)
						.filter((ref) => ref.type === 'ai')
						.map((ref) => ref.id)
				: []),
		];
		const tabId =
			visibleAiTabIds.find(
				(id) =>
					deferred.tabIds.includes(id) &&
					!deferredLoadsFailed.current.has(`${session.id}:${id}:${includeCommands}`)
			) ?? null;
		if (!tabId && visibleAiTabIds.some((id) => deferred.tabIds.includes(id))) return false;
		if (!tabId && !includeCommands) return true;
		const key = `${session.id}:${tabId ?? ''}:${includeCommands}`;
		if (deferredLoadsFailed.current.has(key)) return false;
		const inFlight = deferredLoadsInFlight.current.get(key);
		if (inFlight) return inFlight;
		// If a speculative prefetch for this exact tab is already in flight, await
		// it instead of firing a duplicate getDeferredContent RPC for the same logs.
		if (tabId && includeCommands) {
			const prefetchKey = `${session.id}:${tabId}:false`;
			const inFlightPrefetch = deferredLoadsInFlight.current.get(prefetchKey);
			if (inFlightPrefetch) {
				return inFlightPrefetch.then(() => loadActiveDeferredContent(recovering));
			}
		}
		const generation = deferredLoadGeneration.current;
		const work: Promise<boolean> = window.maestro.sessions
			.getDeferredContent(session.id, tabId, includeCommands)
			.then((content) => {
				if (generation !== deferredLoadGeneration.current) return false;
				if (
					!content ||
					(tabId && !content.logs) ||
					(includeCommands &&
						(!content.shellLogs || !content.agentCommands || !content.aiCommandHistory))
				)
					throw new Error('Incomplete host conversation snapshot');
				if (tabId && content.logs) {
					writeCachedTabTail(session.id, tabId, content.logs);
				}
				updateSessionWith(session.id, (current) => {
					const pending = current.deferredContent;
					if (!pending) return current;
					let tabIds = pending.tabIds;
					let aiTabs = current.aiTabs;
					if (tabId && pending.tabIds.includes(tabId) && content.logs) {
						const logs = content.logs;
						const tab = current.aiTabs.find((item) => item.id === tabId);
						if (tab) {
							aiTabs = mapSessionTab(current.aiTabs, tabId, (item) => ({
								...item,
								logs: recovering ? logs : mergeDeferredLogs(logs, item.logs),
							}));
							tabIds = pending.tabIds.filter((id) => id !== tabId);
						}
					}
					const commandsLoaded =
						includeCommands &&
						pending.commands === true &&
						content.shellLogs &&
						content.agentCommands &&
						content.aiCommandHistory;
					const updated: Session = {
						...current,
						aiTabs,
						...(commandsLoaded
							? {
									shellLogs: recovering
										? content.shellLogs
										: mergeDeferredItems(content.shellLogs, current.shellLogs, (log) => log.id),
									agentCommands:
										content.agentCommandsScope === current.agentCommandsScope
											? mergeDeferredItems(
													content.agentCommands,
													current.agentCommands,
													(command) => command.command
												)
											: current.agentCommands,
									aiCommandHistory: mergeDeferredItems(
										content.aiCommandHistory,
										current.aiCommandHistory,
										(command) => command,
										MAX_PERSISTED_AI_COMMAND_HISTORY
									),
								}
							: {}),
						deferredContent:
							tabIds.length || (pending.commands && !commandsLoaded)
								? {
										tabIds,
										...(pending.commands && !commandsLoaded ? { commands: true as const } : {}),
									}
								: undefined,
					};
					return applyDeferredTranscriptSnapshots(
						current,
						updated,
						session,
						content.transcriptSnapshots,
						tabId,
						Boolean(commandsLoaded)
					);
				});
				deferredLoadRetries.current.delete(key);
				return true;
			})
			.catch((error) => {
				if (generation !== deferredLoadGeneration.current) return false;
				deferredLoadsFailed.current.add(key);
				if (!isExpectedBridgeError(error))
					logger.warn(`Failed to load conversation for agent ${session.id}:`, undefined, error);
				// Transient bridge timeouts or mobile wakeups should self-heal instead of
				// sticking permanently on "Loading conversation..." until manual Retry.
				const attempts = deferredLoadRetries.current.get(key) ?? 0;
				if (!recovering && attempts < 2) {
					deferredLoadRetries.current.set(key, attempts + 1);
					if (deferredRetryTimer.current) clearTimeout(deferredRetryTimer.current);
					deferredRetryTimer.current = setTimeout(() => {
						deferredRetryTimer.current = null;
						if (generation !== deferredLoadGeneration.current) return;
						deferredLoadsFailed.current.delete(key);
						void loadActiveDeferredContent();
					}, 1500);
				}
				return false;
			})
			.then(async (loaded) => {
				if (deferredLoadsInFlight.current.get(key) === work)
					deferredLoadsInFlight.current.delete(key);
				if (generation !== deferredLoadGeneration.current) return false;
				const remainingLoaded = await loadActiveDeferredContent(recovering);
				return loaded && remainingLoaded;
			});
		deferredLoadsInFlight.current.set(key, work);
		return work;
	}, []);

	useEventListener(WEB_BRIDGE_STATE_EVENT, () => {
		if (!isBridgeTransportReady()) return;
		// Clear transient failure marks when the transport becomes ready again so
		// tabs that failed during a brief mobile disconnect load immediately.
		deferredLoadsFailed.current.clear();
		deferredLoadRetries.current.clear();
		// A selection made during the final recovery reads was fenced by the
		// authoritative signal. Ref cleanup alone does not notify the store.
		void loadActiveDeferredContent();
		void refreshGroupChats();
	});

	const recentWebSessionIds = useRef<string[]>([]);
	const dehydrateInactiveWebSessions = useCallback(() => {
		if (!isWebDesktop()) return;
		// Keep visited sessions intact in memory while the Recall search modal is open.
		if (useModalStore.getState().modals.get('recall')?.open) return;
		const { sessions, activeSessionId, sessionsReadOk } = useSessionStore.getState();
		if (!sessionsReadOk || !activeSessionId) return;
		const recent = recentWebSessionIds.current.filter((id) => id !== activeSessionId);
		recent.unshift(activeSessionId);
		const MAX_HYDRATED_WEB_SESSIONS = 4;
		recentWebSessionIds.current = recent.slice(0, MAX_HYDRATED_WEB_SESSIONS);
		const hotIds = new Set(recentWebSessionIds.current);
		const candidates = new Map<Session, Session>();
		for (const session of sessions) {
			if (hotIds.has(session.id)) continue;
			if (session.state !== 'idle' || session.aiTabs.some((tab) => tab.state !== 'idle')) continue;
			if (
				session.terminalDraftInput ||
				(session.executionQueue?.length ?? 0) > 0 ||
				session.deferredContent?.ownerUnavailable
			) {
				continue;
			}
			if (
				session.aiTabs.some(
					(tab) =>
						!!tab.inputValue ||
						(tab.stagedImages?.length ?? 0) > 0 ||
						tab.logs.some((log) => !!log.shellCommand)
				)
			) {
				continue;
			}
			const hasHydratedLogs =
				session.aiTabs.some((tab) => tab.logs.length > 0) ||
				(session.aiLogs?.length ?? 0) > 0 ||
				(session.shellLogs?.length ?? 0) > 0;
			const hasLoadedFileTree = (session.fileTree?.length ?? 0) > 0;
			if (!hasHydratedLogs && !hasLoadedFileTree) continue;
			const hasInFlightLoad = Array.from(deferredLoadsInFlight.current.keys()).some((key) =>
				key.startsWith(`${session.id}:`)
			);
			if (hasInFlightLoad) continue;
			const clearedTabIds = session.aiTabs
				.filter((tab) => tab.logs.length > 0)
				.map((tab) => tab.id);
			const tabIds = [...new Set([...(session.deferredContent?.tabIds ?? []), ...clearedTabIds])];
			const dehydrated: Session = {
				...session,
				...(hasLoadedFileTree ? unloadedFileTreeState() : {}),
				aiTabs: session.aiTabs.map((tab) => (tab.logs.length > 0 ? { ...tab, logs: [] } : tab)),
				aiLogs: [],
				shellLogs: [],
				agentCommands: undefined,
				aiCommandHistory: undefined,
				deferredContent: {
					...session.deferredContent,
					tabIds,
					commands: true,
				},
			};
			candidates.set(session, dehydrated);
		}
		if (candidates.size === 0) return;
		const accepted = new Map<Session, Session>();
		window.dispatchEvent(
			new CustomEvent<SessionPersistenceDehydrateDetail>(SESSION_PERSISTENCE_DEHYDRATE_EVENT, {
				detail: { candidates, accepted },
			})
		);
		if (accepted.size === 0) return;
		for (const original of accepted.keys()) {
			for (const tab of original.aiTabs) {
				if (tab.logs.length > 0) {
					writeCachedTabTail(original.id, tab.id, tab.logs);
				}
			}
		}
		for (const dehydrated of accepted.values()) {
			for (const key of deferredLoadsFailed.current) {
				if (key.startsWith(`${dehydrated.id}:`)) deferredLoadsFailed.current.delete(key);
			}
		}
		useSessionStore
			.getState()
			.setSessions((prev) => prev.map((session) => accepted.get(session) ?? session));
	}, []);

	const prefetchDeferredSession = useCallback(async (sessionId: string): Promise<void> => {
		if (
			!isWebDesktop() ||
			authoritativeRecoverySignal.current ||
			!isBridgeTransportReady() ||
			!useSessionStore.getState().sessionsReadOk
		) {
			return;
		}
		if (typeof window.maestro.sessions.getDeferredContent !== 'function') return;
		// Never compete with an active visible transcript load or another prefetch.
		if (deferredLoadsInFlight.current.size > 0) return;
		const { sessions, activeSessionId } = useSessionStore.getState();
		if (sessionId === activeSessionId) return;
		const session = sessions.find((item) => item.id === sessionId);
		const deferred = session?.deferredContent;
		if (!session || !deferred || deferred.tabIds.length === 0) return;
		const activeRef = resolveActiveTabRef(session);
		if (!activeRef || activeRef.type !== 'ai') return;
		const tabId = activeRef.id;
		if (!deferred.tabIds.includes(tabId)) return;
		const key = `${session.id}:${tabId}:false`;
		if (deferredLoadsInFlight.current.has(key) || deferredLoadsFailed.current.has(key)) return;
		const generation = deferredLoadGeneration.current;
		const work: Promise<boolean> = window.maestro.sessions
			.getDeferredContent(session.id, tabId, false)
			.then((content) => {
				if (generation !== deferredLoadGeneration.current || !content?.logs) return false;
				writeCachedTabTail(session.id, tabId, content.logs);
				updateSessionWith(session.id, (current) => {
					const pending = current.deferredContent;
					if (!pending || !pending.tabIds.includes(tabId)) return current;
					const tab = current.aiTabs.find((item) => item.id === tabId);
					if (!tab) return current;
					const aiTabs = mapSessionTab(current.aiTabs, tabId, (item) => ({
						...item,
						logs: mergeDeferredLogs(content.logs!, item.logs),
					}));
					const tabIds = pending.tabIds.filter((id) => id !== tabId);
					const updated: Session = {
						...current,
						aiTabs,
						deferredContent:
							tabIds.length || pending.commands
								? {
										tabIds,
										...(pending.commands ? { commands: true as const } : {}),
									}
								: undefined,
					};
					return applyDeferredTranscriptSnapshots(
						current,
						updated,
						session,
						content.transcriptSnapshots,
						tabId,
						false
					);
				});
				// Keep the prefetched session in the hot LRU (up to MAX_HYDRATED_WEB_SESSIONS)
				// and immediately dehydrate any overflow so repeated prefetches never grow RAM unbounded.
				const hot = recentWebSessionIds.current.filter((id) => id !== session.id);
				const activeId = useSessionStore.getState().activeSessionId;
				const activeFirst = activeId ? [activeId, ...hot.filter((id) => id !== activeId)] : hot;
				recentWebSessionIds.current = [...activeFirst.slice(0, 3), session.id].slice(0, 4);
				dehydrateInactiveWebSessions();
				return true;
			})
			.catch(() => false)
			.finally(() => {
				if (deferredLoadsInFlight.current.get(key) === work) {
					deferredLoadsInFlight.current.delete(key);
				}
			});
		deferredLoadsInFlight.current.set(key, work);
		await work;
	}, []);

	useEventListener(PREFETCH_DEFERRED_SESSION_EVENT, (event: Event) => {
		const sessionId = (event as CustomEvent<PrefetchDeferredSessionDetail>).detail?.sessionId;
		if (sessionId) {
			void prefetchDeferredSession(sessionId);
		}
	});

	// On phone web, opening the thread drawer signals imminent thread switching.
	// After the drawer slide animation settles, sequentially prefetch up to 2
	// most recently active unhydrated threads with a cooldown so rapid drawer
	// spamming cannot trigger an RPC storm or accumulate hydrated tabs in RAM.
	useEffect(() => {
		if (!isWebDesktop()) return;
		let cancelled = false;
		let drawerTimer: ReturnType<typeof setTimeout> | null = null;
		let lastDrawerPrefetchAt = 0;
		const DRAWER_PREFETCH_COOLDOWN_MS = 15_000;
		const cancelPending = () => {
			cancelled = true;
			if (drawerTimer !== null) {
				clearTimeout(drawerTimer);
				drawerTimer = null;
			}
		};
		const unsubscribe = useUIStore.subscribe((state, prevState) => {
			if (!isPhoneLayout()) return;
			if (state.leftSidebarOpen && !prevState.leftSidebarOpen) {
				cancelPending();
				if (Date.now() - lastDrawerPrefetchAt < DRAWER_PREFETCH_COOLDOWN_MS) return;
				cancelled = false;
				drawerTimer = setTimeout(() => {
					drawerTimer = null;
					if (cancelled || !useUIStore.getState().leftSidebarOpen) return;
					const { sessions, activeSessionId } = useSessionStore.getState();
					const candidates = sessions
						.filter((s) => {
							if (s.id === activeSessionId || s.archivedAt) return false;
							if (!s.deferredContent?.tabIds.length) return false;
							const activeRef = resolveActiveTabRef(s);
							return activeRef?.type === 'ai' && s.deferredContent.tabIds.includes(activeRef.id);
						})
						.sort((a, b) => getSessionActivityTimestamp(b) - getSessionActivityTimestamp(a))
						.slice(0, 2);
					if (candidates.length === 0) return;
					lastDrawerPrefetchAt = Date.now();
					void (async () => {
						for (const candidate of candidates) {
							if (cancelled || !useUIStore.getState().leftSidebarOpen) return;
							if (useSessionStore.getState().activeSessionId !== activeSessionId) return;
							await prefetchDeferredSession(candidate.id);
						}
					})();
				}, 280);
			} else if (!state.leftSidebarOpen && prevState.leftSidebarOpen) {
				cancelPending();
			}
		});
		return () => {
			cancelPending();
			unsubscribe();
		};
	}, [prefetchDeferredSession]);

	useEffect(() => {
		if (!isWebDesktop()) return;
		const unsubscribe = useSessionStore.subscribe((state, prevState) => {
			if (
				state.activeSessionId !== prevState.activeSessionId ||
				(state.sessionsReadOk && !prevState.sessionsReadOk)
			) {
				dehydrateInactiveWebSessions();
			}
			void loadActiveDeferredContent();
		});
		dehydrateInactiveWebSessions();
		loadActiveDeferredContent();
		return unsubscribe;
	}, [loadActiveDeferredContent, dehydrateInactiveWebSessions]);

	// A closed tab restored from a stored entry comes back without its transcript
	// or file content (the entry is a pointer); read it back once it is visible.
	// The web-desktop equivalent is the deferred-content loader above.
	useEffect(() => {
		if (isWebDesktop()) return;
		return startReopenedTabContentLoader();
	}, []);
	// Idle hidden tabs keep their transcript on disk; whatever needs one gets it back from here.
	const ownedParkingGate = useOwnedSideEffectGate();
	useEffect(() => {
		if (isWebDesktop()) return;
		return startTranscriptParking((sessionId) => ownedParkingGate.current?.(sessionId) ?? false);
	}, [ownedParkingGate]);
	// --- fetchGitInfoInBackground ---
	const matchesGitTarget = (
		s: Session,
		targetCwd: string,
		targetSshRemoteId: string | undefined
	): boolean => s.cwd === targetCwd && getSessionSshRemoteId(s) === targetSshRemoteId;

	const fetchGitInfoInBackground = useCallback(
		async (
			sessionId: string,
			cwd: string,
			sshRemoteId: string | undefined,
			requireExactTarget = false
		) => {
			// When invoked from startup restoration (`requireExactTarget`), require the
			// session to still match the exact queried `(cwd, sshRemoteId)` even if it
			// changed while waiting in the worker queue. For direct callers/tests, snapshot
			// the session's current target before the read so in-flight changes are rejected.
			if (isPairedStationRemoteId(sshRemoteId)) return;
			const initialSession = requireExactTarget
				? undefined
				: useSessionStore.getState().sessions.find((s) => s.id === sessionId);
			if (initialSession && isPairedStationSession(initialSession)) return;
			const expectedCwd = initialSession ? initialSession.cwd : cwd;
			const expectedSshRemoteId = initialSession
				? getSessionSshRemoteId(initialSession)
				: sshRemoteId;

			try {
				const isGitRepo = await gitService.isRepo(cwd, sshRemoteId);

				let gitBranches: string[] | undefined;
				let gitTags: string[] | undefined;
				let gitRefsCacheTime: number | undefined;
				if (isGitRepo) {
					[gitBranches, gitTags] = await Promise.all([
						gitService.getBranches(cwd, sshRemoteId),
						gitService.getTags(cwd, sshRemoteId),
					]);
					gitRefsCacheTime = Date.now();
				}

				updateSessionWith(sessionId, (s) =>
					matchesGitTarget(s, expectedCwd, expectedSshRemoteId)
						? {
								...s,
								isGitRepo,
								gitBranches,
								gitTags,
								gitRefsCacheTime,
								...(sshRemoteId ? { sshConnectionFailed: false } : {}),
							}
						: s
				);
			} catch (error) {
				if (isExpectedBridgeError(error)) return;
				logger.warn(
					`[fetchGitInfoInBackground] Failed to fetch git info for session ${sessionId}:`,
					undefined,
					error
				);
				if (sshRemoteId) {
					updateSessionWith(sessionId, (s) =>
						matchesGitTarget(s, expectedCwd, expectedSshRemoteId)
							? { ...s, sshConnectionFailed: true }
							: s
					);
				}
			}
		},
		[]
	);

	// --- restoreSession ---
	const restoreSession = useCallback(async (session: Session): Promise<Session> => {
		try {
			// A tab collection persisted as a non-array would throw in every helper
			// below and then in the tab strip, so coerce it before anything reads it.
			session = withArrayTabCollections(session);
			// A closed tab stored for its running turn has no turn any more. One that is open as well
			// first hands over the rows only it received.
			session = withRestingOrphans(session);
			session = restoreClientSessionView(session);

			// Migration: tag snoozes parked before SnoozedTabEntry carried a kind.
			// An untagged entry falls through every per-kind switch, and the wake
			// path would clear the snooze without restoring the tab.
			session = migrateLegacySnoozedTabs(session);

			// No tree is restored, so no scan state may be either. Older builds
			// persisted `fileTreeLoadedCap`, which made the auto-loader skip the
			// empty tree and left the Files panel blank until a manual refresh.
			session = { ...session, ...unloadedFileTreeState() };

			// Migration: ensure projectRoot is set (for sessions created before this field was added)
			if (!session.projectRoot) {
				session = { ...session, projectRoot: session.cwd };
			}

			// A hosted agent's folder belongs to its host. Inventing a default here would
			// turn restoration into a shared settings edit on the next Federation sync.
			if (!session.autoRunFolderPath && session.projectRoot && !readLiftedTo(session.liftedTo)) {
				session = {
					...session,
					autoRunFolderPath: `${session.projectRoot}/${PLAYBOOKS_DIR}`,
				};
			}

			// Migration: ensure fileTreeAutoRefreshInterval is set (default 180s for legacy sessions)
			if (session.fileTreeAutoRefreshInterval == null) {
				logger.warn(
					`[restoreSession] Session missing fileTreeAutoRefreshInterval, defaulting to 180s`
				);
				session = { ...session, fileTreeAutoRefreshInterval: 180 };
			}

			// Migration: backfill createdAt for sessions persisted before the field
			// existed. Prefer the earliest known timestamp on the session's own
			// data (oldest tab, oldest log, oldest workLog entry) so the age
			// reflects something closer to reality than "today". Falls back to
			// Date.now() only when no historical timestamps are available.
			if (!session.createdAt) {
				const candidates: number[] = [];
				for (const tab of session.aiTabs ?? []) {
					if (tab.createdAt) candidates.push(tab.createdAt);
					const parkedFrom = readParkedTranscript(tab)?.firstAt;
					if (parkedFrom) candidates.push(parkedFrom);
					for (const log of tab.logs ?? []) {
						if (log.timestamp) candidates.push(log.timestamp);
					}
				}
				for (const item of session.workLog ?? []) {
					if (item.timestamp) candidates.push(item.timestamp);
				}
				const backfill = candidates.length > 0 ? Math.min(...candidates) : Date.now();
				session = { ...session, createdAt: backfill };
			}

			// An agent may legitimately have zero AI tabs as long as some other tab kind
			// is still open (the user closed the last chat but kept a terminal around).
			// Only a session with no tabs whatsoever is treated as data corruption -
			// recovering the zero-AI-tab case would wipe the tabs the user still has.
			const restoredTabCount =
				(session.aiTabs?.length ?? 0) +
				(session.filePreviewTabs?.length ?? 0) +
				(session.terminalTabs?.length ?? 0) +
				(session.browserTabs?.length ?? 0);
			if (restoredTabCount === 0) {
				logger.error(
					'[restoreSession] Session has no tabs of any kind - data corruption, creating default tab:',
					undefined,
					session.id
				);
				// The new tab copies the user's defaults, and settings load in parallel.
				await whenSettingsLoaded();
				const defaultTabId = generateId();
				return {
					...session,
					aiPid: -1,
					terminalPid: 0,
					state: 'error' as SessionState,
					isLive: false,
					liveUrl: undefined,
					aiTabs: [
						createBlankAiTab({
							id: defaultTabId,
							logs: [
								{
									id: generateId(),
									timestamp: Date.now(),
									source: 'system' as const,
									text: '⚠️ Session data was corrupted and has been recovered with a new tab.',
								},
							],
						}),
					],
					activeTabId: defaultTabId,
					filePreviewTabs: [],
					activeFileTabId: null,
					browserTabs: [],
					activeBrowserTabId: null,
					activeSketchTabId: null,
					unifiedTabOrder: [{ type: 'ai' as const, id: defaultTabId }],
					// Keep the stored closed tabs so Cmd+Shift+T can bring back what the
					// corrupted record lost.
					unifiedClosedTabHistory: restoreClosedTabHistory(session),
				};
			}

			// Normalize a missing aiTabs array so the rest of the app can keep calling
			// .find()/.map() on it. Zero AI tabs is a valid state; undefined is not.
			if (!session.aiTabs) {
				session = { ...session, aiTabs: [] };
			}

			// Fix inconsistency: activeFileTabId should only be set in AI mode.
			// If inputMode is 'terminal' but a file tab is still active, clear it to prevent
			// rendering a file preview without a tab bar (orphaned file preview bug).
			if (session.inputMode !== 'ai' && session.activeFileTabId) {
				logger.warn(
					`[restoreSession] Session has activeFileTabId='${session.activeFileTabId}' but inputMode='${session.inputMode}' - clearing orphaned file tab reference`
				);
				session = { ...session, activeFileTabId: null };
			}
			if (session.inputMode !== 'ai' && session.activeBrowserTabId) {
				logger.warn(
					`[restoreSession] Session has activeBrowserTabId='${session.activeBrowserTabId}' but inputMode='${session.inputMode}' - clearing orphaned browser tab reference`
				);
				session = { ...session, activeBrowserTabId: null };
			}

			// Detect and fix inputMode/toolType mismatch
			let correctedSession = { ...session };
			let aiAgentType = correctedSession.toolType;

			// If toolType is 'terminal', migrate to claude-code
			if (aiAgentType === 'terminal') {
				logger.warn(`[restoreSession] Session has toolType='terminal', migrating to claude-code`);
				aiAgentType = 'claude-code' as ToolType;
				correctedSession = {
					...correctedSession,
					toolType: 'claude-code' as ToolType,
				};

				const warningLog: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					text: '⚠️ Session migrated to use Claude Code agent.',
				};
				const activeTabIndex = correctedSession.aiTabs.findIndex(
					(tab) => tab.id === correctedSession.activeTabId
				);
				if (activeTabIndex >= 0) {
					correctedSession.aiTabs = correctedSession.aiTabs.map((tab, i) =>
						i === activeTabIndex ? { ...tab, logs: [...tab.logs, warningLog] } : tab
					);
				}
			}

			// Agent detection is deferred to background (see loadSessionsAndGroups)
			// to avoid blocking splash screen on slow SSH or binary lookups.
			// AI processes are NOT started during restore anyway - aiPid stays
			// at 0 until the user sends their first message.

			// Get SSH remote ID for remote git operations
			const sshRemoteId = getSessionSshRemoteId(correctedSession);

			const isRemoteSession = !!sshRemoteId;
			// A dormant Pianola (flag off) runs no git in its folder: it keeps the
			// persisted values until the flag comes back on.
			const isDormant = isAgentDormant(
				correctedSession,
				useSettingsStore.getState().encoreFeatures
			);

			// Trust persisted git metadata during startup so restoring N local agents
			// never blocks the splash screen behind 3*N git subprocess spawns.
			// Fresh git metadata is refreshed asynchronously in the background with
			// deduplication by cwd and bounded concurrency.
			const isGitRepo = correctedSession.isGitRepo ?? false;
			const gitBranches = correctedSession.gitBranches;
			const gitTags = correctedSession.gitTags;
			const gitRefsCacheTime = correctedSession.gitRefsCacheTime;
			void isRemoteSession;
			void isDormant;

			// Migration: ensure terminalTabs exists (may be empty - terminals are created on demand)
			if (!correctedSession.terminalTabs) {
				correctedSession = {
					...correctedSession,
					browserTabs: correctedSession.browserTabs || [],
					activeBrowserTabId: correctedSession.activeBrowserTabId ?? null,
					terminalTabs: [],
					activeTerminalTabId: null,
					// When unifiedTabOrder is undefined (legacy session), build it from AI+file tabs only.
					unifiedTabOrder: correctedSession.unifiedTabOrder ?? [
						...correctedSession.aiTabs.map((tab) => ({
							type: 'ai' as const,
							id: tab.id,
						})),
						...(correctedSession.filePreviewTabs || []).map((tab) => ({
							type: 'file' as const,
							id: tab.id,
						})),
						...(correctedSession.browserTabs || []).map((tab) => ({
							type: 'browser' as const,
							id: tab.id,
						})),
					],
				};
			}

			// Migration: ensure activeTerminalTabId is null if undefined
			if (correctedSession.activeTerminalTabId === undefined) {
				correctedSession = { ...correctedSession, activeTerminalTabId: null };
			}
			if (correctedSession.activeBrowserTabId === undefined) {
				correctedSession = { ...correctedSession, activeBrowserTabId: null };
			}

			// Persisted native Relay status is unverified. Fresh live Host updates
			// can reassert runtime; browser restoration attaches to the live Host.
			const relayRuntimeSource = isWebDesktop() ? 'live' : 'persisted';
			const resetAiTabs = correctedSession.aiTabs.map((tab) => ({
				...tab,
				...deriveRelayConversationRuntime(tab.relayConversation, relayRuntimeSource),
				// Clear any stranded naming-in-flight flag. The promise that would
				// reset it lives in the renderer and cannot survive a reload/restart,
				// so a tab whose generateTabName() call was interrupted would otherwise
				// stay isGeneratingName:true forever, permanently blocking the
				// namingNotInFlight guard in useInputProcessing from ever retrying.
				isGeneratingName: false,
			}));

			// Every terminal tab survives a restart: the shell is respawned fresh at
			// its cwd (re-running any startup command), and XTerminal writes the
			// saved scrollback back in above it. Only the PTY runtime state resets.
			// A remote reload (web-desktop) is not a host restart: its terminals keep
			// their live state.
			const resetTerminalTabs = isWebDesktop()
				? correctedSession.terminalTabs || []
				: (correctedSession.terminalTabs || []).map((tab) => ({
						...tab,
						pid: 0,
						ptyInitialized: false,
						state: 'idle' as const,
						exitCode: undefined,
					}));
			// A remote reload is not a host restart: preserve its live partitions.
			// Native restart still discards ephemeral partitions and rehydrates durable tabs.
			const resetBrowserTabs = isWebDesktop()
				? correctedSession.browserTabs || []
				: (correctedSession.browserTabs || [])
						.filter((tab) => !isEphemeralBrowserTab(tab))
						.map((tab) => rehydrateBrowserTab(tab, correctedSession.id));
			// Media no longer gets a file preview tab - it opens in the floating
			// player instead - so drop any left behind by an older build. Without
			// this they come back as a permanent "Binary File" card the user has to
			// close by hand. Local raster image tabs also use per-boot
			// `maestro-media://` URLs: keep them across restarts and refresh their
			// stale token URL so reopening the tab loads cleanly.
			const restorePersistedFileTab = async <
				T extends NonNullable<Session['filePreviewTabs']>[number],
			>(
				tab: T
			): Promise<T> => {
				// Never resurrect transient loading or error state from an earlier
				// session snapshot (e.g. quitting mid-reload), or evicted tabs stay
				// stuck loading forever because reloaders skip `isLoading: true`.
				const {
					isLoading: _isLoading,
					loadRequestId: _loadRequestId,
					loadError: _loadError,
					...cleanTab
				} = tab;
				const normalizedTab = (
					tab.isLoading !== undefined ||
					tab.loadRequestId !== undefined ||
					tab.loadError !== undefined
						? cleanTab
						: tab
				) as T;
				if (isMediaStreamUrl(normalizedTab.content)) {
					if (!normalizedTab.path) {
						return { ...normalizedTab, content: '', lastModified: 0 };
					}
					try {
						const refreshed = await window.maestro?.fs?.readFile?.(
							normalizedTab.path,
							normalizedTab.sshRemoteId
						);
						if (refreshed && (!isWebDesktop() || !isMediaStreamUrl(refreshed))) {
							return {
								...normalizedTab,
								content: refreshed,
								lastModified: normalizedTab.lastModified,
							};
						}
						return { ...normalizedTab, content: '', lastModified: 0 };
					} catch {
						return { ...normalizedTab, content: '', lastModified: 0 };
					}
				}
				return normalizedTab;
			};
			const restoredFilePreviewTabs = await Promise.all(
				(correctedSession.filePreviewTabs || [])
					.filter((tab) => {
						if (!isMediaStreamUrl(tab.content)) return true;
						const filename = tab.path || `${tab.name}${tab.extension}`;
						return isImageFile(filename);
					})
					.map(restorePersistedFileTab)
			);
			// Refresh expired per-boot `maestro-media://` URLs and strip stale
			// loading/error state inside snoozed file tabs and snoozed groups too,
			// so waking a snoozed image after restart loads cleanly.
			const restoredSnoozedTabs = correctedSession.snoozedTabs
				? await Promise.all(
						correctedSession.snoozedTabs.map(async (entry) => {
							if (entry.type === 'file') {
								const refreshedTab = await restorePersistedFileTab(entry.tab);
								return refreshedTab === entry.tab ? entry : { ...entry, tab: refreshedTab };
							}
							if (entry.type === 'group') {
								let changed = false;
								const refreshedMembers = await Promise.all(
									entry.members.map(async (member) => {
										if (member.type !== 'file') return member;
										const refreshedTab = await restorePersistedFileTab(member.tab);
										if (refreshedTab === member.tab) return member;
										changed = true;
										return { ...member, tab: refreshedTab };
									})
								);
								return changed ? { ...entry, members: refreshedMembers } : entry;
							}
							return entry;
						})
					)
				: correctedSession.snoozedTabs;
			const restoredSession = {
				...correctedSession,
				aiTabs: resetAiTabs,
				filePreviewTabs: restoredFilePreviewTabs,
				...(restoredSnoozedTabs !== undefined ? { snoozedTabs: restoredSnoozedTabs } : {}),
				browserTabs: resetBrowserTabs,
				terminalTabs: resetTerminalTabs,
			};
			Object.assign(restoredSession, getValidTabSelection(restoredSession));
			const repairedUnifiedTabOrder = getRepairedUnifiedTabOrder(restoredSession);

			// Auto-Resume On Limit: a limit pause is the one error state persistence
			// keeps (see prepareSessionForPersistence). Restore it as a live pause so
			// the Phase 3 coordinator's startup tick re-finds the session and resumes
			// the agent once its provider window reopens. IMPORTANT: only the agent
			// session + its persisted executionQueue resume - the in-memory Auto Run /
			// goal-run orchestration loop does NOT survive a restart, so on a cold
			// start the coordinator drives these through the standard queue-drain
			// resume path (the agent continues from its own transcript via --resume).
			// Every other error stays cleared below: a stale auth/crash error must not
			// resurrect a session into 'error' on launch.
			const isLimitPause =
				!!correctedSession.agentError &&
				correctedSession.agentErrorPaused === true &&
				isLimitError(correctedSession.agentError);

			// Harden tab groups against dangling layout leaves before the session
			// lands in the store: prune leaves whose tab no longer exists, collapse
			// resulting single-child splits, dissolve sub-two-pane groups (promoting
			// survivors), and clear a stale activeGroupId. A session with no groups
			// round-trips untouched. An agent saved with only hidden consult tabs (an
			// older build let the last file/terminal/browser close strand it there)
			// comes back with a blank AI chat instead of a chipless conversation.
			const normalizedSession = normalizeTabGroups({
				...restoredSession,
				aiPid: 0,
				terminalPid: 0,
				state: isLimitPause ? ('error' as SessionState) : ('idle' as SessionState),
				busySource: undefined,
				thinkingStartTime: undefined,
				currentCycleTokens: undefined,
				currentCycleBytes: undefined,
				statusMessage: undefined,
				isGitRepo,
				gitBranches,
				gitTags,
				gitRefsCacheTime,
				isLive: false,
				liveUrl: undefined,
				aiLogs: [],
				aiTabs: resetAiTabs,
				shellLogs: correctedSession.shellLogs,
				// A cold desktop start kills every consult process, so a turn still
				// waiting on one would hold its tab forever: release it with an
				// "interrupted" reply. A web-desktop reload is different - main kept
				// running and the consult with it, so the hold settles normally.
				executionQueue: releaseStoredTranslationHolds(
					isWebDesktop()
						? correctedSession.executionQueue || []
						: interruptConsultHolds(correctedSession.executionQueue || [])
				),
				activeTimeMs: correctedSession.activeTimeMs || 0,
				// Keep a limit pause live so auto-resume re-attaches; clear anything else.
				// `agentErrorTabId` rides through the spread above (persistence only keeps
				// it for limit pauses, so it's already undefined for everything else).
				agentError: isLimitPause ? correctedSession.agentError : undefined,
				agentErrorPaused: isLimitPause ? true : false,
				closedTabHistory: [],
				unifiedClosedTabHistory: restoreClosedTabHistory(correctedSession),
				unifiedTabOrder: repairedUnifiedTabOrder,
			});
			// The blank chat copies the user's defaults, and settings load in parallel.
			if (!agentHasVisibleTab(normalizedSession)) await whenSettingsLoaded();
			return applyRelayConversationRuntime(
				ensureAgentHasVisibleTab(normalizedSession),
				undefined,
				relayRuntimeSource
			);
		} catch (error) {
			logger.error(`Error restoring session ${session.id}:`, undefined, error);
			return {
				...withArrayTabCollections(session),
				aiPid: -1,
				terminalPid: 0,
				state: 'error' as SessionState,
				isLive: false,
				liveUrl: undefined,
			};
		}
	}, []);
	useEventListener(WEB_BRIDGE_RECONCILE_EVENT, (event: Event) => {
		const detail = (event as CustomEvent<WebBridgeReconcileDetail>).detail;
		if (!detail?.authoritative) {
			if (authoritativeRecoverySignal.current) return;
			deferredLoadsFailed.current.clear();
			if (!useSessionStore.getState().sessionsReadOk) retrySessionLoad.current();
			if (!useSessionStore.getState().groupsLoaded) {
				void window.maestro.groups
					.getAll()
					.then((savedGroups) => {
						setGroups(savedGroups && savedGroups.length > 0 ? savedGroups : []);
						useSessionStore.setState({ groupPersistenceBaseline: savedGroups || [] });
						setGroupsLoaded(true);
					})
					.catch(() => {});
			}
			void loadActiveDeferredContent();
			// Failed submit probes can request recovery repeatedly while the host
			// is still answering the first read. Keep one pass in flight and retain
			// one follow-up so the latest request still gets a fresh process table.
			if (runtimeReconciliation.current) {
				runtimeReconciliation.current.requested = true;
				return;
			}
			const reconciliation = { controller: new AbortController(), requested: false };
			runtimeReconciliation.current = reconciliation;
			const { signal } = reconciliation.controller;
			void (async () => {
				try {
					do {
						reconciliation.requested = false;
						await reattachLiveAiTurns(signal);
						signal.throwIfAborted();
						await refreshWebRuntime(signal);
					} while (reconciliation.requested && !signal.aborted);
				} finally {
					// Release ownership in the same microtask as the loop decision.
					// An event after this point must start a fresh pass, not set a
					// follow-up flag on a loop that has already finished.
					if (runtimeReconciliation.current === reconciliation)
						runtimeReconciliation.current = null;
				}
			})().catch((error) => {
				if (!signal.aborted && !isExpectedBridgeError(error)) {
					logger.warn('Failed to reconcile host runtime', 'Sessions', error);
					captureException(error, { tags: { operation: 'reconcileHostRuntime' } });
				}
			});
			return;
		}
		// An older ordinary read must not overwrite the authoritative snapshot
		// when it eventually answers, or survive this hook being unmounted.
		runtimeReconciliation.current?.controller.abort();
		runtimeReconciliation.current = null;
		detail.waitUntil(
			(async () => {
				const { signal } = detail;
				authoritativeRecoverySignal.current = signal;
				const invalidateDeferredReads = () => {
					if (authoritativeRecoverySignal.current !== signal) return;
					deferredLoadGeneration.current++;
					deferredLoadsInFlight.current.clear();
					deferredLoadsFailed.current.clear();
				};
				invalidateDeferredReads();
				signal.addEventListener('abort', invalidateDeferredReads, { once: true });
				try {
					signal.throwIfAborted();
					useSessionStore.setState((state) => ({
						sessionReconciliationGeneration: state.sessionReconciliationGeneration + 1,
					}));
					const [savedSessions, groups, autoRuns] = await Promise.all([
						window.maestro.sessions.getBootstrap(),
						window.maestro.groups.getAll(),
						window.maestro.web.getAutoRunStates(),
						loadAllSettings(),
					]);
					signal.throwIfAborted();
					if (savedSessions.some((session) => session.deferredContent?.ownerUnavailable))
						throw new BridgeTransportError(
							'Host owner snapshot unavailable; current workflow retained',
							'BRIDGE_RECOVERY_PENDING',
							'read-only',
							'sessions:getBootstrap'
						);
					let recoverySessions = rebasePendingSessionChanges(savedSessions);
					const knownIds = new Set(
						useSessionStore.getState().sessions.map((session) => session.id)
					);
					const additions = new Map(
						(
							await Promise.all(
								recoverySessions.filter((session) => !knownIds.has(session.id)).map(restoreSession)
							)
						).map((session) => [session.id, session])
					);
					signal.throwIfAborted();
					// Restoring new host agents yields; retain edits made during that wait.
					recoverySessions = rebasePendingSessionChanges(savedSessions);
					deferredLoadGeneration.current++;
					deferredLoadsInFlight.current.clear();
					deferredLoadsFailed.current.clear();
					useSessionStore.setState((state) => {
						const existing = new Map(state.sessions.map((session) => [session.id, session]));
						const sessions = recoverySessions.flatMap((host: Session) => {
							const current = existing.get(host.id) ?? additions.get(host.id);
							if (!current) return [];
							const merged = mergeSessionPersistenceChanges(host, current, current, true, false);
							const tabs = new Map(current.aiTabs.map((tab) => [tab.id, tab]));
							const hostTabs = new Map(host.aiTabs.map((tab) => [tab.id, tab]));
							const recoveredTabs = [
								...merged.aiTabs,
								...current.aiTabs.filter(
									(tab) => ownWizardState(tab)?.isActive && !hostTabs.has(tab.id)
								),
							];
							// The host owns the shared strip. Keep a local editor with unsaved work
							// even when its tab was closed on the desktop during the disconnect.
							const loaded = new Map(current.filePreviewTabs.map((tab) => [tab.id, tab]));
							const editors = new Map(
								current.filePreviewTabs
									.filter((tab) => tab.editContent !== undefined)
									.map((tab) => [tab.id, tab])
							);
							const filePreviewTabs = (merged.filePreviewTabs ?? []).map((tab) => {
								const editor = editors.get(tab.id);
								editors.delete(tab.id);
								if (editor) return editor;
								// A preview over the persistence limit is saved without its bytes, and
								// nothing reloads it here until the file changes. Keep the bytes this
								// client already loaded for the same file, with the modification time
								// they were read at, so a newer file still reloads. Also never retain
								// a desktop-only `maestro-media://` URL on web desktop.
								const mine = loaded.get(tab.id);
								const unusableStreamUrl = isWebDesktop() && isMediaStreamUrl(tab.content);
								if (
									mine &&
									mine.path === tab.path &&
									(tab.content === '' || unusableStreamUrl) &&
									mine.content !== '' &&
									(!isWebDesktop() || !isMediaStreamUrl(mine.content))
								) {
									return {
										...tab,
										content: mine.content,
										lastModified: mine.lastModified,
										...(tab.contentEvicted ? { contentEvicted: false } : {}),
									};
								}
								return unusableStreamUrl
									? {
											...tab,
											content: '',
											lastModified: 0,
											...(tab.path ? { contentEvicted: true } : {}),
										}
									: tab;
							});
							const updated = {
								...merged,
								// These are live client workflows, not persisted host metadata.
								wizardState: current.wizardState,
								filePreviewTabs: [...filePreviewTabs, ...editors.values()],
								filePreviewHistory: current.filePreviewHistory,
								filePreviewHistoryIndex: current.filePreviewHistoryIndex,
								fileTree: current.fileTree,
								fileExplorerExpanded: current.fileExplorerExpanded,
								fileExplorerScrollPos: current.fileExplorerScrollPos,
								unifiedClosedTabHistory: current.unifiedClosedTabHistory,
								closedTabHistory: current.closedTabHistory,
								autoRunSelectedFile: current.autoRunSelectedFile,
								autoRunContent: current.autoRunContent,
								autoRunContentVersion: current.autoRunContentVersion,
								autoRunMode: current.autoRunMode,
								autoRunEditScrollPos: current.autoRunEditScrollPos,
								autoRunPreviewScrollPos: current.autoRunPreviewScrollPos,
								autoRunCursorPosition: current.autoRunCursorPosition,
								// The snapshot replaces old rows; the bridge queues newer host deltas.
								shellLogs: host.deferredContent?.commands ? current.shellLogs : host.shellLogs,
								agentCommands: host.agentCommands,
								aiCommandHistory: host.aiCommandHistory,
								aiTabs: recoveredTabs.map((tab) => {
									const previous = tabs.get(tab.id);
									return previous
										? {
												...tab,
												logs: host.deferredContent?.tabIds.includes(tab.id)
													? previous.logs
													: (hostTabs.get(tab.id)?.logs ?? previous.logs),
												// A wizard run here is live; a mirrored one is the host's to say.
												wizardState: ownWizardState(previous) ?? tab.wizardState,
												scrollTop: previous.scrollTop,
											}
										: { ...tab, inputValue: '', stagedImages: [] };
								}),
								deferredContent: host.deferredContent,
							};
							Object.assign(updated, getValidTabSelection(updated, current));
							updated.unifiedTabOrder = getRepairedUnifiedTabOrder(updated);
							return [normalizeTabGroups(foldParkedIntoOpenTabs(updated))];
						});
						return {
							sessions,
							groups,
							groupPersistenceBaseline: groups,
							groupsLoaded: true,
							sessionsReadOk: true,
							activeSessionId: sessions.some((session) => session.id === state.activeSessionId)
								? state.activeSessionId
								: (sessions[0]?.id ?? ''),
						};
					});
					// Record applied host metadata before deferred reads can fail. Otherwise a
					// retry mistakes it for an unsent local edit. Transport readiness still
					// fences writes until conversations and runtime finish recovering.
					window.dispatchEvent(
						new CustomEvent<SessionPersistenceBaseline>(SESSION_PERSISTENCE_BASELINE_EVENT, {
							detail: { sessions: savedSessions, recovered: true },
						})
					);
					// Group-chat inventory is independent of session authority. In the
					// browser it refreshes on connected, outside the recovery read budget.
					void refreshGroupChats(signal);
					applyAutoRunMirrorSnapshot(autoRuns);
					if (!(await loadActiveDeferredContent(true)))
						throw new Error('Visible host conversation recovery failed');
					signal.throwIfAborted();
					await reattachLiveAiTurns(signal, true);
					await refreshWebRuntime(signal);
					signal.throwIfAborted();
					dehydrateInactiveWebSessions();
				} finally {
					signal.removeEventListener('abort', invalidateDeferredReads);
					if (authoritativeRecoverySignal.current === signal)
						authoritativeRecoverySignal.current = null;
				}
			})()
		);
	});

	// --- Session & group loading effect ---
	// Use a ref to prevent duplicate execution in React Strict Mode
	const sessionLoadStarted = useRef(false);
	const sessionLoadInFlight = useRef(false);
	useEffect(() => {
		if (sessionLoadStarted.current) {
			return;
		}
		sessionLoadStarted.current = true;

		const loadSessionsAndGroups = async () => {
			if (sessionLoadInFlight.current) return;
			sessionLoadInFlight.current = true;
			const generation = deferredLoadGeneration.current;
			setSessionsLoaded(false);
			try {
				window.__updateSplash?.(50, 'Seating the musicians...');
				const runtimeSnapshots = new Map<string, SessionRuntimeSnapshot>();
				// Fire independent boot reads in parallel (each isolated so a groups or
				// groupChat read failure never discards loaded sessions).
				const sessionsPromise = isWebDesktop()
					? window.maestro.sessions.getBootstrap().then((rows) =>
							rows.map(({ transcriptSnapshots, ...session }) => {
								for (const snapshot of transcriptSnapshots ?? []) {
									if (snapshot.sessionId === session.id && !snapshot.tabId)
										runtimeSnapshots.set(session.id, snapshot);
								}
								return session;
							})
						)
					: window.maestro.sessions.getAll();
				const activeSessionIdPromise = readPersistedActiveSessionId().catch(() => '');
				const groupsPromise = window.maestro.groups
					.getAll()
					.then((groups) => ({ ok: true as const, groups }))
					.catch((error) => ({ ok: false as const, error }));
				const groupChatsPromise = window.maestro.groupChat
					.list()
					.then((groupChats) => ({ ok: true as const, groupChats }))
					.catch((error) => ({ ok: false as const, error }));

				const [savedSessions, savedActiveSessionId, groupsResult, groupChatsResult] =
					await Promise.all([
						sessionsPromise,
						activeSessionIdPromise,
						groupsPromise,
						groupChatsPromise,
					]);
				if (generation !== deferredLoadGeneration.current) return;

				window.dispatchEvent(
					new CustomEvent<SessionPersistenceBaseline>(SESSION_PERSISTENCE_BASELINE_EVENT, {
						detail: { sessions: savedSessions ?? [] },
					})
				);
				// Handle sessions
				if (savedSessions && savedSessions.length > 0) {
					const restoredSessions = await Promise.all(
						savedSessions.map(async (session) => {
							const restored = await restoreSession(session);
							const snapshot = runtimeSnapshots.get(session.id);
							if (!snapshot) return restored;
							const hydrated = applyRuntime(restored, snapshot);
							return { ...hydrated, unifiedTabOrder: getRepairedUnifiedTabOrder(hydrated) };
						})
					);
					if (generation !== deferredLoadGeneration.current) return;
					setSessions(restoredSessions);

					// Drop saved scrollback for terminals that no longer exist (closed
					// tabs, deleted agents). Only after a successful load - pruning
					// against an empty list would wipe every snapshot.
					if (isLifecycleOwner) {
						window.maestro.terminalScrollback
							.prune(collectTerminalScrollbackKeys(restoredSessions))
							.catch((err) => {
								logger.warn('[Restore] Failed to prune terminal scrollback:', undefined, err);
							});
					}
					const requestedTabId = takeRequestedActiveTabId();
					if (savedActiveSessionId && restoredSessions.find((s) => s.id === savedActiveSessionId)) {
						// A deep link can name the tab too. Focus it before the agent, so the
						// deferred load fetches that conversation and not the stored tab's.
						if (requestedTabId) {
							updateSessionWith(savedActiveSessionId, (s) =>
								s.aiTabs.some((tab) => tab.id === requestedTabId)
									? focusAiTabInSession(s, requestedTabId)
									: s
							);
						}
						// Saved ID is valid - hydrate locally without writing back to disk
						hydrateActiveSessionId(savedActiveSessionId);
					} else if (restoredSessions[0]?.id) {
						// Saved ID is stale or missing - persist the fallback so it
						// doesn't retry the invalid ID on next launch
						setActiveSessionId(restoredSessions[0].id);
					}
					// A partial browser bootstrap is safe only because the main write
					// boundary preserves every field marked deferred.
					setSessionsReadOk(true);

					// Put back the busy indicators for agents main is still running.
					void reattachLiveAiTurns();

					// Background tasks: deduplicated agent validation + bounded/deduplicated
					// git metadata refresh. Runs after splash hides so startup stays instant.
					const { encoreFeatures } = useSettingsStore.getState();
					const sessionsByAgentKey = new Map<
						string,
						{ toolType: string; sshRemoteId: string | undefined; sessionIds: string[] }
					>();
					const gitTargetsByKey = new Map<
						string,
						{ cwd: string; sshRemoteId: string | undefined; sessionIds: string[] }
					>();

					// On web-desktop / Maestro Lite, the desktop host already validated
					// agent availability and SSH git repos; avoid firing 600ms+ SSH probes
					// from the browser during cold boot.
					if (!isWebDesktop()) {
						for (const session of restoredSessions) {
							if (isAgentDormant(session, encoreFeatures) || isPairedStationSession(session)) {
								continue;
							}
							const sshRemoteId = getSessionSshRemoteId(session);

							const agentKey = `${session.toolType}::${sshRemoteId ?? ''}`;
							const existingAgent = sessionsByAgentKey.get(agentKey);
							if (existingAgent) {
								existingAgent.sessionIds.push(session.id);
							} else {
								sessionsByAgentKey.set(agentKey, {
									toolType: session.toolType,
									sshRemoteId,
									sessionIds: [session.id],
								});
							}

							const gitKey = `${sshRemoteId ?? 'local'}::${session.cwd}`;
							const existingGit = gitTargetsByKey.get(gitKey);
							if (existingGit) {
								existingGit.sessionIds.push(session.id);
							} else {
								gitTargetsByKey.set(gitKey, {
									cwd: session.cwd,
									sshRemoteId,
									sessionIds: [session.id],
								});
							}
						}
					}

					// Validate each unique (toolType, sshRemoteId) ONCE and fan out to all matching sessions.
					for (const { toolType, sshRemoteId, sessionIds } of sessionsByAgentKey.values()) {
						if (sessionIds.length === 1) {
							void validateAgentInBackground(sessionIds[0], toolType, sshRemoteId);
						} else {
							void window.maestro.agents
								.get(toolType, sshRemoteId)
								.then((agent) => {
									if (generation !== deferredLoadGeneration.current) return;
									if (!agent) {
										logger.error(
											`[validateAgentInBackground] Agent not found for toolType: ${toolType}`
										);
										const idSet = new Set(sessionIds);
										setSessions((prev) =>
											prev.map((s) =>
												idSet.has(s.id) &&
												s.toolType === toolType &&
												getSessionSshRemoteId(s) === sshRemoteId
													? { ...s, aiPid: -1, state: 'error' as SessionState }
													: s
											)
										);
									}
								})
								.catch((err) => {
									if (isExpectedBridgeError(err)) return;
									logger.warn(
										`[validateAgentInBackground] Agent validation failed for ${toolType}:`,
										undefined,
										err
									);
								});
						}
					}

					// Refresh git info for unique (sshRemoteId, cwd) targets with bounded concurrency (4)
					// so dozens of local agents do not spawn 100+ git processes at once on Windows.
					const gitTargets = [...gitTargetsByKey.values()];
					if (gitTargets.length > 0) {
						void (async () => {
							const CONCURRENCY = 4;
							let cursor = 0;
							const runWorker = async () => {
								while (cursor < gitTargets.length) {
									if (generation !== deferredLoadGeneration.current) return;
									const target = gitTargets[cursor++];
									const idSet = new Set(target.sessionIds);
									const stillRelevant = useSessionStore
										.getState()
										.sessions.some(
											(s) => idSet.has(s.id) && matchesGitTarget(s, target.cwd, target.sshRemoteId)
										);
									if (!stillRelevant) continue;
									if (target.sessionIds.length === 1 && target.sshRemoteId) {
										await fetchGitInfoInBackground(
											target.sessionIds[0],
											target.cwd,
											target.sshRemoteId,
											true
										);
										continue;
									}
									try {
										const isGitRepo = await gitService.isRepo(target.cwd, target.sshRemoteId);
										let gitBranches: string[] | undefined;
										let gitTags: string[] | undefined;
										let gitRefsCacheTime: number | undefined;
										if (isGitRepo) {
											[gitBranches, gitTags] = await Promise.all([
												gitService.getBranches(target.cwd, target.sshRemoteId),
												gitService.getTags(target.cwd, target.sshRemoteId),
											]);
											gitRefsCacheTime = Date.now();
										}
										if (generation !== deferredLoadGeneration.current) return;
										setSessions((prev) =>
											prev.map((s) =>
												idSet.has(s.id) && matchesGitTarget(s, target.cwd, target.sshRemoteId)
													? {
															...s,
															isGitRepo,
															gitBranches,
															gitTags,
															gitRefsCacheTime,
															...(target.sshRemoteId ? { sshConnectionFailed: false } : {}),
														}
													: s
											)
										);
									} catch (error) {
										if (isExpectedBridgeError(error)) continue;
										if (generation !== deferredLoadGeneration.current) return;
										logger.warn(
											`[fetchGitInfoInBackground] Failed to fetch git info for ${target.cwd}:`,
											undefined,
											error
										);
										if (target.sshRemoteId) {
											setSessions((prev) =>
												prev.map((s) =>
													idSet.has(s.id) && matchesGitTarget(s, target.cwd, target.sshRemoteId)
														? { ...s, sshConnectionFailed: true }
														: s
												)
											);
										}
									}
								}
							};
							await Promise.all(
								Array.from({ length: Math.min(CONCURRENCY, gitTargets.length) }, () => runWorker())
							);
						})();
					}
				} else {
					setSessions([]);
					setSessionsReadOk(true);
					// No sessions means no file tree to load - unblock splash immediately
					useSessionStore.getState().setInitialFileTreeReady(true);
				}

				if (groupsResult.ok) {
					const savedGroups = groupsResult.groups;
					setGroups(savedGroups && savedGroups.length > 0 ? savedGroups : []);
					useSessionStore.setState({ groupPersistenceBaseline: savedGroups || [] });
					setGroupsLoaded(true);
				} else {
					logger.error(
						'Failed to load groups - group saving disabled for this session:',
						undefined,
						groupsResult.error
					);
				}

				if (groupChatsResult.ok) {
					setGroupChats(groupChatsResult.groupChats || []);
				} else {
					logger.error('Failed to load group chats:', undefined, groupChatsResult.error);
					setGroupChats([]);
				}
			} catch (e) {
				logger.error(
					'Failed to load sessions - session saving disabled for this run:',
					undefined,
					e
				);
				// Keep any tree already in memory. A failed read is not evidence that
				// the store is empty, and sessionsReadOk stays false until a retry works.
				// Deliberately NOT setGroups([]) here. The group registry is read in
				// its own try above; wiping it on an unrelated session failure is the
				// same "unverified empty becomes truth" bug one level up.
				// Error loading sessions - no file tree to wait for
				useSessionStore.getState().setInitialFileTreeReady(true);
			} finally {
				// Mark initial load as complete to enable persistence
				initialLoadComplete.current = true;

				// Mark sessions as loaded for splash screen coordination
				setSessionsLoaded(true);
				sessionLoadInFlight.current = false;
			}
		};
		retrySessionLoad.current = () => void loadSessionsAndGroups();
		void loadSessionsAndGroups();
	}, []);

	// --- Peer client sync ---
	// Agents another client (a second window, a web-desktop browser tab) creates
	// or closes land here, restored through the same pass as a disk load. Wired
	// from this hook because `restoreSession` is what prepares them.
	useSessionLifecycleSync(restoreSession, reattachLiveAiTurns);

	return {
		initialLoadComplete,
		restoreSession,
		fetchGitInfoInBackground,
	};
}
