import {
	resolveTabProvider,
	resolveTurnProvider,
	updateProviderSlot,
} from '../../utils/providerTabSessions';
/**
 * useBatchedSessionUpdates.ts
 *
 * A hook that batches session state updates to reduce React re-renders.
 * During AI streaming, IPC handlers can trigger 100+ state updates per second.
 * This hook accumulates updates in a ref and flushes them on a fixed cadence.
 *
 * Features:
 * - Configurable flush interval (default 200ms)
 * - Support for multiple update types: appendLog, setStatus, updateUsage, etc.
 * - Proper ordering of updates within each flush
 * - Immediate flush capability for critical moments (user input, session switch)
 * - Automatic flush on unmount
 */

import { useRef, useCallback, useEffect, useMemo } from 'react';
import type { Session, SessionState, UsageStats, LogEntry } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { canAppendToLogEntry } from '../../utils/logEntries';
import { isAiTabHidden } from '../../utils/unifiedTabOrderUtils';
import { generateId } from '../../utils/ids';
import { STREAM_FLUSH_INTERVAL_MS } from '../../../shared/streamFlushInterval';
import { drainThinkingForTab } from '../agent/internal/useAgentThinkingListener';

// Default flush interval in milliseconds: the one cadence every streaming reply is drawn at, a
// hosted tab's too (see `STREAM_FLUSH_INTERVAL_MS` for why 200ms).
export const DEFAULT_BATCH_FLUSH_INTERVAL = STREAM_FLUSH_INTERVAL_MS;

/**
 * Merge the context-window half of a usage delta into the existing stats.
 *
 * `buildUsageStats` in the main process ALWAYS emits a context window, falling
 * back to `FALLBACK_CONTEXT_WINDOW` (200k) when it could not resolve the real
 * one (e.g. an omp model catalog that has not primed yet). Taking that value at
 * face value downgrades a gauge that already showed an authoritative 1M back to
 * 200k for the rest of the turn. So an unresolved delta never overwrites an
 * already-resolved window; a resolved delta always wins, which keeps genuine
 * model switches (they arrive resolved) propagating normally.
 *
 * Preservation is scoped to the SAME model (`contextWindowModel`): a switch to a
 * different omp model that is absent from the primed catalog arrives unresolved,
 * and must NOT keep showing the previous model's window. Providers with a single
 * static window carry no model tag, so both sides are undefined and preservation
 * applies as before.
 */
export function mergeContextWindow(
	delta: Pick<UsageStats, 'contextWindow' | 'contextWindowResolved' | 'contextWindowModel'>,
	existing:
		| Pick<UsageStats, 'contextWindow' | 'contextWindowResolved' | 'contextWindowModel'>
		| undefined
): { contextWindow: number; contextWindowResolved?: boolean; contextWindowModel?: string } {
	const sameModel = delta.contextWindowModel === existing?.contextWindowModel;
	if (existing?.contextWindowResolved && !delta.contextWindowResolved && sameModel) {
		return {
			contextWindow: existing.contextWindow,
			contextWindowResolved: true,
			contextWindowModel: existing.contextWindowModel,
		};
	}
	// The winning window's model tag rides along so the next turn's same-model
	// check compares against the model that actually produced the stored window.
	const deltaWins = Boolean(delta.contextWindow);
	return {
		contextWindow: delta.contextWindow || existing?.contextWindow || 0,
		contextWindowResolved: deltaWins
			? delta.contextWindowResolved
			: existing?.contextWindowResolved,
		contextWindowModel: deltaWins ? delta.contextWindowModel : existing?.contextWindowModel,
	};
}

/**
 * Accumulated log data for efficient string concatenation
 */
interface LogAccumulator {
	sessionId: string;
	tabId: string | null;
	isAi: boolean;
	isStderr: boolean;
	chunks: string[];
	timestamp: number;
	turnSettings?: Pick<
		LogEntry,
		'turnProvider' | 'turnModel' | 'turnEffort' | 'turnRunOn' | 'turnAuto'
	>;
}

/**
 * State accumulated for a single session between flushes
 */
