import { tabHasTranscript } from '../../../shared/parkedTranscript';
import {
	resolveHistorySession,
	translationSessionTabs,
} from '../../../shared/maestro-lib/translation/session';
import {
	updateProviderSlot,
	type NativeSessionBinding,
} from '../../../shared/maestro-lib/agents/providerSwap';
import { useCallback, useRef } from 'react';
import type {
	Session,
	LogEntry,
	UsageStats,
	ThinkingMode,
	HistoryEntryType,
	ToolType,
} from '../../types';
import { useSessionStore, selectSessionById, selectActiveSession } from '../../stores/sessionStore';
import { focusAiTabInSession, createTab, getActiveTab } from '../../utils/tabHelpers';
import { generateId } from '../../utils/ids';
import { resumesOnHost } from '../../services/hostedTurns';
import { buildSharedHistoryContext } from '../../utils/sessionHelpers';
import { resolveSessionProjectPath } from '../../components/AgentSessionsBrowser/utils/sessionProjectPath';
import type { RightPanelHandle } from '../../components/RightPanel';
import { logger } from '../../utils/logger';
import { isSynopsisRequest } from '../../utils/transcriptMessages';
import {
	resolveTabProvider,
	resolveTurnProvider,
	switchTabProviderFor,
} from '../../utils/providerTabSessions';
import {
	loadResumableSession,
	matchesNativeSessionBinding,
	requiresNativeOwnership,
	resumeSelectionKey,
	SessionResumeRefusedError,
} from '../../services/resumableSession';

// Re-exported from its shared home so existing importers keep working; the
// scroll-to-top history backfill needs the same filter.
export { isSynopsisRequest };

/**
 * History entry for the addHistoryEntry function.
 */
export interface HistoryEntryInput {
	type: HistoryEntryType;
	summary: string;
	fullResponse?: string;
	agentSessionId?: string;
	/** Native owner supplied by a background turn when its tab is unavailable. */
	provider?: ToolType;
	usageStats?: UsageStats;
	/** Optional override for background operations (prevents cross-agent bleed) */
	sessionId?: string;
	/**
	 * Which AI tab the turn ran in. Carried so main can attribute the entry to
	 * the Web Login account that STARTED the turn - the account is known only at
	 * spawn time, and main keys what it noted by agent + tab.
	 */
	tabId?: string;
	/** Optional override for background operations (prevents cross-agent bleed) */
	projectPath?: string;
	/** Optional override for background operations (prevents cross-agent bleed) */
	sessionName?: string;
	/** Whether the operation succeeded (false for errors/failures) */
	success?: boolean;
	/** Task execution time in milliseconds */
	elapsedTimeMs?: number;
	/** Context usage percentage from the agent run (used when activeSession context isn't available) */
	contextUsage?: number;
	/**
	 * Claude-only, per-turn token source override. When omitted, it's resolved from
	 * the entry's session `claudeInteractive` mode. Background/Auto Run/Cue callers
	 * can set it explicitly to stamp the source they ran under.
	 */
	tokenSource?: 'interactive' | 'api';
	/** Claude-only, per-turn token source reason override. See {@link tokenSource}. */
	tokenSourceReason?: 'auto' | 'limit';
	/**
	 * Cross-agent attribution: the calling agent's display name, stamped when this
	 * entry records a consult the agent answered (so its History shows who
	 * consulted it).
	 */
	sourceAgentName?: string;
	/** The computer the turn was sent from, when that is not this one. */
	hostname?: string;
}

/**
 * Dependencies for the useAgentSessionManagement hook.
 */
