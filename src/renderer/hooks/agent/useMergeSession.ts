/**
 * useMergeSession Hook
 *
 * Manages the complete workflow for merging session contexts:
 * 1. Extract context from source session/tab
 * 2. Extract context from target session/tab
 * 3. Optionally groom contexts using AI to remove duplicates
 * 4. Create a new session with the merged/groomed logs
 * 5. Clean up any temporary resources
 *
 * This hook coordinates between:
 * - ContextGroomingService for AI-powered context consolidation
 * - tabHelpers for creating merged sessions
 * - Per-tab state tracking for non-blocking UI feedback
 *
 * Features:
 * - Per-tab state tracking (allows other tabs to remain interactive during merge)
 * - Non-blocking overlay replaces input area instead of modal
 * - Toast notifications with click-to-navigate on completion
 *
 * State lives in operationStore (Zustand); this hook owns orchestration only.
 */

import { useCallback, useRef } from 'react';
import type { Session, AITab, LogEntry } from '../../types';
import type { MergeResult, GroomingProgress, MergeRequest } from '../../types/contextMerge';
import type { MergeOptions } from '../../components/MergeSessionModal';
import {
	ContextGroomingService,
	contextGroomingService,
	groomingIdentityOf,
} from '../../services/contextGroomer';
import { extractTabContext, formatLogsForContextInjection } from '../../utils/contextExtractor';
import { resolveContextWindow } from '../../utils/contextWindowPrecedence';
import { getContextWindowForAgent } from '../../../shared/agentConstants';
import {
	getAgentDisplayName,
	getPermissionModeLabel,
	hasStandardApprovalChannel,
	resolveTabPermissionMode,
} from '../../../shared/agentMetadata';
import { resolveHarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import { hasCapability } from '../../../shared/maestro-lib/providers/capabilities';
import { buildDuplicateAgentInput } from '../../../shared/newAgentRecord';
import { createMergedSession, getActiveTab } from '../../utils/tabHelpers';
import { permissionModeFields } from '../../utils/tabHelpers/focusFields';
import { generateId } from '../../utils/ids';
import { useSettingsStore } from '../../stores/settingsStore';
import { useOperationStore, selectIsAnyMerging } from '../../stores/operationStore';
import type { MergeState, TabMergeState } from '../../stores/operationStore';
import { getSessionAiTab, getSessionById, useSessionStore } from '../../stores/sessionStore';
import { getSessionDisplayName, recordAgentCreated } from '../../utils/sessionHelpers';
import { makeUniqueConversationName } from '../../utils/studioThreads';
import { estimateTokensFromLogs } from '../../../shared/formatters';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';
import { mergeDeferredLogs } from '../../../shared/deferredSessionContent';

// Re-export types from the canonical store location
export type { MergeState, TabMergeState } from '../../stores/operationStore';

/**
 * Maximum recommended context tokens before warning the user
 * Default: 100,000 tokens (safe for most models)
 */
const MAX_CONTEXT_TOKENS_WARNING = 100000;

/**
 * Share of the target's context window merged-in context may take, leaving
 * room for the target's own conversation and the reply.
 */
const MERGE_CONTEXT_WINDOW_SHARE = 0.5;

interface MergeContextBudget {
	maxTokens: number;
	windowKnown: boolean;
}

/**
 * Token budget for context injected into a target tab. Uses the same window
 * ranking as the header gauge (model marker, user-edited, provider-reported,
 * stored, agent default). A provider with no known window (Grok until its
 * selected model reports one) gets the conservative fixed bound, never a
 * figure derived from cumulative usage totals.
 */
function resolveMergeContextBudget(targetSession: Session, targetTab: AITab): MergeContextBudget {
	const { window } = resolveContextWindow({
		customModel: targetTab.customModel ?? targetSession.customModel,
		customContextWindow: targetSession.customContextWindow,
		contextWindowSource: targetSession.contextWindowSource,
		reportedWindow: targetTab.usageStats?.contextWindow,
		reportedResolved: targetTab.usageStats?.contextWindowResolved,
		configuredWindow: getContextWindowForAgent(targetSession.toolType),
	});
	if (window > 0) {
		return { maxTokens: Math.floor(window * MERGE_CONTEXT_WINDOW_SHARE), windowKnown: true };
	}
	return { maxTokens: MAX_CONTEXT_TOKENS_WARNING, windowKnown: false };
}

/**
 * Combine two tabs' logs for a merged agent. Each side keeps its own order;
 * timestamps interleave them only when asked AND every timestamp is known
 * (a stored Grok projection carries NaN for an unknown time, which would make
 * a comparator sort inconsistent). Array.prototype.sort is stable.
 */
function orderMergedLogs(
	sourceLogs: LogEntry[],
	targetLogs: LogEntry[],
	preserveTimestamps: boolean | undefined
): LogEntry[] {
	const combined = [...sourceLogs, ...targetLogs];
	if (!preserveTimestamps || !combined.every((log) => Number.isFinite(log.timestamp))) {
		return combined;
	}
	return combined.sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * The agent with this tab's messages in place, or undefined when they cannot be
 * read. The browser app unloads the messages of agents that are off screen, and a
 * merge must not take such a tab for an empty one. The store is left as it is.
 */
async function withLoadedLogs(
	session: Session,
	tabId: string | undefined
): Promise<Session | undefined> {
	if (!tabId || !session.deferredContent?.tabIds.includes(tabId)) return session;
	try {
		const { logs } = await window.maestro.sessions.getDeferredContent(session.id, tabId, false);
		return (
			logs && {
				...session,
				aiTabs: session.aiTabs.map((tab) =>
					tab.id === tabId ? { ...tab, logs: mergeDeferredLogs(logs, tab.logs) } : tab
				),
			}
		);
	} catch (error) {
		captureException(error, {
			extra: { operation: 'merge.loadDeferredContent', sessionId: session.id, tabId },
		});
		return undefined;
	}
}

/**
 * The context still waiting on a tab (a background merge, Send to Agent), as the
 * entry its next message would add. None when the tab's logs already show it.
 */
function waitingContextEntry(tab: AITab | undefined): LogEntry | undefined {
	if (!tab?.pendingMergedContext || tab.pendingContextInLogs) return undefined;
	return {
		id: generateId(),
		timestamp: tab.logs[tab.logs.length - 1]?.timestamp ?? Date.now(),
		source: 'user',
		text: tab.pendingMergedContext,
	};
}

/** The tab with its waiting context as the last entry, so a merge carries that too. */
function withWaitingContext<T extends AITab | undefined>(tab: T): T {
	const waiting = waitingContextEntry(tab);
	return tab && waiting ? { ...tab, logs: [...tab.logs, waiting] } : tab;
}

/**
 * Split a budget between two texts: each gets half plus whatever the other
 * leaves unused, so a long one cannot push the other out.
 */
function shareBudget(maxTokens: number, firstSize: number, secondSize: number): [number, number] {
	const half = Math.floor(maxTokens / 2);
	return [Math.max(half, maxTokens - secondSize), Math.max(half, maxTokens - firstSize)];
}

/** One side of a merge. `waiting` is context its tab has not sent yet. */
interface MergeSide {
	session: Session;
	logs: LogEntry[];
	waiting?: LogEntry;
}

function formatSide(session: Session, logs: LogEntry[], maxTokens?: number) {
	return formatLogsForContextInjection(logs, { sourceAgentType: session.toolType, maxTokens });
}

/**
 * One agent's conversation as context for another agent's prompt, or undefined
 * when nothing in it can be carried. Order, tools vs prose, notices, reasoning
 * visibility, images and the budget are the shared formatter's job.
 */
function describeAgentContext(
	{ session, logs, waiting }: MergeSide,
	budget: MergeContextBudget
): string | undefined {
	const waitingLogs = waiting ? [waiting] : [];
	const [logsBudget, waitingBudget] = shareBudget(
		budget.maxTokens,
		formatSide(session, logs).estimatedTokens,
		formatSide(session, waitingLogs).estimatedTokens
	);
	const injected = formatSide(session, logs, logsBudget);
	const text = [injected.text, formatSide(session, waitingLogs, waitingBudget).text]
		.filter(Boolean)
		.join('\n\n');
	if (!text) return undefined;

	const disclosures: string[] = [];
	if (injected.omittedForBudget > 0) {
		disclosures.push(
			budget.windowKnown
				? `Earlier entries were left out to fit this agent's context window.`
				: `Earlier entries were left out to fit a conservative bound; this agent's context window is unknown.`
		);
	}
	if (injected.omittedImages > 0) {
		disclosures.push(`${injected.omittedImages} image attachment(s) were not carried over.`);
	}
	// Provider and working directory let the target read relative paths
	// and tool evidence correctly. No account identifiers are included.
	const header = `Additional context from another agent (${getSessionDisplayName(session)}; ${getAgentDisplayName(
		session.toolType
	)}; working directory ${session.cwd || session.projectRoot}):`;
	return [header, ...disclosures, text].join('\n\n');
}

/**
 * What a new merged agent is told about the two conversations. Its tab shows
 * them, but its provider session starts empty, so this goes with the agent's
 * first message. The two sides share the budget (`shareBudget()`).
 *
 * `groomedLogs` is the one summary grooming made of both sides, when it ran.
 */
function describeMergedContext(
	source: MergeSide,
	target: MergeSide,
	groomedLogs: LogEntry[] | undefined,
	budget: MergeContextBudget
): string | undefined {
	if (groomedLogs) {
		const grokSide = [source, target].find(({ session }) => session.toolType === 'grok');
		const { text } = formatLogsForContextInjection(groomedLogs, {
			sourceAgentType: grokSide?.session.toolType,
			maxTokens: budget.maxTokens,
		});
		const names = [source, target].map(({ session }) => getSessionDisplayName(session));
		return text ? `Additional context merged from ${names.join(' and ')}:\n\n${text}` : undefined;
	}

	const sizeOf = ({ session, logs, waiting }: MergeSide) =>
		formatSide(session, waiting ? [...logs, waiting] : logs).estimatedTokens;
	const [sourceBudget, targetBudget] = shareBudget(
		budget.maxTokens,
		sizeOf(source),
		sizeOf(target)
	);
	const parts = [
		describeAgentContext(source, { ...budget, maxTokens: sourceBudget }),
		describeAgentContext(target, { ...budget, maxTokens: targetBudget }),
	].filter(Boolean);
	return parts.length > 0 ? parts.join('\n\n') : undefined;
}

/**
 * What a merged agent inherits from its source: the settings a duplicate gets
 * (`buildDuplicateAgentInput()`), plus the exact host and directory the source
 * runs in. Without them a merged Grok agent would run under the process-global
 * account, or locally instead of on the source's SSH remote.
 */
function mergedSessionIdentity(source: Session): Partial<Session> {
	const {
		name: _name,
		toolType: _toolType,
		cwd: _cwd,
		groupId: _groupId,
		sessionSshRemoteConfig: _sshConfig,
		...settings
	} = buildDuplicateAgentInput(source);
	return {
		...settings,
		cyberAccessProgram: source.cyberAccessProgram,
		cwd: source.cwd,
		contextWindowSource: source.contextWindowSource,
		sshRemoteId: source.sshRemoteId,
		sessionSshRemoteConfig: source.sessionSshRemoteConfig,
		isGitRepo: source.isGitRepo,
		gitBranches: source.gitBranches,
		gitTags: source.gitTags,
		gitRefsCacheTime: source.gitRefsCacheTime,
	};
}

type PermissionMode = ReturnType<typeof resolveTabPermissionMode>;

/**
 * The stricter of the two merged tabs' permission modes. The new agent holds
 * both conversations, so it may do no more than either tab could. Never left
 * unset: that means Full Access. `tab read-only` sets `readOnlyMode` alone, and a
 * turn obeys it over the mode, so it counts first here too.
 */
function mergedPermissionMode(...tabs: AITab[]): PermissionMode {
	const modes = tabs.map((tab) => (tab.readOnlyMode ? 'readonly' : resolveTabPermissionMode(tab)));
	if (modes.includes('readonly')) return 'readonly';
	return modes.includes('standard') ? 'standard' : 'full';
}

/**
 * Whether an agent with the source's provider and settings can run in this mode:
 * the composer's rule, plus the Standard launches `handle-spawn` refuses over SSH.
 */
function canRunIn(mode: PermissionMode, source: Session): boolean {
	if (mode === 'full') return true;
	if (mode === 'readonly') return hasCapability(source.toolType, 'supportsReadOnlyMode');
	const sshEnabled = source.sessionSshRemoteConfig?.enabled === true;
	if (
		sshEnabled &&
		(source.toolType === 'claude-code' || resolveHarnessControlMode(source) === 'native')
	) {
		return false;
	}
	return (
		hasCapability(source.toolType, 'supportsStandardPermissionMode') &&
		hasStandardApprovalChannel({
			toolType: source.toolType,
			harnessControlMode: source.harnessControlMode,
			codexTransport: source.codexTransport,
			opencodeServer: useSettingsStore.getState().encoreFeatures.opencodeServer === true,
			sshEnabled,
		})
	);
}

/**
 * The permission mode a new agent made from this source runs in, or why none can
 * be made. An agent on a paired host has no SSH remote of its own, so a new agent
 * would run on this machine, in a directory that only exists on the host. A tab
 * that is gone cannot say what it was allowed to do. And a provider that lacks the
 * merged tabs' mode would run with more access than they had.
 */
function planMergedAgent(
	source: Session,
	sourceTab: AITab | undefined,
	targetTab: AITab | undefined
): { permissionMode: PermissionMode } | { blocker: string } {
	if (source.liftedTo && !source.sessionSshRemoteConfig?.enabled) {
		return {
			blocker: `${getSessionDisplayName(source)} runs on a paired host, so its tabs cannot be merged into a new agent. Merge into an existing tab instead.`,
		};
	}
	if (!sourceTab || !targetTab) {
		return {
			blocker:
				'One of the merged tabs is no longer open, so no agent was created. Reopen it and merge again.',
		};
	}
	const permissionMode = mergedPermissionMode(sourceTab, targetTab);
	return canRunIn(permissionMode, source)
		? { permissionMode }
		: {
				blocker: `${getAgentDisplayName(source.toolType)} has no ${getPermissionModeLabel(permissionMode)} mode for this agent, so a new agent could not keep the merged tabs' permissions. Change their permission mode, or merge into an existing tab instead.`,
			};
}

/**
 * Request to merge two sessions/tabs
 */
export interface MergeSessionRequest {
	/** Source session containing context to merge */
	sourceSession: Session;
	/** Tab ID within source session */
	sourceTabId: string;
	/** Target session to merge with */
	targetSession: Session;
	/** Tab ID within target session (optional - uses active tab if not specified) */
	targetTabId?: string;
	/** Merge options from the modal */
	options: MergeOptions;
}

/**
 * Result returned by the useMergeSession hook
 */
export interface UseMergeSessionResult {
	/** Current state of the merge operation (for the active tab) */
	mergeState: MergeState;
	/** Progress information during merge (for the active tab) */
	progress: GroomingProgress | null;
	/** Error message if merge failed (for the active tab) */
	error: string | null;
	/** Whether a merge is currently in progress globally */
	isMergeInProgress: boolean;
	/** Start time for elapsed time display */
	startTime: number;
	/** Source display name for the active tab's merge */
	sourceName: string | undefined;
	/** Target display name for the active tab's merge */
	targetName: string | undefined;
	/** Get merge state for a specific source tab */
	getTabMergeState: (tabId: string) => TabMergeState | null;
	/** Check if any tab is currently merging */
	isAnyMerging: boolean;
	/** Start a merge operation */
	startMerge: (request: MergeSessionRequest) => Promise<MergeResult>;
	/** Cancel the merge operation for a specific source tab */
	cancelTab: (tabId: string) => void;
	/** Cancel an in-progress merge operation (all tabs) */
	cancelMerge: () => void;
	/** Clear the state for a specific source tab (call after handling completion) */
	clearTabState: (tabId: string) => void;
	/** Reset the hook state back to idle */
	reset: () => void;
}

/**
 * Default progress state at start of merge
 */
const INITIAL_PROGRESS: GroomingProgress = {
	stage: 'collecting',
	progress: 0,
	message: 'Preparing to merge contexts...',
};

/**
 * Generate a name for the merged session
 */
function generateMergedSessionName(
	sourceSession: Session,
	_sourceTab: AITab,
	targetSession: Session,
	_targetTab: AITab
): string {
	const sourceName = getSessionDisplayName(sourceSession);
	const targetName = getSessionDisplayName(targetSession);

	// If merging tabs from same session, use single session name
	if (sourceSession.id === targetSession.id) {
		return `${sourceName} (Merged)`;
	}

	// Otherwise combine both session names
	return `Merged: ${sourceName} + ${targetName}`;
}

/**
 * Hook for managing session merge operations.
 *
 * Provides complete workflow management for merging two sessions/tabs,
 * including optional AI-powered context grooming to remove duplicates.
 * Tracks per-tab state to allow non-blocking operations.
 *
 * @param activeTabId - The currently active tab ID (for backwards compatibility)
 * @returns Object with merge state and control functions
 *
 * @example
 * const {
 *   mergeState,
 *   progress,
 *   error,
 *   startMerge,
 *   cancelTab,
 *   getTabMergeState,
 * } = useMergeSession(activeSession?.activeTabId);
 *
 * // Start a merge
 * const result = await startMerge({
 *   sourceSession,
 *   sourceTabId: activeTabId,
 *   targetSession,
 *   targetTabId,
 *   options: { groomContext: true, createNewSession: true, preserveTimestamps: true },
 * });
 *
 * // Check if current tab is merging
 * const tabState = getTabMergeState(activeTabId);
 * const isTabMerging = tabState?.state === 'merging';
 */
export function useMergeSession(activeTabId?: string): UseMergeSessionResult {
	// Per-tab state lives in operationStore
	const tabStates = useOperationStore((s) => s.mergeStates);
	const globalMergeInProgress = useOperationStore((s) => s.globalMergeInProgress);
	const cancelRefs = useRef<Map<string, boolean>>(new Map());
	const groomingServiceRef = useRef<ContextGroomingService>(contextGroomingService);

	// Get state for the active tab (for backwards compatibility)
	const activeTabState = activeTabId ? tabStates.get(activeTabId) : null;

	// Selector: any tab currently merging?
	const isAnyMerging = useOperationStore(selectIsAnyMerging);

	/**
	 * Get merge state for a specific source tab
	 */
	const getTabMergeState = useCallback((tabId: string): TabMergeState | null => {
		return useOperationStore.getState().mergeStates.get(tabId) || null;
	}, []);

	/**
	 * Reset the hook state to idle
	 */
	const reset = useCallback(() => {
		useOperationStore.getState().clearAllMergeStates();
		cancelRefs.current = new Map();
		useOperationStore.getState().setGlobalMergeInProgress(false);
	}, []);

	/**
	 * Clear the state for a specific source tab (call after handling completion)
	 */
	const clearTabState = useCallback((tabId: string) => {
		useOperationStore.getState().clearMergeTabState(tabId);
		cancelRefs.current.delete(tabId);
	}, []);

	/**
	 * Cancel the merge operation for a specific source tab
	 */
	const cancelTab = useCallback((tabId: string) => {
		cancelRefs.current.set(tabId, true);
		groomingServiceRef.current.cancelGrooming();
		useOperationStore.getState().clearMergeTabState(tabId);
		useOperationStore.getState().setGlobalMergeInProgress(false);
	}, []);

	/**
	 * Cancel all in-progress merge operations
	 */
	const cancelMerge = useCallback(() => {
		const states = useOperationStore.getState().mergeStates;
		for (const tabId of states.keys()) {
			cancelRefs.current.set(tabId, true);
		}
		groomingServiceRef.current.cancelGrooming();
		useOperationStore.getState().clearAllMergeStates();
		useOperationStore.getState().setGlobalMergeInProgress(false);
	}, []);

	/**
	 * Execute the merge workflow
	 */
	const startMerge = useCallback(async (request: MergeSessionRequest): Promise<MergeResult> => {
		const { sourceSession, sourceTabId, targetSession, targetTabId, options } = request;

		// Edge case: Check for concurrent merge operations
		if (useOperationStore.getState().globalMergeInProgress) {
			return {
				success: false,
				error: 'A merge operation is already in progress. Please wait for it to complete.',
			};
		}

		// Check if this source tab is already merging
		const existingState = useOperationStore.getState().mergeStates.get(sourceTabId);
		if (existingState?.state === 'merging') {
			return {
				success: false,
				error: 'This tab is already being merged.',
			};
		}

		// Set global merge flag
		useOperationStore.getState().setGlobalMergeInProgress(true);

		const startTime = Date.now();
		const sourceDisplayName = getSessionDisplayName(sourceSession);
		const store = useOperationStore.getState();

		// Initialize tab state
		cancelRefs.current.set(sourceTabId, false);
		store.setMergeTabState(sourceTabId, {
			state: 'merging',
			progress: INITIAL_PROGRESS,
			result: null,
			error: null,
			startTime,
			sourceName: sourceDisplayName,
			targetName: undefined, // Will be set after we resolve the target tab
		});

		try {
			// Step 1: Validate inputs and get tabs
			const sourceTab = withWaitingContext(sourceSession.aiTabs.find((t) => t.id === sourceTabId));
			if (!sourceTab) {
				throw new Error('Source tab not found');
			}

			const resolvedTargetTabId = targetTabId ?? getActiveTab(targetSession)?.id;
			const targetTab = withWaitingContext(
				resolvedTargetTabId
					? targetSession.aiTabs.find((t) => t.id === resolvedTargetTabId)
					: getActiveTab(targetSession)
			);
			if (!targetTab) {
				throw new Error('Target tab not found');
			}

			// Update tab state with target name
			const targetDisplayName = getSessionDisplayName(targetSession);
			useOperationStore
				.getState()
				.updateMergeTabState(sourceTabId, { targetName: targetDisplayName });

			// Edge case: Check for self-merge attempt
			if (sourceSession.id === targetSession.id && sourceTabId === targetTab.id) {
				throw new Error('Cannot merge a tab with itself');
			}

			// Edge case: Check for empty context source
			if (sourceTab.logs.length === 0) {
				throw new Error('Cannot merge empty context - source tab has no conversation history');
			}

			// Edge case: Check for empty target context (just a warning, allow it)
			if (targetTab.logs.length === 0 && sourceTab.logs.length > 0) {
				console.info('Merging into empty target tab - will copy source context');
			}

			// Edge case: Check for context too large
			const sourceTokens = estimateTokensFromLogs(sourceTab.logs);
			const targetTokens = estimateTokensFromLogs(targetTab.logs);
			const estimatedMergedTokens = sourceTokens + targetTokens;

			if (estimatedMergedTokens > MAX_CONTEXT_TOKENS_WARNING) {
				logger.warn(
					`Large context merge: ~${estimatedMergedTokens.toLocaleString()} tokens. ` +
						`This may exceed some agents' context windows.`
				);
			}

			// Check for cancellation
			if (cancelRefs.current.get(sourceTabId)) {
				return { success: false, error: 'Merge cancelled' };
			}

			// Step 2: Extract contexts from both tabs
			useOperationStore.getState().updateMergeTabState(sourceTabId, {
				progress: {
					stage: 'collecting',
					progress: 10,
					message: 'Extracting source context...',
				},
			});

			const sourceContext = extractTabContext(sourceTab, sourceDisplayName, sourceSession);

			useOperationStore.getState().updateMergeTabState(sourceTabId, {
				progress: {
					stage: 'collecting',
					progress: 20,
					message: 'Extracting target context...',
				},
			});

			const targetContext = extractTabContext(targetTab, targetDisplayName, targetSession);

			// Check for cancellation
			if (cancelRefs.current.get(sourceTabId)) {
				return { success: false, error: 'Merge cancelled' };
			}

			// Step 3: Determine which logs to use (groomed or raw)
			let mergedLogs: LogEntry[];
			let tokensSaved = 0;
			let groomed = false;

			if (options.groomContext) {
				// Use AI grooming to consolidate and deduplicate
				useOperationStore.getState().updateMergeTabState(sourceTabId, {
					progress: {
						stage: 'grooming',
						progress: 30,
						message: 'Starting AI grooming...',
					},
				});

				// The source agent's provider runs the turn, so it runs on that
				// agent's account, binary and host. A merge into an existing tab
				// grooms the source alone: the target already holds its own
				// history, and grooming it too would paste it back (duplicate
				// context).
				const groomingRequest: MergeRequest = {
					sources: options.createNewSession ? [sourceContext, targetContext] : [sourceContext],
					targetAgent: sourceSession.toolType,
					targetProjectRoot: sourceSession.projectRoot,
					...groomingIdentityOf(sourceSession, sourceTab),
				};

				const groomingResult = await groomingServiceRef.current.groomContexts(
					groomingRequest,
					(groomProgress) => {
						if (!cancelRefs.current.get(sourceTabId)) {
							useOperationStore
								.getState()
								.updateMergeTabState(sourceTabId, { progress: groomProgress });
						}
					}
				);

				// Check for cancellation
				if (cancelRefs.current.get(sourceTabId)) {
					return { success: false, error: 'Merge cancelled' };
				}

				if (!groomingResult.success) {
					throw new Error(groomingResult.error || 'Grooming failed');
				}

				mergedLogs = groomingResult.groomedLogs;
				tokensSaved = groomingResult.tokensSaved;
				groomed = true;
			} else {
				// Simply concatenate logs without grooming
				useOperationStore.getState().updateMergeTabState(sourceTabId, {
					progress: {
						stage: 'creating',
						progress: 60,
						message: 'Combining contexts...',
					},
				});

				// Merge logs maintaining chronological order
				mergedLogs = orderMergedLogs(
					sourceContext.logs,
					targetContext.logs,
					options.preserveTimestamps
				);
			}

			// Check for cancellation
			if (cancelRefs.current.get(sourceTabId)) {
				return { success: false, error: 'Merge cancelled' };
			}

			// Step 4: Create the merged result
			useOperationStore.getState().updateMergeTabState(sourceTabId, {
				progress: {
					stage: 'creating',
					progress: 90,
					message: 'Creating merged session...',
				},
			});

			// Generate merged session name
			const mergedName = generateMergedSessionName(
				sourceSession,
				sourceTab,
				targetSession,
				targetTab
			);

			let result: MergeResult;

			// Get estimated tokens for notification (display names already set above)
			const estimatedTokens = estimateTokensFromLogs(mergedLogs);

			if (options.createNewSession) {
				// Create a new session with merged context
				const { session: mergedSession, tabId: newTabId } = createMergedSession({
					name: mergedName,
					projectRoot: sourceSession.projectRoot,
					toolType: sourceSession.toolType,
					mergedLogs,
					groupId: sourceSession.groupId,
					saveToHistory: true,
				});

				result = {
					success: true,
					newSessionId: mergedSession.id,
					newTabId,
					tokensSaved,
					mergedLogs,
					groomed,
					sourceSessionName: sourceDisplayName,
					targetSessionName: targetDisplayName,
					estimatedTokens,
				};
			} else {
				// Merge into existing target tab - return merged logs for caller to apply
				result = {
					success: true,
					tokensSaved,
					mergedLogs,
					groomed,
					targetSessionId: targetSession.id,
					targetTabId: targetTab.id,
					sourceSessionName: sourceDisplayName,
					targetSessionName: targetDisplayName,
					estimatedTokens,
				};
			}

			// Complete!
			useOperationStore.getState().updateMergeTabState(sourceTabId, {
				state: 'complete',
				progress: {
					stage: 'complete',
					progress: 100,
					message: `Merge complete!${tokensSaved > 0 ? ` Saved ~${tokensSaved} tokens` : ''}`,
				},
				result,
			});

			return result;
		} catch (err) {
			const errorMessage = err instanceof Error ? err.message : 'Unknown error during merge';

			if (!cancelRefs.current.get(sourceTabId)) {
				const errorResult: MergeResult = {
					success: false,
					error: errorMessage,
				};

				useOperationStore.getState().updateMergeTabState(sourceTabId, {
					state: 'error',
					progress: null,
					result: errorResult,
					error: errorMessage,
				});
			}

			return {
				success: false,
				error: errorMessage,
			};
		} finally {
			// Always clear the global merge flag when done
			useOperationStore.getState().setGlobalMergeInProgress(false);
		}
	}, []);

	return {
		// Active tab state (backwards compatibility)
		mergeState: activeTabState?.state || 'idle',
		progress: activeTabState?.progress || null,
		error: activeTabState?.error || null,
		isMergeInProgress: globalMergeInProgress,
		startTime: activeTabState?.startTime || 0,
		sourceName: activeTabState?.sourceName,
		targetName: activeTabState?.targetName,
		// Per-tab state access
		getTabMergeState,
		isAnyMerging,
		// Actions
		startMerge,
		cancelTab,
		cancelMerge,
		clearTabState,
		reset,
	};
}

/**
 * Information passed to onSessionCreated callback
 */
export interface MergeSessionCreatedInfo {
	/** The tab the merge started from, whose merge state is now finished. */
	sourceTabId: string;
	sessionId: string;
	sessionName: string;
	sourceSessionName?: string;
	targetSessionName?: string;
	estimatedTokens?: number;
	tokensSaved?: number;
}

/**
 * Where a merge's result may appear. `background` (`maestro-cli tab merge
 * --background`) asks the completion callbacks to leave the selected agent and
 * tab alone and to skip the success notices.
 */
export interface MergePlacement {
	background?: boolean;
}

/**
 * Dependencies for the useMergeSessionWithSessions hook variant
 */
export interface UseMergeSessionWithSessionsDeps {
	/** Session setter for updating app state */
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	/** Active tab ID for per-tab state tracking */
	activeTabId?: string;
	/** Callback after merge creates a new session. Receives session info for notification purposes. */
	onSessionCreated?: (info: MergeSessionCreatedInfo, placement?: MergePlacement) => void;
	/** Callback after merge completes successfully (for any merge type). Receives source tab ID and target info for state cleanup and toast display. */
	onMergeComplete?: (sourceTabId: string, result: MergeResult, placement?: MergePlacement) => void;
}

/**
 * Extended result type with session management
 */
export interface UseMergeSessionWithSessionsResult extends UseMergeSessionResult {
	/** Execute merge and update sessions state */
	executeMerge: (
		sourceSession: Session,
		sourceTabId: string,
		targetSessionId: string,
		targetTabId: string | undefined,
		options: MergeOptions,
		placement?: MergePlacement
	) => Promise<MergeResult>;
}

/**
 * Extended version of useMergeSession that integrates with app session state.
 *
 * This variant handles:
 * - Finding target session from session list
 * - Adding newly created sessions to app state
 * - Calling callbacks when sessions are created
 *
 * @param deps - Dependencies including sessions state and setter
 * @returns Extended merge session hook result
 *
 * @example
 * const {
 *   mergeState,
 *   progress,
 *   executeMerge,
 *   cancelMerge,
 * } = useMergeSessionWithSessions({
 *   setSessions,
 *   onSessionCreated: (id) => setActiveSessionId(id),
 * });
 */
export function useMergeSessionWithSessions(
	deps: UseMergeSessionWithSessionsDeps
): UseMergeSessionWithSessionsResult {
	const { setSessions, activeTabId, onSessionCreated, onMergeComplete } = deps;
	const baseHook = useMergeSession(activeTabId);

	/**
	 * Execute merge with session state management
	 */
	const executeMerge = useCallback(
		async (
			requestedSource: Session,
			sourceTabId: string,
			targetSessionId: string,
			targetTabId: string | undefined,
			options: MergeOptions,
			placement: MergePlacement = {}
		): Promise<MergeResult> => {
			// PERF: Resolve sessions at event time so App need not subscribe to the
			// full array (streaming rebuilds would otherwise wake the console shell).
			const requestedTarget = getSessionById(targetSessionId);
			if (!requestedTarget) {
				return {
					success: false,
					error: `Target session not found: ${targetSessionId}`,
				};
			}
			const mergedTargetTabId = targetTabId ?? getActiveTab(requestedTarget)?.id;
			// Read live each time: a mode can change, or a tab close, while grooming runs.
			const planNewAgent = () =>
				planMergedAgent(
					requestedSource,
					getSessionAiTab(requestedSource.id, sourceTabId),
					getSessionAiTab(requestedTarget.id, mergedTargetTabId)
				);
			if (options.createNewSession) {
				const plan = planNewAgent();
				if ('blocker' in plan) return { success: false, error: plan.blocker };
			}

			// One at a time: each can be a large reply. A merge into an existing tab
			// carries only the source's messages.
			const sourceSession = await withLoadedLogs(requestedSource, sourceTabId);
			const targetSession = options.createNewSession
				? await withLoadedLogs(requestedTarget, mergedTargetTabId)
				: requestedTarget;
			if (!sourceSession || !targetSession) {
				const unread = getSessionDisplayName(sourceSession ? requestedTarget : requestedSource);
				return {
					success: false,
					error: `The messages of ${unread} could not be loaded, so nothing was merged. Open that agent and try again.`,
				};
			}
			const sourceTab = sourceSession.aiTabs.find((t) => t.id === sourceTabId);
			const targetTab = targetSession.aiTabs.find((t) => t.id === mergedTargetTabId);

			// Execute the merge
			const result = await baseHook.startMerge({
				sourceSession,
				sourceTabId,
				targetSession,
				targetTabId,
				options,
			});

			if (result.success) {
				if (options.createNewSession && result.newSessionId) {
					// If a new session was created, we need to actually create it in state
					// The createMergedSession in startMerge only creates the session object,
					// we need to spawn the agent process and add it to state

					if (sourceTab && targetTab) {
						const plan = planNewAgent();
						if ('blocker' in plan) {
							// startMerge already recorded a finished merge for an agent that will not exist.
							const refused: MergeResult = { success: false, error: plan.blocker };
							useOperationStore.getState().updateMergeTabState(sourceTabId, {
								state: 'error',
								progress: null,
								result: refused,
								error: plan.blocker,
							});
							return refused;
						}

						// Create merged session with proper initialization. Agent names are
						// unique, so a second merge of the same pair gets a number.
						const mergedName = makeUniqueConversationName(
							useSessionStore.getState().sessions,
							generateMergedSessionName(sourceSession, sourceTab, targetSession, targetTab)
						);

						// The logs startMerge produced: the groomed output when grooming
						// ran, else both raw sides in order. Never a fresh raw
						// concatenation that would discard the grooming.
						const mergedLogs =
							result.mergedLogs ??
							orderMergedLogs(
								extractTabContext(
									withWaitingContext(sourceTab),
									getSessionDisplayName(sourceSession),
									sourceSession
								).logs,
								extractTabContext(
									withWaitingContext(targetTab),
									getSessionDisplayName(targetSession),
									targetSession
								).logs,
								options.preserveTimestamps
							);

						const { session: createdSession } = createMergedSession({
							name: mergedName,
							projectRoot: sourceSession.projectRoot,
							toolType: sourceSession.toolType,
							mergedLogs,
							groupId: sourceSession.groupId,
						});
						const newSession: Session = {
							...createdSession,
							...mergedSessionIdentity(sourceSession),
							aiTabs: createdSession.aiTabs.map((tab) => ({
								...tab,
								...permissionModeFields(plan.permissionMode),
							})),
						};
						const pendingMergedContext = describeMergedContext(
							{
								session: sourceSession,
								logs: sourceTab.logs,
								waiting: waitingContextEntry(sourceTab),
							},
							{
								session: targetSession,
								logs: targetTab.logs,
								waiting: waitingContextEntry(targetTab),
							},
							result.groomed ? mergedLogs : undefined,
							resolveMergeContextBudget(newSession, newSession.aiTabs[0])
						);
						if (pendingMergedContext) {
							newSession.aiTabs = newSession.aiTabs.map((tab) => ({
								...tab,
								pendingMergedContext,
								pendingContextInLogs: true,
							}));
						}

						// Add new session to state
						setSessions((prev) => [...prev, newSession]);
						// A new agent in the Left Bar: record it like every other creation path,
						// so the Usage Dashboard's agent count includes it after it is deleted.
						recordAgentCreated(newSession);

						// Log merge operation to history
						const sourceNames = [
							getSessionDisplayName(sourceSession),
							getSessionDisplayName(targetSession),
						].filter((name, i, arr) => arr.indexOf(name) === i); // Dedupe if same session

						try {
							await window.maestro.history.add({
								id: generateId(),
								type: 'AUTO',
								timestamp: Date.now(),
								summary: `Merged contexts from ${sourceNames.join(', ')}`,
								sessionId: newSession.id,
								projectPath: sourceSession.projectRoot,
								sessionName: mergedName,
							});
						} catch (historyError) {
							// Non-critical: log but don't fail the merge operation
							logger.warn('Failed to log merge operation to history:', undefined, historyError);
						}

						// Notify caller with session info for notification purposes
						if (onSessionCreated) {
							onSessionCreated(
								{
									sourceTabId,
									sessionId: newSession.id,
									sessionName: mergedName,
									sourceSessionName: result.sourceSessionName,
									targetSessionName: result.targetSessionName,
									estimatedTokens: result.estimatedTokens,
									tokensSaved: result.tokensSaved,
								},
								placement
							);
						}

						// Return result with the actual new session ID
						return {
							...result,
							newSessionId: newSession.id,
							newTabId: newSession.activeTabId,
						};
					}
				} else if (result.targetSessionId && result.targetTabId) {
					// Merge into existing tab - inject SOURCE context only (not target's own logs)
					// Format the source context as a string to inject into the AI conversation
					// Filter out system messages (including system prompts) - only include user/assistant messages

					// Inject SOURCE context only. When grooming ran, startMerge groomed
					// the source alone, so its output is injected (and only then is it
					// called cleaned). Otherwise result.mergedLogs holds both sides, so
					// the source tab's own logs are injected.
					const injectGroomed = result.groomed === true && result.mergedLogs !== undefined;
					const logsToInject = injectGroomed ? result.mergedLogs! : (sourceTab?.logs ?? []);
					const injectTargetTab = targetSession.aiTabs.find((t) => t.id === result.targetTabId);
					const budget = injectTargetTab
						? resolveMergeContextBudget(targetSession, injectTargetTab)
						: { maxTokens: MAX_CONTEXT_TOKENS_WARNING, windowKnown: false };

					const sourceName = getSessionDisplayName(sourceSession);
					const formattedMergedContext = describeAgentContext(
						{
							session: sourceSession,
							logs: logsToInject,
							waiting: injectGroomed ? undefined : waitingContextEntry(sourceTab),
						},
						budget
					);

					// Create a log entry to show the context was merged
					const mergeLogEntry: LogEntry = {
						id: generateId(),
						timestamp: Date.now(),
						source: 'system',
						text: `Context merged from "${sourceName}"${injectGroomed ? ' (cleaned to reduce size)' : ''}.`,
					};

					// Prepare an introductory message to send with the merged context
					const introMessage = `I'm merging context from another session ("${sourceName}") into this conversation. Please review the context below and let me know you're ready to continue.`;

					setSessions((prev) =>
						prev.map((session) => {
							if (session.id !== result.targetSessionId) return session;

							return {
								...session,
								aiTabs: session.aiTabs.map((tab) => {
									if (tab.id !== result.targetTabId) return tab;

									// Add a visible log entry, set pendingMergedContext to inject into the AI message,
									// and set autoSendOnActivate to immediately send the context to the agent
									return {
										...tab,
										logs: [...tab.logs, mergeLogEntry],
										pendingMergedContext: formattedMergedContext,
										pendingContextInLogs: undefined,
										inputValue: introMessage,
										autoSendOnActivate: true,
									};
								}),
							};
						})
					);

					// Log merge operation to history
					try {
						await window.maestro.history.add({
							id: generateId(),
							type: 'AUTO',
							timestamp: Date.now(),
							summary: `Merged context from ${getSessionDisplayName(sourceSession)} into ${getSessionDisplayName(targetSession)}`,
							sessionId: result.targetSessionId,
							projectPath: targetSession.projectRoot,
							sessionName: getSessionDisplayName(targetSession),
						});
					} catch (historyError) {
						logger.warn('Failed to log merge operation to history:', undefined, historyError);
					}

					logger.info('[MergeSession] Injected context into target tab:', undefined, {
						targetSessionId: result.targetSessionId,
						targetTabId: result.targetTabId,
						sourceSession: getSessionDisplayName(sourceSession),
					});

					// Notify caller that merge completed (for state cleanup and toast)
					if (onMergeComplete) {
						onMergeComplete(sourceTabId, result, placement);
					}
				}
			}

			return result;
		},
		[setSessions, onSessionCreated, onMergeComplete, baseHook]
	);

	return {
		...baseHook,
		executeMerge,
	};
}

export default useMergeSession;

// Testing utility to reset global state - only available in test environment
// istanbul ignore next
export const __resetMergeInProgress =
	process.env.NODE_ENV === 'test'
		? (): void => {
				useOperationStore.getState().setGlobalMergeInProgress(false);
			}
		: undefined;