interface SessionAccumulator {
	// Log accumulation (for efficient string concatenation)
	logAccumulators: Map<string, LogAccumulator>; // key = `${tabId || 'shell'}-${isStderr ? 'stderr' : 'stdout'}`
	// Latest status (only last one matters)
	status?: SessionState;
	tabStatuses?: Map<string, 'idle' | 'busy'>;
	// Usage stats (accumulated)
	usageDeltas?: Map<string | null, UsageStats>;
	usageOwners?: Map<string, { tabId: string; provider: Session['toolType'] }>; // key = captured tab/provider pair
	// Context percentage (always uses latest value)
	contextUsage?: number;
	// Tabs to mark as delivered
	deliveredTabs?: Set<string>;
	// Cycle metrics (accumulated)
	cycleBytesDelta?: number;
	cycleTokensDelta?: number;
	// Unread state per tab
	unreadTabs?: Map<string, boolean>;
}

/**
 * Public interface returned by the hook
 */
export interface BatchedUpdater {
	/** Append stdout/stderr data to logs (batched) */
	appendLog: (
		sessionId: string,
		tabId: string | null,
		isAi: boolean,
		data: string,
		isStderr?: boolean
	) => void;
	/** Set session status (batched, last wins) */
	setStatus: (sessionId: string, status: SessionState) => void;
	/** Set individual tab status (batched, last wins) */
	setTabStatus: (sessionId: string, tabId: string, status: 'idle' | 'busy') => void;
	/** Update usage stats (batched, accumulated) */
	updateUsage: (sessionId: string, tabId: string | null, usage: UsageStats) => void;
	/** Update context window percentage (batched, high water mark - never decreases) */
	updateContextUsage: (sessionId: string, percentage: number) => void;
	/** Reset context window percentage to a specific value (bypasses high water mark) */
	resetContextUsage: (sessionId: string, percentage: number) => void;
	/** Mark user message as delivered (batched) */
	markDelivered: (sessionId: string, tabId: string) => void;
	/** Update bytes received in current cycle (batched, accumulated) */
	updateCycleBytes: (sessionId: string, bytes: number) => void;
	/** Update tokens in current cycle (batched, accumulated) */
	updateCycleTokens: (sessionId: string, tokens: number) => void;
	/** Mark tab as read/unread (batched, last wins) */
	markUnread: (sessionId: string, tabId: string, unread: boolean) => void;
	/** Force immediate flush of all pending updates */
	flushNow: () => void;
}

export interface UseBatchedSessionUpdatesReturn extends BatchedUpdater {
	/** Whether there are pending updates waiting to be flushed */
	hasPending: boolean;
}

/**
 * Hook that batches session updates to reduce React re-renders.
 *
 * Uses sessionStore.setSessions() directly instead of requiring a React setState
 * function as a parameter. This decouples the batcher from the React component tree,
 * so it no longer needs to be instantiated inside a specific provider.
 *
 * @param flushInterval - How often to flush accumulated updates (default 150ms)
 * @returns BatchedUpdater with methods to queue updates and flush them
 */