export interface UseAgentSessionManagementDeps {
	/** Synchronous session-store action; the updater must finish before this returns. */
	setSessions: ReturnType<typeof useSessionStore.getState>['setSessions'];
	/** Agent session ID setter */
	setActiveAgentSessionId: (id: string | null) => void;
	/** Agent sessions browser open state setter */
	setAgentSessionsOpen: (open: boolean) => void;
	/** Ref to the right panel for refreshing history */
	rightPanelRef: React.RefObject<RightPanelHandle | null>;
	/** Default value for saveToHistory on new tabs */
	defaultSaveToHistory: boolean;
	/** Default value for showThinking on new tabs */
	defaultShowThinking: ThinkingMode;
	/** Flash notification callback for user feedback */
	showFlash?: (message: string) => void;
}

/**
 * Return type for useAgentSessionManagement hook.
 */
export interface UseAgentSessionManagementReturn {
	/** Add a history entry for the current session */
	addHistoryEntry: (entry: HistoryEntryInput) => Promise<void>;
	/** Ref to addHistoryEntry for use in callbacks that need latest version */
	addHistoryEntryRef: React.MutableRefObject<((entry: HistoryEntryInput) => Promise<void>) | null>;
	/** Jump to a specific agent session in the browser */
	handleJumpToAgentSession: (agentSessionId: string) => void;
	/**
	 * Resume a Agent session, opening as a new tab or switching to existing.
	 * Resolves to `true` when a tab was opened or switched, `false` when the
	 * session could not be loaded (e.g. aged out / no longer on disk) so callers
	 * can offer recovery (such as removing a stale star).
	 */
	handleResumeSession: (
		agentSessionId: string,
		providedMessages?: LogEntry[],
		sessionName?: string,
		starred?: boolean,
		usageStats?: UsageStats,
		projectPath?: string,
		opts?: ResumeSessionOptions
	) => Promise<boolean>;
}

/**
 * Optional behavior overrides for {@link UseAgentSessionManagementReturn.handleResumeSession}.
 */
export interface ResumeSessionOptions {
	/** Explicit native owner supplied by a provider-scoped browser or History record. */
	provider?: ToolType;
	/**
	 * Caller admission, checked before loading and at each mutation boundary.
	 * The final updater check receives the exact proposed session so callers can
	 * recognize this resume's own focus commit. Do not mutate it or the store.
	 */
	canResume?: (nextSession?: Session) => boolean;
	/** Immutable ownership of the selected history record, when observed. */
	nativeSessionBinding?: NativeSessionBinding;
	/**
	 * Resume into a specific Maestro agent (Session.id) resolved fresh from the
	 * store, rather than the current active session. Required when jumping
	 * across agents (e.g. the Left Bar "Starred Sessions" list), where the target
	 * agent isn't the one currently active.
	 */
	targetSessionId?: string;
	/**
	 * Skip the built-in flash when the session can't be loaded. Lets the caller
	 * present its own recovery UI (e.g. "this session aged out, remove the star?")
	 * instead of a transient message.
	 */
	suppressUnavailableFlash?: boolean;
}

/**
 * Hook for Agent-specific session operations.
 *
 * Handles:
 * - Adding history entries with session metadata
 * - Jumping to Agent sessions in the browser
 * - Resuming saved Agent sessions as tabs
 *
 * The active session is not passed in as a dep; each callback resolves it
 * fresh from the store (`selectActiveSession(useSessionStore.getState())`) at
 * call time, so callers never risk acting on a stale closure value.
 *
 * @param deps - Hook dependencies
 * @returns Session management functions and refs
 */
export function useAgentSessionManagement(
	deps: UseAgentSessionManagementDeps
): UseAgentSessionManagementReturn {
	const {
		setSessions,
		setActiveAgentSessionId,
		setAgentSessionsOpen,
		rightPanelRef,
		defaultSaveToHistory,
		defaultShowThinking,
		showFlash,
	} = deps;

	// Refs for functions that need to be accessed from other callbacks
	const addHistoryEntryRef = useRef<((entry: HistoryEntryInput) => Promise<void>) | null>(null);
	const resumeRequestId = useRef(0);

	/**
	 * Add a history entry for a session.
	 * Uses provided session info or falls back to active session.
	 */
	const addHistoryEntry = useCallback(
		async (entry: HistoryEntryInput) => {
			const storeState = useSessionStore.getState();
			const activeSession = selectActiveSession(storeState);
			// The agent this entry BELONGS to, which is not the one on screen: a
			// turn that finishes in the background names its own agent, and every
			// per-agent fact below (token source, SSH history mirror) must come
			// from that agent rather than from whatever the user is looking at.
			const entrySession = entry.sessionId
				? selectSessionById(entry.sessionId)(storeState)
				: activeSession;

			// Use provided values or fall back to activeSession
			const targetSessionId = entry.sessionId || activeSession?.id;
			const targetProjectPath = entry.projectPath || activeSession?.cwd;

			if (!targetSessionId || !targetProjectPath) return;

			// Get session name from entry, or from active tab if using activeSession
			let sessionName = entry.sessionName;
			if (!sessionName && activeSession && !entry.sessionId) {
				const activeTab = getActiveTab(activeSession);
				sessionName = activeTab?.name ?? undefined;
			}

			const shouldIncludeContextUsage = !entry.sessionId || entry.sessionId === activeSession?.id;

			const entryTab = entrySession
				? translationSessionTabs(entrySession).find((tab) =>
						entry.tabId
							? tab.id === entry.tabId
							: entry.agentSessionId
								? tab.agentSessionId === entry.agentSessionId ||
									tab.turnSessionId === entry.agentSessionId
								: tab.id === entrySession.activeTabId
					)
				: undefined;
			const provider =
				entry.provider ??
				(entrySession && entryTab ? resolveTurnProvider(entryTab, entrySession) : undefined);

			// Resolve the Claude token source for this turn. Token source belongs on
			// the ENTRY, not the agent: a Dynamic-mode agent flips between TUI and API
			// across turns, so we snapshot the resolved mode at write time. An explicit
			// override from the caller (background/Auto Run/Cue) always wins; otherwise
			// read the resolved session's live `claudeInteractive`. For Claude Code we
			// always emit a token source: when `claudeInteractive` is absent the turn
			// ran the default `claude --print` (API) path - the adaptive/maestro-p
			// machinery only writes that field when it engages, so absence means API.
			// Non-Claude agents get no field at all.
			const tokenSourceFields = (() => {
				if (entry.tokenSource) {
					return {
						tokenSource: entry.tokenSource,
						...(entry.tokenSourceReason ? { tokenSourceReason: entry.tokenSourceReason } : {}),
					};
				}
				if (entrySession && (provider ?? entrySession.toolType) === 'claude-code') {
					const ci = entrySession.claudeInteractive;
					return {
						tokenSource: ci?.mode ?? 'api',
						...(ci?.modeReason ? { tokenSourceReason: ci.modeReason } : {}),
					};
				}
				return {};
			})();

			await window.maestro.history.add(
				{
					id: generateId(),
					type: entry.type,
					timestamp: Date.now(),
					summary: entry.summary,
					fullResponse: entry.fullResponse,
					agentSessionId: entry.agentSessionId,
					...(provider ? { provider } : {}),
					sessionId: targetSessionId,
					// Lets main resolve which Web Login account started this turn.
					...(entry.tabId ? { tabId: entry.tabId } : {}),
					sessionName: sessionName,
					projectPath: targetProjectPath,
					// Claude-only per-turn token source (TUI vs API); omitted otherwise
					...tokenSourceFields,
					// Prefer active session's live context percentage; fall back to entry's own estimate
					...(() => {
						const ctx = shouldIncludeContextUsage
							? (activeSession?.contextUsage ?? entry.contextUsage)
							: entry.contextUsage;
						return ctx != null ? { contextUsage: ctx } : {};
					})(),
					// Only include usageStats if explicitly provided (per-task tracking)
					// Never use cumulative session stats - they're lifetime totals
					usageStats: entry.usageStats,
					// Pass through success field for error/failure tracking
					success: entry.success,
					// Pass through task execution time
					elapsedTimeMs: entry.elapsedTimeMs,
					// Cross-agent attribution: which agent consulted this one (if any)
					...(entry.sourceAgentName ? { sourceAgentName: entry.sourceAgentName } : {}),
					...(entry.hostname ? { hostname: entry.hostname } : {}),
				},
				// Keyed on the entry's OWN agent. Building this from the active
				// session mirrored every background agent's entries into the SSH
				// host of whichever agent happened to be on screen, and dropped
				// the mirror for an SSH agent that finished while off screen.
				buildSharedHistoryContext(entrySession)
			);

			// Refresh history panel to show the new entry
			rightPanelRef.current?.refreshHistoryPanel();
		},
		[rightPanelRef]
	);

	/**
	 * Jump to a specific agent session in the agent sessions browser.
	 */
	const handleJumpToAgentSession = useCallback(
		(agentSessionId: string) => {
			const activeSession = selectActiveSession(useSessionStore.getState());

			// Set the agent session ID and load its messages
			if (activeSession) {
				setActiveAgentSessionId(agentSessionId);
				// Open the agent sessions browser to show the selected session
				setAgentSessionsOpen(true);
			}
		},
		[setActiveAgentSessionId, setAgentSessionsOpen]
	);

	/**
	 * Resume an agent session - opens as a new tab or switches to existing tab.
	 * Loads messages from the session and looks up metadata (starred, name).
	 */
	const handleResumeSession = useCallback(
		async (
			agentSessionId: string,
			providedMessages?: LogEntry[],
			sessionName?: string,
			starred?: boolean,
			usageStats?: UsageStats,
			projectPath?: string,
			opts?: ResumeSessionOptions
		): Promise<boolean> => {
			const requestId = ++resumeRequestId.current;
			if (opts?.canResume?.() === false) return false;
			// Resolve the agent to resume into. When a targetSessionId is provided
			// (cross-agent jump, e.g. starred sessions), read it fresh from the store
			// by id. Otherwise fall back to the current active session, also resolved
			// fresh so it can't be a stale closure value.
			const activeSession = selectActiveSession(useSessionStore.getState());
			const targetSession = opts?.targetSessionId
				? (selectSessionById(opts.targetSessionId)(useSessionStore.getState()) ?? null)
				: activeSession;
			// Need a session for tab management. A named owner that is not here (an
			// agent since deleted, or shared History from another Maestro host)
			// would otherwise refuse with nothing on screen.
			if (!targetSession) {
				if (opts?.targetSessionId && !opts.suppressUnavailableFlash)
					showFlash?.("Cannot reopen this conversation: its agent isn't on this machine");
				return false;
			}
			const selectionKey = resumeSelectionKey(targetSession);
			const selectionIsCurrent = (session: Session, nextSession?: Session) =>
				resumeRequestId.current === requestId &&
				resumeSelectionKey(session) === selectionKey &&
				(!!opts?.targetSessionId ||
					useSessionStore.getState().activeSessionId === targetSession.id) &&
				opts?.canResume?.(nextSession) !== false;
			let native: ReturnType<typeof resolveHistorySession>;
			try {
				native = resolveHistorySession(targetSession, agentSessionId, opts?.provider);
				agentSessionId = native.agentSessionId;
			} catch (error) {
				if (!opts?.suppressUnavailableFlash)
					showFlash?.(error instanceof Error ? error.message : String(error));
				return false;
			}
			// Resolve the host and path the transcript lives on the same way the
			// sessions browser does. `targetSession.sshRemoteId` alone is empty until
			// the agent spawns in this app run, so an SSH agent opened from History
			// after a restart read the LOCAL disk and found nothing.
			const { projectPathForSessions, sshRemoteId } = resolveSessionProjectPath(targetSession);
			// Use provided projectPath (e.g. from history entry) or fall back to the target's path
			const resolvedProjectRoot = projectPath || projectPathForSessions;
			if (!resolvedProjectRoot) {
				logger.warn('[handleResumeSession] No projectRoot on target session', undefined, {
					sessionId: targetSession.id,
					cwd: targetSession.cwd,
				});
				if (!opts?.suppressUnavailableFlash) {
					showFlash?.('Cannot resume session: no project root set');
				}
				return false;
			}

			// A History entry names its native provider; a Grok (or any bound)
			// conversation also has to match the native session it was bound to,
			// on whichever slot of the tab holds that provider.
			const scoped = requiresNativeOwnership(native.provider, opts?.nativeSessionBinding);
			const matchesTab = (
				tab: Session['aiTabs'][number],
				binding = opts?.nativeSessionBinding,
				owner: Session = targetSession
			) => {
				const slot =
					native.provider === resolveTabProvider(tab, owner)
						? tab
						: tab.providerSessions?.[native.provider];
				return (
					slot?.agentSessionId === agentSessionId &&
					(!scoped || matchesNativeSessionBinding(slot?.nativeSessionBinding, binding))
				);
			};
			// Check if a tab with this agentSessionId already exists. A closed tab that
			// is still parked (mid-turn, or holding queued messages) counts: opening a
			// second tab with a new id would strand its queued messages.
			const findHeldTab = (s: Session, binding = opts?.nativeSessionBinding) =>
				[...(s.aiTabs ?? []), ...(s.orphanedThinkingTabs ?? [])].find((tab) =>
					matchesTab(tab, binding, s)
				);
			const existingTab = findHeldTab(targetSession);

			try {
				if (!selectionIsCurrent(targetSession)) return false;
				// The transcript read, the synopsis stripping, and the name / starred /
				// context lookup are shared with every other way a conversation is
				// reopened (see loadResumableSession).
				const resumable = await loadResumableSession({
					...(native.provider === 'grok' ? { ownerAgentId: targetSession.id } : {}),
					nativeSessionBinding: opts?.nativeSessionBinding,
					toolType: native.provider,
					projectRoot: resolvedProjectRoot,
					sshRemoteId,
					agentSessionId,
					providedMessages: providedMessages?.length ? providedMessages : existingTab?.logs,
					sessionName,
					starred,
					usageStats,
				});

				const current = selectSessionById(targetSession.id)(useSessionStore.getState());
				if (!current || !selectionIsCurrent(current)) {
					throw new SessionResumeRefusedError(
						'The agent selection changed while loading history. Try again.'
					);
				}

				if (!resumable) {
					// No messages came back: the session is empty or has aged out / been
					// removed from disk. Treat as unavailable so callers can recover.
					if (!opts?.suppressUnavailableFlash) {
						showFlash?.('Session has no displayable messages');
					}
					return false;
				}
				const {
					messages,
					name,
					starred: isStarred,
					usageStats: finalUsageStats,
					origin,
					nativeSessionBinding,
					pinnedMessages,
				} = resumable;

				// Update the session and switch to AI mode
				// IMPORTANT: Use functional update to get fresh session state and avoid race conditions
				let resumed = false;
				setSessions((prev) =>
					prev.map((s) => {
						if (s.id !== targetSession.id || !selectionIsCurrent(s)) return s;
						// Closing or rebinding a tab during the read invalidates that selection.
						if (
							existingTab &&
							![...s.aiTabs, ...(s.orphanedThinkingTabs ?? [])].some(
								(tab) => tab.id === existingTab.id && matchesTab(tab, undefined, s)
							)
						) {
							return s;
						}

						// Re-resolve the existing tab from FRESH state, not the `existingTab`
						// captured before the async read above. handleResumeSession awaits
						// disk I/O, so two activations of the same starred session (a rapid
						// double-click, or a click racing the keyboard cycle) can both pass
						// the pre-await dedup with no tab present. Re-checking here means the
						// second update sees the first's committed tab and focuses it instead
						// of creating a duplicate. There must never be two tabs for one session.
						const freshExistingTab = findHeldTab(s, nativeSessionBinding);

						// If a tab already exists for this session, repopulate (if needed) and
						// focus it instead of creating a duplicate.
						if (freshExistingTab) {
							// Focus first: it moves a parked tab back into aiTabs, id intact.
							const focused = focusAiTabInSession(s, freshExistingTab.id);
							const updatedTabs = focused.aiTabs.map((tab) => {
								if (tab.id !== freshExistingTab.id) return tab;
								// Restore the requested native owner without changing the agent default.
								tab = switchTabProviderFor(tab, s, native.provider);
								// Already-loaded tabs own newer metadata than History's snapshot.
								if (tabHasTranscript(tab)) return { ...tab, origin: origin ?? tab.origin };
								return {
									...tab,
									logs: messages,
									name: name ?? tab.name,
									starred: isStarred || tab.starred,
									usageStats: tab.pendingTranslation
										? tab.usageStats
										: (finalUsageStats ?? tab.usageStats),
									origin: origin ?? tab.origin,
									...(!tab.pinnedMessages?.length && pinnedMessages.length > 0
										? { pinnedMessages }
										: {}),
								};
							});
							const nextSession = { ...focused, aiTabs: updatedTabs };
							if (!selectionIsCurrent(s, nextSession)) return s;
							resumed = true;
							return nextSession;
						}

						// Create tab from the CURRENT session state (not stale closure value)
						const result = createTab(s, {
							agentSessionId,
							sourceProvider: native.provider,
							providerSessions: native.providerSessions,
							logs: messages,
							name,
							origin,
							starred: isStarred,
							usageStats: finalUsageStats,
							pinnedMessages,
							saveToHistory: defaultSaveToHistory,
							showThinking: defaultShowThinking,
						});
						if (!result) return s;
						const reopened = switchTabProviderFor(result.tab, s, native.provider);
						const boundTab = nativeSessionBinding
							? updateProviderSlot(reopened, s, native.provider, { nativeSessionBinding })
							: reopened;
						const nextSession = {
							...result.session,
							aiTabs: result.session.aiTabs.map((tab) =>
								tab.id === boundTab.id ? { ...boundTab, ...resumesOnHost(s) } : tab
							),
							activeFileTabId: null,
							inputMode: 'ai' as const,
						};
						if (!selectionIsCurrent(s, nextSession)) return s;
						resumed = true;
						return nextSession;
					})
				);
				// Store subscribers can navigate or rebind synchronously during commit.
				// Keep their newer selection; never roll back a committed tab.
				const committed = selectSessionById(targetSession.id)(useSessionStore.getState());
				if (!resumed || !committed || !selectionIsCurrent(committed)) {
					throw new SessionResumeRefusedError(
						'The selected conversation changed while loading history. Try again.'
					);
				}
				setActiveAgentSessionId(agentSessionId);
				return true;
			} catch (error) {
				if (error instanceof SessionResumeRefusedError) {
					if (!opts?.suppressUnavailableFlash) showFlash?.(error.message);
					return false;
				}
				logger.error('Failed to resume session:', undefined, error);
				if (!opts?.suppressUnavailableFlash) {
					const msg =
						error instanceof Error && error.message.includes('ENOENT')
							? 'Session file not found on disk'
							: 'Failed to load session';
					showFlash?.(msg);
				}
				return false;
			}
		},
		[setSessions, setActiveAgentSessionId, defaultSaveToHistory, defaultShowThinking, showFlash]
	);

	// Update refs for slash command functions (so other handlers can access latest versions)
	addHistoryEntryRef.current = addHistoryEntry;

	return {
		addHistoryEntry,
		addHistoryEntryRef,
		handleJumpToAgentSession,
		handleResumeSession,
	};
}