export function useBatchedSessionUpdates(
	flushInterval: number = DEFAULT_BATCH_FLUSH_INTERVAL
): UseBatchedSessionUpdatesReturn {
	// Accumulated updates per session
	const accumulatorRef = useRef<Map<string, SessionAccumulator>>(new Map());
	// Timer ID for periodic flushing
	const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
	// Track if there are pending updates
	const hasPendingRef = useRef(false);

	/**
	 * Get or create accumulator for a session
	 */
	const getAccumulator = useCallback((sessionId: string): SessionAccumulator => {
		let acc = accumulatorRef.current.get(sessionId);
		if (!acc) {
			acc = { logAccumulators: new Map() };
			accumulatorRef.current.set(sessionId, acc);
		}
		return acc;
	}, []);

	/**
	 * Apply all accumulated updates to sessions state
	 */
	const flush = useCallback(() => {
		const updates = accumulatorRef.current;
		if (updates.size === 0) {
			hasPendingRef.current = false;
			return;
		}

		// Clear the accumulator before applying updates (to avoid race conditions)
		accumulatorRef.current = new Map();
		hasPendingRef.current = false;

		// Drain any pending 120ms-batched thinking chunks for AI tabs about to
		// commit stdout so thinking always lands BEFORE stdout (preserving sticky
		// thinking entries and keeping inline thinking-clear ordered).
		for (const [sessionId, acc] of updates) {
			for (const logAcc of acc.logAccumulators.values()) {
				if (logAcc.isAi && logAcc.tabId && !logAcc.isStderr) {
					drainThinkingForTab(sessionId, logAcc.tabId);
				}
			}
		}

		useSessionStore.getState().setSessions((prev: Session[]) => {
			// PERF: Track whether any session was actually modified.
			// If no session in prev matched an accumulator entry, return prev
			// unchanged to preserve referential identity and skip a React re-render.
			// This avoids ~7 unnecessary re-renders/sec when agents stream data for
			// sessions that were removed between accumulation and flush.
			let anyChanged = false;

			const next = prev.map((session) => {
				const acc = updates.get(session.id);
				if (!acc) return session;

				anyChanged = true;
				let updatedSession = { ...session };

				// Apply log accumulations
				if (acc.logAccumulators.size > 0) {
					// Process AI tab logs
					const aiTabLogs = new Map<
						string,
						{
							data: string;
							isStderr: boolean;
							timestamp: number;
							turnSettings?: LogAccumulator['turnSettings'];
						}[]
					>();
					let shellStdout = '';
					let shellStderr = '';
					let shellStdoutTimestamp = 0;
					let shellStderrTimestamp = 0;

					for (const [_key, logAcc] of acc.logAccumulators) {
						const combinedData = logAcc.chunks.join('');
						if (!combinedData) continue;

						if (logAcc.isAi && logAcc.tabId) {
							// Keep each channel separate in the order it first arrived. The
							// accumulator already coalesced chunks within that channel.
							const existing = aiTabLogs.get(logAcc.tabId);
							const logData = {
								data: combinedData,
								isStderr: logAcc.isStderr,
								timestamp: logAcc.timestamp,
								turnSettings: logAcc.turnSettings,
							};
							if (existing) {
								existing.push(logData);
							} else {
								aiTabLogs.set(logAcc.tabId, [logData]);
							}
						} else {
							// Shell log
							if (logAcc.isStderr) {
								shellStderr += combinedData;
								shellStderrTimestamp = Math.max(shellStderrTimestamp, logAcc.timestamp);
							} else {
								shellStdout += combinedData;
								shellStdoutTimestamp = Math.max(shellStdoutTimestamp, logAcc.timestamp);
							}
						}
					}

					// Apply AI tab logs
					if (aiTabLogs.size > 0 && updatedSession.aiTabs) {
						// When the session's resolved Claude mode is interactive, tag
						// non-stderr entries with renderStyle: 'text-stream' so the
						// "Captured via interactive TUI" footer pill renders on them.
						// stderr stays untagged - error frames aren't interactive output.
						const isInteractive = updatedSession.claudeInteractive?.mode === 'interactive';

						const openLogCount = updatedSession.aiTabs.length;
						const loggedTabs = [
							...updatedSession.aiTabs,
							...(updatedSession.orphanedThinkingTabs ?? []),
						].map((tab) => {
							const logChannels = aiTabLogs.get(tab.id);
							if (!logChannels) return tab;
							const hasStdout = logChannels.some((log) => !log.isStderr);

							// ThinkingMode contract - inline clear point.
							// When new assistant text arrives, drop transient thinking entries
							// from prior reasoning unless sticky mode is on. Tool entries stay
							// retained independently so Show Tool Calls works regardless of
							// ThinkingMode. The matching exit-time clear lives in
							// useAgentListeners -> cleanupExitedTabLogs.
							const shouldDropThinking =
								hasStdout &&
								tab.showThinking !== 'sticky' &&
								tab.logs.some((log) => log.source === 'thinking');
							const updatedLogs = shouldDropThinking
								? tab.logs.filter((log) => log.source !== 'thinking')
								: tab.logs.slice();
							for (const logData of logChannels) {
								const lastLog = updatedLogs[updatedLogs.length - 1];

								// Determine the source based on stderr flag
								const logSource = logData.isStderr ? 'stderr' : 'stdout';

								// Time-based grouping for AI output (500ms window). canAppendToLogEntry
								// answers both halves of "may this be appended to": same source, AND not
								// a self-contained card. Source alone is not enough - a `!` command's
								// output card is `source: 'stdout'` but owns its own text, so streamed
								// agent output used to land inside it. See utils/logEntries.ts.
								//
								// (A `logger.warn` for "refusing to coalesce into a non-stream entry"
								// used to sit here. It was unreachable: it required lastLog.source to
								// equal logSource while NOT being stdout/stderr, but logSource is always
								// one of those two. It never fired for the bug it was meant to catch.)
								const shouldGroup =
									canAppendToLogEntry(lastLog, logSource) &&
									lastLog.turnProvider === logData.turnSettings?.turnProvider &&
									logData.timestamp - lastLog.timestamp < 500;

								const shouldTagInteractive =
									isInteractive &&
									logData.turnSettings?.turnProvider === 'claude-code' &&
									!logData.isStderr;

								// Stamp the turn's codified model/effort onto the entry so the
								// transcript records which configuration produced this response
								// (rendered as footer pills next to the token-source pill). Read
								// from the tab's send-time stamp, never the live tab/agent values:
								// a model change made while this turn streams applies to the NEXT
								// message, not to the one already running.
								const turnSettings = logData.turnSettings ?? {
									turnProvider: resolveTurnProvider(tab, session),
									...(tab.turnModel ? { turnModel: tab.turnModel } : {}),
									...(tab.turnEffort ? { turnEffort: tab.turnEffort } : {}),
									...(tab.turnRunOn ? { turnRunOn: tab.turnRunOn } : {}),
									...(tab.turnAuto ? { turnAuto: tab.turnAuto } : {}),
								};

								if (shouldGroup) {
									updatedLogs[updatedLogs.length - 1] = {
										...lastLog,
										text: lastLog.text + logData.data,
										...(shouldTagInteractive ? { renderStyle: 'text-stream' } : {}),
										...turnSettings,
									};
								} else {
									const newLog: LogEntry = {
										id: generateId(),
										timestamp: logData.timestamp,
										source: logSource,
										text: logData.data,
										...(shouldTagInteractive ? { renderStyle: 'text-stream' } : {}),
										...turnSettings,
									};
									updatedLogs.push(newLog);
								}
							}
							return { ...tab, logs: updatedLogs };
						});
						updatedSession = {
							...updatedSession,
							aiTabs: loggedTabs.slice(0, openLogCount),
							...(updatedSession.orphanedThinkingTabs
								? { orphanedThinkingTabs: loggedTabs.slice(openLogCount) }
								: {}),
						};
					}

					// Apply shell logs (legacy fallback - only when no terminal tabs present)
					// TODO: Remove shellLogs once terminal tabs migration is complete
					if ((shellStdout || shellStderr) && !updatedSession.terminalTabs?.length) {
						const shellLogs = [...updatedSession.shellLogs];

						if (shellStdout) {
							const lastLog = shellLogs[shellLogs.length - 1];
							const shouldGroup =
								canAppendToLogEntry(lastLog, 'stdout') && updatedSession.state === 'busy';

							if (shouldGroup) {
								shellLogs[shellLogs.length - 1] = {
									...lastLog,
									text: lastLog.text + shellStdout,
								};
							} else {
								shellLogs.push({
									id: generateId(),
									timestamp: shellStdoutTimestamp || Date.now(),
									source: 'stdout',
									text: shellStdout,
								});
							}
						}

						if (shellStderr) {
							const lastLog = shellLogs[shellLogs.length - 1];
							const shouldGroup =
								canAppendToLogEntry(lastLog, 'stderr') && updatedSession.state === 'busy';

							if (shouldGroup) {
								shellLogs[shellLogs.length - 1] = {
									...lastLog,
									text: lastLog.text + shellStderr,
								};
							} else {
								shellLogs.push({
									id: generateId(),
									timestamp: shellStderrTimestamp || Date.now(),
									source: 'stderr',
									text: shellStderr,
								});
							}
						}

						updatedSession = { ...updatedSession, shellLogs };
					}
				}

				// Apply status update
				if (acc.status !== undefined) {
					updatedSession = { ...updatedSession, state: acc.status };
				}

				// Apply tab status updates
				if (acc.tabStatuses && acc.tabStatuses.size > 0 && updatedSession.aiTabs) {
					updatedSession = {
						...updatedSession,
						aiTabs: updatedSession.aiTabs.map((tab) => {
							const newStatus = acc.tabStatuses?.get(tab.id);
							if (newStatus !== undefined) {
								return { ...tab, state: newStatus };
							}
							return tab;
						}),
					};
				}

				// Apply usage stats
				if (acc.usageDeltas && acc.usageDeltas.size > 0) {
					// Session-level usage
					const sessionUsageDelta = acc.usageDeltas.get(null);
					if (sessionUsageDelta) {
						const existing = updatedSession.usageStats;
						if (sessionUsageDelta.contextWindowCorrectionOnly) {
							// Window-only correction: its token/cost fields replay an already-counted
							// turn, so keep every accumulated total and update only the context window.
							// No prior stats means nothing was counted, so the replay seeds it.
							updatedSession = {
								...updatedSession,
								usageStats: {
									...(existing ?? sessionUsageDelta),
									...mergeContextWindow(sessionUsageDelta, existing),
								},
							};
						} else {
							updatedSession = {
								...updatedSession,
								usageStats: {
									inputTokens: (existing?.inputTokens || 0) + sessionUsageDelta.inputTokens,
									outputTokens: (existing?.outputTokens || 0) + sessionUsageDelta.outputTokens,
									cacheReadInputTokens:
										(existing?.cacheReadInputTokens || 0) + sessionUsageDelta.cacheReadInputTokens,
									cacheCreationInputTokens:
										(existing?.cacheCreationInputTokens || 0) +
										sessionUsageDelta.cacheCreationInputTokens,
									totalCostUsd: (existing?.totalCostUsd || 0) + sessionUsageDelta.totalCostUsd,
									reasoningTokens:
										(existing?.reasoningTokens || 0) + (sessionUsageDelta.reasoningTokens || 0),
									...mergeContextWindow(sessionUsageDelta, existing),
								},
							};
						}
					}

					// Tab-level usage
					if (updatedSession.aiTabs) {
						const usageByTab = new Map<string, Array<[string, UsageStats]>>();
						for (const [key, delta] of acc.usageDeltas) {
							if (key === null) continue;
							const tabId = acc.usageOwners?.get(key)?.tabId ?? key;
							const deltas = usageByTab.get(tabId) ?? [];
							deltas.push([key, delta]);
							usageByTab.set(tabId, deltas);
						}
						const openCount = updatedSession.aiTabs.length;
						const updatedTabs = [
							...updatedSession.aiTabs,
							...(updatedSession.orphanedThinkingTabs ?? []),
						].map((tab) => {
							return (usageByTab.get(tab.id) ?? []).reduce((tab, [key, tabUsageDelta]) => {
								const captured = acc.usageOwners?.get(key);
								const owner = captured?.provider ?? resolveTurnProvider(tab, updatedSession);

								const existing =
									owner === resolveTabProvider(tab, updatedSession)
										? tab.usageStats
										: tab.providerSessions?.[owner]?.usageStats;
								if (tabUsageDelta.contextWindowCorrectionOnly) {
									// Window-only correction: preserve this tab's already-counted
									// tokens/cost and update only the context window.
									return updateProviderSlot(tab, updatedSession, owner, {
										usageStats: {
											...(existing ?? tabUsageDelta),
											...mergeContextWindow(tabUsageDelta, existing),
										},
									});
								}
								// An "output-only" delta carries new output tokens but zero
								// input/cache. Copilot CLI streams these per-turn (each
								// assistant.message reports only outputTokens; the real
								// input/cache/context snapshot lands once on exit via disk
								// reconciliation). Replacing input/cache with these zeros would
								// wipe the reconciled context-window gauge to 0 the moment the
								// next turn starts producing output. Preserve the prior snapshot
								// for output-only deltas; a real usage report (any input or
								// cache) still replaces it. No legitimate full snapshot consumes
								// zero input AND zero cache while producing output, so this is
								// safe for every agent.
								const isOutputOnlyDelta =
									tabUsageDelta.inputTokens === 0 &&
									tabUsageDelta.cacheReadInputTokens === 0 &&
									tabUsageDelta.cacheCreationInputTokens === 0 &&
									tabUsageDelta.outputTokens > 0;
								// The occupancy snapshot rides with the input/cache fields it
								// describes: replaced by a real report (and dropped when that
								// report carries none, so a stale snapshot is never paired with
								// a newer turn's totals), kept across an output-only delta. The
								// header gauge measures it instead of the turn's summed spend.
								const occupancySnapshot = isOutputOnlyDelta
									? existing?.absoluteUsage
									: tabUsageDelta.absoluteUsage;
								return updateProviderSlot(tab, updatedSession, owner, {
									usageStats: {
										inputTokens: isOutputOnlyDelta
											? (existing?.inputTokens ?? 0)
											: tabUsageDelta.inputTokens, // Current (not accumulated)
										cacheReadInputTokens: isOutputOnlyDelta
											? (existing?.cacheReadInputTokens ?? 0)
											: tabUsageDelta.cacheReadInputTokens,
										cacheCreationInputTokens: isOutputOnlyDelta
											? (existing?.cacheCreationInputTokens ?? 0)
											: tabUsageDelta.cacheCreationInputTokens,
										...mergeContextWindow(tabUsageDelta, existing),
										outputTokens: tabUsageDelta.outputTokens, // Current (not accumulated)
										totalCostUsd: (existing?.totalCostUsd || 0) + tabUsageDelta.totalCostUsd,
										reasoningTokens: tabUsageDelta.reasoningTokens,
										...(occupancySnapshot ? { absoluteUsage: occupancySnapshot } : {}),
									},
								});
							}, tab);
						});
						updatedSession = {
							...updatedSession,
							aiTabs: updatedTabs.slice(0, openCount),
							...(updatedSession.orphanedThinkingTabs
								? { orphanedThinkingTabs: updatedTabs.slice(openCount) }
								: {}),
						};
					}
				}

				// Apply context usage - always use the latest reported value
				// Context percentage reflects CURRENT context usage from Claude, not historical max
				if (acc.contextUsage !== undefined) {
					updatedSession = { ...updatedSession, contextUsage: acc.contextUsage };
				}

				// Apply delivered markers
				if (acc.deliveredTabs && acc.deliveredTabs.size > 0 && updatedSession.aiTabs) {
					updatedSession = {
						...updatedSession,
						aiTabs: updatedSession.aiTabs.map((tab) => {
							if (!acc.deliveredTabs?.has(tab.id)) return tab;

							// Find the last undelivered user message and mark it delivered
							let lastUserIndex = -1;
							for (let i = tab.logs.length - 1; i >= 0; i--) {
								const log = tab.logs[i];
								if (log.source === 'user' && !log.delivered) {
									lastUserIndex = i;
									break;
								}
							}

							if (lastUserIndex === -1) return tab;

							const nextLogs = tab.logs.slice();
							nextLogs[lastUserIndex] = { ...tab.logs[lastUserIndex], delivered: true };
							return {
								...tab,
								logs: nextLogs,
							};
						}),
					};
				}

				// Apply cycle bytes
				if (acc.cycleBytesDelta !== undefined) {
					updatedSession = {
						...updatedSession,
						currentCycleBytes: (updatedSession.currentCycleBytes || 0) + acc.cycleBytesDelta,
					};
				}

				// Apply cycle tokens
				if (acc.cycleTokensDelta !== undefined) {
					updatedSession = {
						...updatedSession,
						currentCycleTokens: (updatedSession.currentCycleTokens || 0) + acc.cycleTokensDelta,
					};
				}

				// Apply unread markers
				if (acc.unreadTabs && acc.unreadTabs.size > 0 && updatedSession.aiTabs) {
					updatedSession = {
						...updatedSession,
						aiTabs: updatedSession.aiTabs.map((tab) => {
							const unread = acc.unreadTabs?.get(tab.id);
							if (unread === undefined) return tab;
							// A hidden consult tab is answered in the background and draws no
							// chip, so it must never be SET unread - there would be nothing on
							// screen to clear the badge with. Clearing one is still allowed.
							if (unread && isAiTabHidden(tab)) return tab;
							return { ...tab, hasUnread: unread };
						}),
					};
				}

				return updatedSession;
			});

			return anyChanged ? next : prev;
		});
	}, []);

	/**
	 * Arm a single deferred flush timer when the first update arrives.
	 * Idle sessions run zero timers.
	 */
	const markPending = useCallback(() => {
		hasPendingRef.current = true;
		if (!timerRef.current) {
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				if (hasPendingRef.current) {
					flush();
				}
			}, flushInterval);
		}
	}, [flushInterval, flush]);

	useEffect(() => {
		return () => {
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			// Flush any pending updates on unmount
			flush();
		};
	}, [flush]);

	/**
	 * Queue methods (memoized for stability)
	 */
	const appendLog = useCallback(
		(
			sessionId: string,
			tabId: string | null,
			isAi: boolean,
			data: string,
			isStderr: boolean = false
		) => {
			if (!data) return;

			let acc = getAccumulator(sessionId);
			const owner = useSessionStore.getState().sessions.find((session) => session.id === sessionId);
			const tab =
				owner?.aiTabs.find((candidate) => candidate.id === tabId) ??
				owner?.orphanedThinkingTabs?.find((candidate) => candidate.id === tabId);
			const provider = owner && isAi ? resolveTurnProvider(tab, owner) : undefined;
			const key = `${tabId || 'shell'}-${isStderr ? 'stderr' : 'stdout'}-${provider ?? ''}`;
			if (
				isAi &&
				[...acc.logAccumulators.values()].some(
					(pending) => pending.tabId === tabId && pending.turnSettings?.turnProvider !== provider
				)
			) {
				flush();
				acc = getAccumulator(sessionId);
			}

			let logAcc = acc.logAccumulators.get(key);
			if (!logAcc) {
				logAcc = {
					sessionId,
					tabId,
					isAi,
					isStderr,
					chunks: [],
					timestamp: Date.now(),
					...(provider && {
						turnSettings: {
							turnProvider: provider,
							turnModel: tab?.turnModel,
							turnEffort: tab?.turnEffort,
							turnRunOn: tab?.turnRunOn,
							turnAuto: tab?.turnAuto,
						},
					}),
				};
				acc.logAccumulators.set(key, logAcc);
			}

			logAcc.chunks.push(data);
			logAcc.timestamp = Date.now();
			markPending();
		},
		[getAccumulator, flush, markPending]
	);

	const setStatus = useCallback(
		(sessionId: string, status: SessionState) => {
			const acc = getAccumulator(sessionId);
			acc.status = status;
			markPending();
		},
		[getAccumulator, markPending]
	);

	const setTabStatus = useCallback(
		(sessionId: string, tabId: string, status: 'idle' | 'busy') => {
			const acc = getAccumulator(sessionId);
			if (!acc.tabStatuses) {
				acc.tabStatuses = new Map();
			}
			acc.tabStatuses.set(tabId, status);
			markPending();
		},
		[getAccumulator, markPending]
	);

	const updateUsage = useCallback(
		(sessionId: string, tabId: string | null, usage: UsageStats) => {
			const acc = getAccumulator(sessionId);
			if (!acc.usageDeltas) {
				acc.usageDeltas = new Map();
			}

			const owner = useSessionStore.getState().sessions.find((session) => session.id === sessionId);
			const tab =
				owner?.aiTabs.find((candidate) => candidate.id === tabId) ??
				owner?.orphanedThinkingTabs?.find((candidate) => candidate.id === tabId);
			const provider = owner ? resolveTurnProvider(tab, owner) : undefined;
			const usageKey = tabId && provider ? `${tabId}:${provider}` : tabId;
			if (tabId && provider && usageKey) {
				acc.usageOwners ??= new Map();
				acc.usageOwners.set(usageKey, { tabId, provider });
			}
			const existing = acc.usageDeltas.get(usageKey);

			// A context-window correction replays an already-counted turn, so it must
			// never add tokens/cost. Fold its corrected window onto a real delta still
			// pending in this batch (keeping that turn's tokens), or park a zero-token
			// correction the flush applies as window-only against the committed stats.
			if (usage.contextWindowCorrectionOnly) {
				acc.usageDeltas.set(
					usageKey,
					existing
						? {
								...existing,
								...mergeContextWindow(usage, existing),
							}
						: {
								inputTokens: 0,
								outputTokens: 0,
								cacheReadInputTokens: 0,
								cacheCreationInputTokens: 0,
								totalCostUsd: 0,
								reasoningTokens: 0,
								contextWindow: usage.contextWindow,
								contextWindowResolved: usage.contextWindowResolved,
								contextWindowModel: usage.contextWindowModel,
								contextWindowCorrectionOnly: true,
							}
				);
				markPending();
				return;
			}

			if (existing) {
				// For tab-level: inputTokens etc. are current (not accumulated), but outputTokens and cost are accumulated
				if (tabId !== null) {
					acc.usageDeltas.set(usageKey, {
						inputTokens: usage.inputTokens,
						cacheReadInputTokens: usage.cacheReadInputTokens,
						cacheCreationInputTokens: usage.cacheCreationInputTokens,
						...mergeContextWindow(usage, existing),
						outputTokens: usage.outputTokens,
						totalCostUsd: existing.totalCostUsd + usage.totalCostUsd,
						reasoningTokens: usage.reasoningTokens,
						...(usage.absoluteUsage ? { absoluteUsage: usage.absoluteUsage } : {}),
					});
				} else {
					// Session-level: all values are accumulated
					acc.usageDeltas.set(usageKey, {
						inputTokens: existing.inputTokens + usage.inputTokens,
						outputTokens: existing.outputTokens + usage.outputTokens,
						cacheReadInputTokens: existing.cacheReadInputTokens + usage.cacheReadInputTokens,
						cacheCreationInputTokens:
							existing.cacheCreationInputTokens + usage.cacheCreationInputTokens,
						totalCostUsd: existing.totalCostUsd + usage.totalCostUsd,
						reasoningTokens: (existing.reasoningTokens || 0) + (usage.reasoningTokens || 0),
						...mergeContextWindow(usage, existing),
					});
				}
			} else {
				acc.usageDeltas.set(usageKey, { ...usage });
			}
			markPending();
		},
		[getAccumulator, markPending]
	);

	const updateContextUsage = useCallback(
		(sessionId: string, percentage: number) => {
			const acc = getAccumulator(sessionId);
			acc.contextUsage = percentage;
			markPending();
		},
		[getAccumulator, markPending]
	);

	// resetContextUsage now does the same as updateContextUsage since we removed high water mark
	const resetContextUsage = useCallback(
		(sessionId: string, percentage: number) => {
			const acc = getAccumulator(sessionId);
			acc.contextUsage = percentage;
			markPending();
		},
		[getAccumulator, markPending]
	);

	const markDelivered = useCallback(
		(sessionId: string, tabId: string) => {
			const acc = getAccumulator(sessionId);
			if (!acc.deliveredTabs) {
				acc.deliveredTabs = new Set();
			}
			acc.deliveredTabs.add(tabId);
			markPending();
		},
		[getAccumulator, markPending]
	);

	const updateCycleBytes = useCallback(
		(sessionId: string, bytes: number) => {
			const acc = getAccumulator(sessionId);
			acc.cycleBytesDelta = (acc.cycleBytesDelta || 0) + bytes;
			markPending();
		},
		[getAccumulator, markPending]
	);

	const updateCycleTokens = useCallback(
		(sessionId: string, tokens: number) => {
			const acc = getAccumulator(sessionId);
			acc.cycleTokensDelta = (acc.cycleTokensDelta || 0) + tokens;
			markPending();
		},
		[getAccumulator, markPending]
	);

	const markUnread = useCallback(
		(sessionId: string, tabId: string, unread: boolean) => {
			const acc = getAccumulator(sessionId);
			if (!acc.unreadTabs) {
				acc.unreadTabs = new Map();
			}
			acc.unreadTabs.set(tabId, unread);
			markPending();
		},
		[getAccumulator, markPending]
	);

	const flushNow = useCallback(() => {
		if (timerRef.current) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
		flush();
	}, [flush]);

	// Return memoized object to prevent unnecessary re-renders in consumers
	return useMemo(
		() => ({
			appendLog,
			setStatus,
			setTabStatus,
			updateUsage,
			updateContextUsage,
			resetContextUsage,
			markDelivered,
			updateCycleBytes,
			updateCycleTokens,
			markUnread,
			flushNow,
			get hasPending() {
				return hasPendingRef.current;
			},
		}),
		[
			appendLog,
			setStatus,
			setTabStatus,
			updateUsage,
			updateContextUsage,
			resetContextUsage,
			markDelivered,
			updateCycleBytes,
			updateCycleTokens,
			markUnread,
			flushNow,
		]
	);
}
