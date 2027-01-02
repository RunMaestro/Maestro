import { projectTabProvider, resolveTurnProvider } from '../../../utils/providerTabSessions';
/**
 * useAgentExitListener - registers `window.maestro.process.onExit`
 *
 * Orchestration only: pure logic lives in `helpers/exitDequeue`,
 * `helpers/exitTabCleanup`, `helpers/exitGitRefresh`, and
 * `helpers/exitSynopsis`. This hook coordinates them in the original
 * sequence:
 *  1. Parse the rawSessionId. Bail on terminal-tab and batch suffixes.
 *  2. Verify the process is actually gone (avoids "ghost" exits).
 *  3. Gather toast + synopsis data BEFORE the state update so the
 *     reducer stays pure.
 *  4. Apply the AI / terminal state transition via `updateSessionWith`.
 *  5. Fire git-refs refresh, query-stats record, queued-item dispatch,
 *     completion toast, and async synopsis spawn (in that order).
 *
 * Receives the shared `activeHiddenToolRef` from the coordinator and
 * deletes the per-tab entry on exit so subsequent tool events don't
 * dangle.
 */

import { useEffect, useRef } from 'react';
import { getClaudeTokenSourceFields } from '../../../../shared/claudeTokenMode';
import {
	mapSessionTab,
	settleInFlightProviderHandoff,
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../../../stores/sessionStore';
import {
	clearRetryIfSettled,
	hasPendingRetry,
	noteFailedTurnExited,
	queueRetryHolds,
} from '../../../stores/retryStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { notifyToast, triggerCustomNotification } from '../../../stores/notificationStore';
import { announceAgentFinished } from '../../../services/spokenNotices';
import { REGEX_AI_TAB } from '../../../utils/sessionIdParser';
import { isQuickChatTab } from '../../../services/quickChatEngine';
import { JUDGE_HANDOFF_OPENING } from '../../../../shared/pianola/ask-toast';
import { isQuietCompletionTab } from '../../../utils/unifiedTabOrderUtils';
import {
	getActiveTab,
	markOrphanRunningQueuedItem,
	markTabRunningQueuedItem,
	resolveQueuedItemTarget,
	settleClosedTabCopy,
} from '../../../utils/tabHelpers';
import { foldParkedIntoOpenTabs } from '../../../../shared/aiTabTurnState';
import { summarizeAnswer } from '../../../../shared/maestro-lib/turns/summary';
import { historyEntryTabName } from '../../../../shared/maestro-lib/store/tab-display';
import { generateId } from '../../../utils/ids';
import { logger } from '../../../utils/logger';
import { cleanupExitedTabLogs } from './helpers/exitTabCleanup';
import { settleOpenToolCalls } from '../../../../shared/types';
import { takeStopRunHere } from '../../../services/turnInterrupt';
import { withCanceledNote } from '../../../utils/canceledNote';
import { chooseNextQueuedItem, exitQueueHoldContext } from './helpers/exitDequeue';
import { takeNextRunnableQueueItem } from '../../../utils/executionQueue';
import { queueItemHeld } from '../../../utils/queueHolds';
import { isQueueHeldForQuit } from '../../../stores/quitWhenIdleStore';
import { refreshGitRefsAfterTerminalExit } from './helpers/exitGitRefresh';
import {
	runExitSynopsis,
	exitConversationId,
	shouldRunSynopsisOnExit,
	turnDidMeaningfulWork,
	turnSenderHost,
	type SynopsisData,
	type RunExitSynopsisDeps,
} from './helpers/exitSynopsis';
import { thinkingLogsRecorded } from './helpers/thinkingLogs';
import { drainTurnUsage, turnUsageStatsFields } from '../../../../shared/turnUsageLedger';
import { turnModelStatsFields, type TurnModelStatsFields } from '../../../../shared/autoTurn';
import { getPrompt } from '../../../services/promptCache';
import { autoDriveFinishedTurn } from '../../../services/autoDrive';
import { chatTurnStatsOrigin } from '../../../../shared/autoDrive';
import { isUserTurnStart } from '../../../../shared/maestro-lib/agents/rules';
import type { QueryEvent } from '../../../../shared/stats-types';
import { checkFinishedTurnForDecline } from '../../../services/declinedStep';
import { handBackDetachedTurn } from '../../../services/detachedTurn';
import { summarizeFinishedDelegations } from '../../../services/delegationSummary';
import { releaseMentionHandoff } from '../../../services/crossAgentHandoff';
import { useOwnedSessionGate, useOwnedSideEffectGate } from './useOwnedSessionGate';
import { drainThinkingForTab } from './useAgentThinkingListener';
import { cancelPendingToolUpdates } from './useAgentToolExecutionListener';
import type {
	AITab,
	LogEntry,
	QueuedItem,
	Session,
	SessionState,
	UsageStats,
} from '../../../types';
import type { UseAgentListenersDeps, ToolProgressState } from './types';
import { isDrivenByPianola } from '../../../services/pianolaDriving';
import { sentFromFields } from '../../../services/thisComputer';

export interface UseAgentExitListenerDeps {
	getBatchStateRef: UseAgentListenersDeps['getBatchStateRef'];
	processQueuedItemRef: UseAgentListenersDeps['processQueuedItemRef'];
	addHistoryEntryRef: UseAgentListenersDeps['addHistoryEntryRef'];
	spawnBackgroundSynopsisRef: UseAgentListenersDeps['spawnBackgroundSynopsisRef'];
	rightPanelRef: UseAgentListenersDeps['rightPanelRef'];
	batchedUpdater: UseAgentListenersDeps['batchedUpdater'];
	activeHiddenToolRef: React.RefObject<
		Map<string, { toolName: string; toolState?: ToolProgressState }>
	>;
}

/**
 * Dequeue the item the post-reducer dispatch will spawn (`queuedItemToProcess`) and
 * mark its target tab busy, in lockstep with that spawn. Without this the item stays
 * queued and the deferred dispatch sends it again. `orphans` is the parked list as the
 * caller leaves it after this exit, `held` the tabs whose items may not run yet. Returns
 * undefined when that dispatch is not this state's to make.
 */
function dispatchSelectedQueueItem(
	s: Session,
	orphans: AITab[],
	selectedItemId: string | undefined,
	held: Parameters<typeof takeNextRunnableQueueItem>[1]
): Session | undefined {
	const { item: next, remaining } = takeNextRunnableQueueItem(s.executionQueue, held);
	if (!selectedItemId || !next || next.id !== selectedItemId) return undefined;
	const target = resolveQueuedItemTarget(
		{ ...s, orphanedThinkingTabs: orphans.length > 0 ? orphans : undefined },
		next
	);
	if (!target) return undefined;
	return {
		...s,
		aiTabs: mapSessionTab(s.aiTabs, target.tabId, (tab) => markTabRunningQueuedItem(tab, next, s)),
		orphanedThinkingTabs:
			orphans.length > 0 ? markOrphanRunningQueuedItem(orphans, target.tabId, next, s) : undefined,
		executionQueue: remaining,
		state: 'busy' as SessionState,
		busySource: 'ai',
		thinkingStartTime: Date.now(),
		currentCycleTokens: 0,
		currentCycleBytes: 0,
	};
}

/**
 * Whether the turn running on a tab raised an agent error. onAgentError lands before the exit and
 * stamps the tab. An error from before this turn began (a stale stamp a queued send did not clear)
 * is not this turn's outcome.
 */
function turnRaisedError(tab: AITab | undefined): boolean {
	return !!tab?.agentError && tab.agentError.timestamp >= (tab.thinkingStartTime ?? 0);
}

export function useAgentExitListener(deps: UseAgentExitListenerDeps): void {
	// Pending debounced synopses, keyed by `${sessionId}:${tabId}`. When the
	// Synopsis Debounce setting is on, each eligible exit (re)arms a timer here
	// instead of spawning immediately, so rapid-fire turns coalesce into one
	// synopsis. Flushed on unmount so in-flight work still reaches History.
	const debounceTimersRef = useRef<
		Map<string, { timer: ReturnType<typeof setTimeout>; data: SynopsisData; anyWork: boolean }>
	>(new Map());
	const ownedGate = useOwnedSessionGate();
	const sideEffectGate = useOwnedSideEffectGate();

	useEffect(() => {
		const getSessions = () => useSessionStore.getState().sessions;
		const getGroups = () => useSessionStore.getState().groups;
		const getActiveSessionId = () => useSessionStore.getState().activeSessionId;

		// Shared deps for every synopsis spawn (immediate or debounced).
		const runSynopsisDeps: RunExitSynopsisDeps = {
			spawnBackgroundSynopsisRef: deps.spawnBackgroundSynopsisRef,
			addHistoryEntryRef: deps.addHistoryEntryRef,
			rightPanelRef: deps.rightPanelRef,
			getAutorunSynopsisPrompt: () => getPrompt('autorun-synopsis'),
			updateLastSynopsisTime: (sId, tId, time) => {
				updateAiTab(sId, tId, (tab) => ({ ...tab, lastSynopsisTime: time }));
			},
		};

		/**
		 * Route an eligible synopsis through the activity gate and (optionally) the
		 * debounce window.
		 *
		 * - Activity gate (always on): a turn that did no real work - a plain Q&A
		 *   with no tool use - is dropped. We never pay for a synopsis spawn or a
		 *   History entry on a turn that produced nothing.
		 * - Debounce (opt-in via `synopsisDebounceSeconds`): a work-turn arms or
		 *   resets a per-tab timer; a follow-up turn while one is pending extends
		 *   it. When it fires, a single synopsis covers everything since the last
		 *   recorded synopsis. A pure-Q&A turn with nothing pending arms nothing.
		 */
		const dispatchSynopsis = (data: SynopsisData, didWork: boolean): void => {
			const debounceSec = useSettingsStore.getState().synopsisDebounceSeconds || 0;

			if (debounceSec <= 0) {
				if (didWork) void runExitSynopsis(data, runSynopsisDeps);
				return;
			}

			const timers = debounceTimersRef.current;
			const key = `${data.sessionId}:${data.tabId ?? ''}`;
			const existing = timers.get(key);
			const anyWork = (existing?.anyWork ?? false) || didWork;
			// Don't arm a timer for a conversation that hasn't done any real work yet.
			if (!anyWork) return;

			if (existing) clearTimeout(existing.timer);
			const timer = setTimeout(() => {
				const entry = timers.get(key);
				timers.delete(key);
				if (entry?.anyWork) void runExitSynopsis(entry.data, runSynopsisDeps);
			}, debounceSec * 1000);
			// Always carry the latest turn's data so the synopsis resumes the most
			// recent agent session and reports the freshest duration.
			timers.set(key, { timer, data, anyWork: true });
		};

		const unsubscribe = window.maestro.process.onExit(
			async (sessionId: string, code: number, _signal, _neverStarted, canceled) => {
				// Window scoping: only the window that owns the agent runs exit side
				// effects (synopsis spawn, git refresh, history entry, queue dequeue).
				// Events are broadcast to every window, so a non-owning window must bail
				// here or those one-shot effects would fire once per open window.
				if (!ownedGate.current?.(sessionId)) return;
				if (sessionId.includes('-terminal-')) return;
				// A web-desktop client passes the ownership gate (it mirrors every
				// agent) but must only update what it RENDERS. The one-shot effects
				// below - synopsis, History entry, stats row, git refresh, queue
				// dequeue, spoken notification - belong to the desktop renderer alone.
				const ownsSideEffects = sideEffectGate.current?.(sessionId) ?? true;
				// A Stop pressed in a browser: only this window can write it into the saved transcript.
				const stoppedElsewhere =
					!takeStopRunHere(sessionId) && canceled === true && ownsSideEffects;
				// A failure at the end means Maestro ended the turn itself, after a sleep it did not survive.
				const endedLogs = (logs: LogEntry[]): LogEntry[] => {
					const last = logs[logs.length - 1];
					const failed = !!last?.agentError || !!last?.retryOutageId;
					return stoppedElsewhere && !failed ? withCanceledNote(logs) : logs;
				};

				logger.info('[onExit] Process exit event received:', undefined, {
					rawSessionId: sessionId,
					exitCode: code,
					timestamp: new Date().toISOString(),
				});

				let actualSessionId: string;
				let isFromAi: boolean;
				let tabIdFromSession: string | undefined;

				const aiTabMatch = sessionId.match(REGEX_AI_TAB);
				if (aiTabMatch) {
					actualSessionId = aiTabMatch[1];
					tabIdFromSession = aiTabMatch[2];
					isFromAi = true;
				} else if (sessionId.endsWith('-terminal')) {
					actualSessionId = sessionId.slice(0, -9);
					isFromAi = false;
				} else if (sessionId.includes('-batch-')) {
					return;
				} else {
					actualSessionId = sessionId;
					isFromAi = false;
				}

				// SAFETY CHECK: Verify the process is actually gone before mutating
				// any per-tab state. We hold off on clearing `activeHiddenToolRef`
				// until after this guard so a false-positive exit event doesn't
				// drop bookkeeping for a process that's still alive.
				if (isFromAi) {
					try {
						const activeProcesses = await window.maestro.process.getActiveProcesses();
						const processStillRunning = activeProcesses.some((p) => p.sessionId === sessionId);
						if (processStillRunning) {
							logger.warn(
								'[onExit] Process still running despite exit event, ignoring:',
								undefined,
								{
									sessionId,
									activeProcesses: activeProcesses.map((p) => p.sessionId),
								}
							);
							return;
						}
					} catch (error) {
						logger.error('[onExit] Failed to verify process status:', undefined, error);
					}
				}

				// Land everything the finished turn printed BEFORE anything below reads
				// or extends its transcript. Drain any 120ms-batched thinking chunks and
				// cancel pending throttled tool progress updates first so neither can
				// fire across the turn-end boundary. Output is batched for up to a flush
				// interval, and a `--print` run emits its whole reply on the final
				// result, an instant before this exit. Without the flush the reply is
				// still in the buffer when the reducer below appends the NEXT queued
				// message's card, so the transcript reads "next question, previous
				// answer": the turn that is now running looks finished, and the queue
				// behind it looks stalled. It also left the toast and synopsis quoting
				// the reply before last. (Issue #1022 added the flush further down,
				// ahead of the spawn, which is after the card is already in place.)
				if (isFromAi) {
					drainThinkingForTab(actualSessionId, tabIdFromSession);
					cancelPendingToolUpdates(actualSessionId, tabIdFromSession);
				}
				deps.batchedUpdater.flushNow();

				if (isFromAi && tabIdFromSession) {
					deps.activeHiddenToolRef.current?.delete(`${actualSessionId}:${tabIdFromSession}`);
					// Agent Resilience: if an auto-retry resend is still 'in-flight' at
					// exit, no retryable error re-scheduled it (agent-error fires before
					// exit), so the resent turn settled - clear the pending retry.
					clearRetryIfSettled(actualSessionId, tabIdFromSession);
				}

				let toastData: {
					title: string;
					summary: string;
					groupName: string;
					projectName: string;
					duration: number;
					agentSessionId?: string;
					tabName?: string;
					usageStats?: UsageStats;
					prompt?: string;
					response?: string;
					sessionSizeKB?: string;
					sessionId?: string;
					tabId?: string;
					agentType?: string;
					projectPath?: string;
					startTime?: number;
					isRemote?: boolean;
					/** Where the turn ran and what Auto chose, as frozen on the tab at send. */
					modelStats?: TurnModelStatsFields;
					/** Who the stats say started the turn. A message steered into it did not. */
					statsOrigin: Pick<QueryEvent, 'source' | 'autoDrive'>;
					/** The turn ended in an agent error (raised before this exit): it did not complete. */
					endedOnError?: boolean;
				} | null = null;
				let queuedItemToProcess: { sessionId: string; item: QueuedItem } | null = null;
				let synopsisData: SynopsisData | null = null;
				let synopsisDidWork = false;
				// The tab as its turn left it, before a queued message is drawn in it.
				let finishedTab: AITab | undefined;

				// Agent Resilience: does a given tab have a retry counting down? Read
				// AFTER clearRetryIfSettled above, so a resend that completed cleanly has
				// already been cleared and only a genuinely pending retry reads true.
				const isRetryPending = (tabId: string): boolean => hasPendingRetry(actualSessionId, tabId);
				// The agent's pending retries, read ONCE so chooseNextQueuedItem and the
				// reducer below walk the queue with the same holds: a retry holds its own
				// tab's items, a provider-wall retry holds the whole agent (queueHolds.ts).
				// If the two disagreed, a tab would be marked busy for a spawn that never
				// happens, or an item would dequeue with nothing running it.
				const retryHolds = queueRetryHolds(actualSessionId);
				const heldForQuit = isQueueHeldForQuit();
				const exitHeld = (sess: Session) =>
					queueItemHeld(exitQueueHoldContext(sess, tabIdFromSession, retryHolds, heldForQuit));

				// Only the full owning renderer consumes the shared queue. Attached
				// clients mirror its persisted decisions and never execute a second turn.
				if (isFromAi && ownsSideEffects) {
					const currentSession = getSessions().find((s) => s.id === actualSessionId);
					if (currentSession) {
						const queueDecision = chooseNextQueuedItem(
							currentSession,
							tabIdFromSession,
							retryHolds,
							heldForQuit
						);
						if (queueDecision.action === 'dequeue' && queueDecision.item) {
							queuedItemToProcess = {
								sessionId: actualSessionId,
								item: queueDecision.item,
							};
						}

						// Look up the completed tab in aiTabs first, then in orphanedThinkingTabs -
						// tabs closed mid-thinking land in the orphan list, and their exit still
						// needs to drive toast/synopsis side-effects.
						const completedTab = tabIdFromSession
							? currentSession.aiTabs?.find((tab) => tab.id === tabIdFromSession) ||
								currentSession.orphanedThinkingTabs?.find((tab) => tab.id === tabIdFromSession)
							: getActiveTab(currentSession);
						finishedTab = completedTab;
						const completedProvider = resolveTurnProvider(completedTab, currentSession);
						const completed = projectTabProvider(currentSession, completedTab, completedProvider);
						const logs = completedTab?.logs || [];
						let lastUserLog: LogEntry | undefined;
						let lastAiLog: LogEntry | undefined;
						for (let i = logs.length - 1; i >= 0; i--) {
							const entry = logs[i];
							if (!lastUserLog && entry.source === 'user') {
								lastUserLog = entry;
							} else if (!lastAiLog && (entry.source === 'stdout' || entry.source === 'ai')) {
								lastAiLog = entry;
							}
							if (lastUserLog && lastAiLog) break;
						}
						const completedTabData =
							currentSession.aiTabs?.find((tab) => tab.id === tabIdFromSession) ||
							currentSession.orphanedThinkingTabs?.find((tab) => tab.id === tabIdFromSession);
						const duration = completedTabData?.thinkingStartTime
							? Date.now() - completedTabData.thinkingStartTime
							: currentSession.thinkingStartTime
								? Date.now() - currentSession.thinkingStartTime
								: 0;

						const sessionSizeBytes = logs.reduce((sum, log) => sum + (log.text?.length || 0), 0);
						const sessionSizeKB = (sessionSizeBytes / 1024).toFixed(1);

						const effectiveGroupId =
							currentSession.groupId ||
							(currentSession.parentSessionId
								? getSessions().find((s) => s.id === currentSession.parentSessionId)?.groupId
								: undefined);
						const sessionGroup = effectiveGroupId
							? getGroups().find((g) => g.id === effectiveGroupId)
							: null;
						const groupName = sessionGroup?.name || 'Ungrouped';
						const projectName =
							currentSession.name || currentSession.cwd.split('/').pop() || 'Unknown';

						let title = 'Task Complete';
						if (lastUserLog?.text) {
							const userText = lastUserLog.text.trim();
							title = userText.length > 50 ? userText.substring(0, 47) + '...' : userText;
						}

						const summary = summarizeAnswer(lastAiLog?.text) || 'Completed successfully';

						// The agent's own id is the agent's provider's conversation: a turn of
						// another provider never falls back to it.
						const tabSessionId = exitConversationId(
							completedProvider === currentSession.toolType ? currentSession : {},
							completed.tab
						);
						// A detached turn's conversation is its own session, not the one the tab resumes.
						const agentSessionId = completedTab?.turnDetached
							? completedTab.turnDetached.agentSessionId
							: tabSessionId;
						// Same label the tab strip draws, via the one formatter. A hand-rolled
						// `substring(0, 8)` agrees with it on a UUID and disagrees on a Codex
						// thread id (`THREAD_A` vs the strip's `THR_ABC1`), so the history
						// entry recorded a placeholder that matched nothing on screen and that
						// no "is this just the id?" check could recognize.
						const tabName = historyEntryTabName(completedTab, tabSessionId);

						toastData = {
							title,
							summary,
							groupName,
							projectName,
							duration,
							agentSessionId,
							tabName,
							usageStats: completed.tab?.usageStats ?? currentSession.usageStats,
							prompt: lastUserLog?.text,
							response: lastAiLog?.text,
							sessionSizeKB,
							sessionId: actualSessionId,
							tabId: completedTab?.id,
							agentType: completedProvider,
							projectPath: currentSession.cwd,
							startTime: completedTabData?.thinkingStartTime || currentSession.thinkingStartTime,
							isRemote: !!(
								currentSession.sshRemoteId || currentSession.sessionSshRemoteConfig?.enabled
							),
							// Read from the tab's send-time stamps, never the live agent record:
							// a model source edited mid-turn must not refile the turn that is
							// already running somewhere else.
							modelStats: turnModelStatsFields({
								runOn: completedTab?.turnRunOnSource,
								auto: completedTab?.turnAuto,
							}),
							statsOrigin: chatTurnStatsOrigin([...logs].reverse().find(isUserTurnStart)),
							endedOnError: turnRaisedError(completedTabData),
						};

						if (agentSessionId && shouldRunSynopsisOnExit(currentSession, completedTab)) {
							synopsisDidWork = turnDidMeaningfulWork(
								logs,
								!!currentSession.pendingAICommandForSynopsis,
								thinkingLogsRecorded(completedTab?.showThinking)
							);
							// Desktop document/spec-mode Auto Run synopsizes each task from this
							// exit path: the synopsis is set up here and dispatched via
							// runExitSynopsis/dispatchSynopsis (which ultimately calls
							// spawnBackgroundSynopsisRef), rather than the batch runner invoking
							// the synopsis spawn directly per task. Honor the active run's
							// per-run model override so the synopsis spawns under the same model
							// as the run's tasks, matching the CLI batch processor. Same
							// precedence as every other spawn this run makes: run override wins
							// over the session default. Effort is intentionally not threaded:
							// SynopsisData.sessionConfig has no effort field.
							const runModelOverride =
								deps.getBatchStateRef.current?.(actualSessionId)?.runModelOverride;
							// Without a run override, resume on the model this tab's turn was
							// codified with at send (`turnModel`, which is the tab override
							// falling back to the agent's). The synopsis resumes the SAME
							// provider session, so a different model writes a model switch into
							// that thread: Codex then warns "This session was recorded with model
							// X but is resuming with Y" on the next real turn, and both turns
							// read the whole transcript cold. An undefined `turnModel` means the
							// provider default ran, so it is passed through as-is. A turn from a
							// provider the tab has since left keeps that provider's model.
							const turnModel =
								completedTab?.turnProvider === completed.agent.toolType
									? completedTab.turnModel
									: completed.agent.customModel;
							synopsisData = {
								sessionId: actualSessionId,
								cwd: currentSession.cwd,
								projectRoot: currentSession.projectRoot,
								agentSessionId,
								command: currentSession.pendingAICommandForSynopsis || 'Save to History',
								groupName,
								projectName,
								tabName,
								tabId: completedTab?.id,
								lastSynopsisTime: completedTab?.lastSynopsisTime,
								taskDuration: duration,
								hostname: turnSenderHost(completedTab),
								toolType: completedProvider,
								sessionConfig: {
									customPath: completed.agent.customPath,
									customArgs: completed.agent.customArgs,
									customEnvVars: completed.agent.customEnvVars,
									customModel: runModelOverride ?? turnModel,
									customContextWindow: completed.agent.customContextWindow,
									runOnOverride: completedTab?.turnRunOnTarget ??
										completed.agent.runOn ?? { type: 'provider' },
									// Carry the agent's Claude token source into the synopsis spawn so
									// it resolves the same TUI/Dynamic/API mode as a normal turn.
									// Shared extractor guarantees the SAME complete triple - no
									// partial/drifting forward possible.
									...getClaudeTokenSourceFields(completed.agent),
								},
							};
						}
					}
				}

				// The turn's outcome, read before the update below can start the tab's next turn. Only
				// this tab's error counts: another tab may have failed while this turn succeeded.
				const exitingSession = getSessions().find((s) => s.id === actualSessionId);
				const exitingTabId = tabIdFromSession ?? exitingSession?.activeTabId;
				const exitingTab =
					exitingSession?.aiTabs?.find((tab) => tab.id === exitingTabId) ??
					exitingSession?.orphanedThinkingTabs?.find((tab) => tab.id === exitingTabId);
				const turnSucceeded = code === 0 && !turnRaisedError(exitingTab);

				// Update state (pure function - no side effects)
				updateSessionWith(actualSessionId, (live) => {
					const current = foldParkedIntoOpenTabs(live);
					// A tab closed mid-turn: its history entry takes over what the turn wrote.
					const s =
						isFromAi && tabIdFromSession
							? settleClosedTabCopy(current, tabIdFromSession, (tab) =>
									cleanupExitedTabLogs(endedLogs(tab.logs), tab.id, tab)
								)
							: current;
					// If this exit belongs to a tab the user already closed while it was
					// still thinking, the tab is no longer in s.aiTabs - it lives in
					// s.orphanedThinkingTabs purely so the thinking pill can keep
					// surfacing it. Drop it from orphans and recompute session-level
					// busy state. Nothing else (queue, logs, synopsis, toast) needs to
					// touch aiTabs because the tab is gone.
					const orphanIndex =
						tabIdFromSession && s.orphanedThinkingTabs
							? s.orphanedThinkingTabs.findIndex((t) => t.id === tabIdFromSession)
							: -1;
					if (isFromAi && orphanIndex !== -1 && s.orphanedThinkingTabs) {
						// Before retiring the orphan, drain any follow-up the user queued on
						// it: a message queued on a tab keeps sending in the background after
						// the tab is closed (fire-and-forget). The orphan stays parked - it
						// carries the agent session id for continuity and is a valid dispatch
						// target - until its queued work is gone.
						const { item: nextItem, remaining: remainingQueue } = takeNextRunnableQueueItem(
							s.executionQueue,
							exitHeld(s)
						);
						const otherTabsBusy = s.aiTabs?.some((tab) => tab.state === 'busy') ?? false;
						// Dequeue only when the post-reducer dispatch will spawn this exact item.
						// A blocking error on another tab makes chooseNextQueuedItem select none.
						const runNextOnOrphan =
							!!nextItem &&
							queuedItemToProcess?.item.id === nextItem.id &&
							nextItem.tabId === tabIdFromSession &&
							(nextItem.forceParallel || nextItem.readOnlyMode || !otherTabsBusy);

						if (runNextOnOrphan && nextItem) {
							// Keep the orphan, mark it thinking again, and dequeue the item here
							// so it is not re-dispatched. processQueuedItem (queuedItemToProcess,
							// computed above via chooseNextQueuedItem) performs the actual spawn
							// against this same orphan tab id.
							const updatedOrphans = s.orphanedThinkingTabs.map((tab, i) => {
								if (i !== orphanIndex) return tab;
								// The follow-up starts a new turn, so the error the closed tab was
								// left with no longer describes it. Nothing else clears it: the
								// data listener only reaches tabs in aiTabs.
								const refreshed = {
									...tab,
									state: 'busy' as const,
									thinkingStartTime: Date.now(),
									agentError: undefined,
								};
								// Record the queued user message on the orphan's own log so a
								// later restore shows the background conversation. The streamed
								// response follows it there (see updateChatTabs).
								if (nextItem.type === 'message' && nextItem.text) {
									const logEntry: LogEntry = {
										id: generateId(),
										timestamp: Date.now(),
										source: 'user',
										text: nextItem.text,
										images: nextItem.images,
										...(nextItem.typed && { typed: nextItem.typed }),
										...sentFromFields(nextItem.originHost),
										...(nextItem.forceParallel && { forceParallel: true }),
										...(nextItem.autoDrive && { autoDrive: true }),
									};
									refreshed.logs = [...refreshed.logs, logEntry];
								}
								return refreshed;
							});
							return {
								...s,
								orphanedThinkingTabs: updatedOrphans,
								executionQueue: remainingQueue,
								state: 'busy' as SessionState,
								busySource: 'ai',
								thinkingStartTime: Date.now(),
								currentCycleTokens: 0,
								currentCycleBytes: 0,
							};
						}

						// Items queued for this orphan that can't run yet (another tab is
						// busy, or a retry is counting down): keep the orphan parked so it
						// survives to drain once the others finish. The idle-recovery path in useQueueProcessing then
						// dispatches it when the session next goes idle.
						const orphanHasPendingItems = s.executionQueue.some(
							(item) => item.tabId === tabIdFromSession
						);
						if (orphanHasPendingItems) {
							const updatedOrphans = s.orphanedThinkingTabs.map((tab, i) =>
								i === orphanIndex
									? { ...tab, state: 'idle' as const, thinkingStartTime: undefined }
									: tab
							);
							// The item the post-reducer dispatch spawns can belong to another tab queued
							// behind this one. Dequeue it here, as the retire path below does, or it is
							// sent twice.
							const dispatched = dispatchSelectedQueueItem(
								s,
								updatedOrphans,
								queuedItemToProcess?.item.id,
								exitHeld(s)
							);
							if (dispatched) return dispatched;
							const stillThinking = [...(s.aiTabs ?? []), ...updatedOrphans].some(
								(tab) => tab.state === 'busy'
							);
							return {
								...s,
								orphanedThinkingTabs: updatedOrphans,
								state:
									stillThinking || (s.state === 'error' && s.agentError)
										? s.state
										: ('idle' as SessionState),
								busySource: stillThinking ? s.busySource : undefined,
								thinkingStartTime: stillThinking ? s.thinkingStartTime : undefined,
							};
						}

						// This orphan has no queued work of its own, so it's done draining -
						// retire it. But the queue may still hold a runnable item for ANOTHER
						// tab that the post-reducer dispatch (queuedItemToProcess, decided above
						// by chooseNextQueuedItem) is about to spawn. We MUST dequeue that exact
						// item and mark its target busy here, in lockstep with that spawn.
						// Otherwise it stays queued and re-dispatches when its own process later
						// exits (the message runs twice), and no tab shows busy while it runs
						// (an invisible turn whose reply never routes to a tab). Gating on
						// queuedItemToProcess keeps the reducer and the spawn perfectly in sync.
						const orphansWithoutExited = s.orphanedThinkingTabs.filter((_, i) => i !== orphanIndex);
						const dispatched = dispatchSelectedQueueItem(
							s,
							orphansWithoutExited,
							queuedItemToProcess?.item.id,
							exitHeld(s)
						);
						if (dispatched) return dispatched;

						// Nothing to dispatch - retire the orphan and recompute thinking state.
						const anyAiTabStillBusy = s.aiTabs?.some((tab) => tab.state === 'busy') ?? false;
						const stillThinking =
							anyAiTabStillBusy || orphansWithoutExited.some((tab) => tab.state === 'busy');
						return {
							...s,
							orphanedThinkingTabs:
								orphansWithoutExited.length > 0 ? orphansWithoutExited : undefined,
							state:
								stillThinking || (s.state === 'error' && s.agentError)
									? s.state
									: ('idle' as SessionState),
							busySource: stillThinking ? s.busySource : undefined,
							thinkingStartTime: stillThinking ? s.thinkingStartTime : undefined,
						};
					}

					if (isFromAi) {
						const idleTab = (tab: AITab): AITab => ({
							...tab,
							logs: cleanupExitedTabLogs(endedLogs(tab.logs), tab.id, tab),
							state: 'idle' as const,
							thinkingStartTime: undefined,
						});
						const idleExitedTabs = (tabs: AITab[] | undefined): AITab[] => {
							if (!tabs?.length) return tabs ?? [];
							if (tabIdFromSession) return mapSessionTab(tabs, tabIdFromSession, idleTab);
							return tabs.map((tab) => (tab.state === 'busy' ? idleTab(tab) : tab));
						};

						if (s.state === 'error' && s.agentError) {
							return {
								...s,
								state: 'error' as SessionState,
								busySource: undefined,
								thinkingStartTime: undefined,
								aiTabs: s.aiTabs?.length > 0 ? idleExitedTabs(s.aiTabs) : s.aiTabs,
							};
						}

						// Skip paused and held items: run the first item whose tab is free
						// (the same walk chooseNextQueuedItem made), holding the rest in place.
						const { item: nextItem, remaining: remainingQueue } = takeNextRunnableQueueItem(
							s.executionQueue,
							exitHeld(s)
						);
						if (nextItem) {
							// Guard: non-forceParallel, non-readOnly items must wait
							// until ALL other tabs are idle to prevent write conflicts
							const otherTabsBusy = s.aiTabs?.some(
								(tab) => tab.id !== tabIdFromSession && tab.state === 'busy'
							);
							if (
								!ownsSideEffects ||
								(!nextItem.forceParallel && !nextItem.readOnlyMode && otherTabsBusy)
							) {
								// Don't dequeue - mark the exiting tab idle and keep session busy
								const updatedAiTabs = tabIdFromSession
									? mapSessionTab(s.aiTabs, tabIdFromSession, idleTab)
									: s.aiTabs;
								const anyTabStillBusy = updatedAiTabs.some((tab) => tab.state === 'busy');
								return {
									...s,
									state: anyTabStillBusy ? ('busy' as SessionState) : ('idle' as SessionState),
									busySource: anyTabStillBusy ? s.busySource : undefined,
									thinkingStartTime: anyTabStillBusy ? s.thinkingStartTime : undefined,
									aiTabs: updatedAiTabs,
								};
							}

							const target = resolveQueuedItemTarget(s, nextItem);

							if (!target) {
								return {
									...s,
									state: 'busy' as SessionState,
									busySource: 'ai',
									executionQueue: remainingQueue,
									thinkingStartTime: Date.now(),
									currentCycleTokens: 0,
									currentCycleBytes: 0,
								};
							}

							const updatedAiTabs = s.aiTabs.map((tab) => {
								if (tab.id === target.tabId) {
									const ended =
										tab.id === tabIdFromSession
											? { ...tab, logs: endedLogs(settleOpenToolCalls(tab.logs)) }
											: tab;
									return markTabRunningQueuedItem(ended, nextItem, s);
								}
								if (tabIdFromSession && tab.id === tabIdFromSession) {
									return {
										...tab,
										logs: cleanupExitedTabLogs(endedLogs(tab.logs), tab.id, tab),
										state: 'idle' as const,
									};
								}
								return tab;
							});

							const updatedOrphans =
								target.location === 'orphan' && s.orphanedThinkingTabs
									? markOrphanRunningQueuedItem(s.orphanedThinkingTabs, target.tabId, nextItem, s)
									: s.orphanedThinkingTabs;

							return {
								...s,
								state: 'busy' as SessionState,
								busySource: 'ai',
								aiTabs: updatedAiTabs,
								...(updatedOrphans !== s.orphanedThinkingTabs && {
									orphanedThinkingTabs: updatedOrphans,
								}),
								executionQueue: remainingQueue,
								thinkingStartTime: Date.now(),
								currentCycleTokens: 0,
								currentCycleBytes: 0,
							};
						}

						const updatedAiTabs = s.aiTabs?.length > 0 ? idleExitedTabs(s.aiTabs) : s.aiTabs;

						const anyTabStillBusy = updatedAiTabs.some((tab) => tab.state === 'busy');
						const newState =
							s.state === 'error' && s.agentError
								? ('error' as SessionState)
								: anyTabStillBusy
									? ('busy' as SessionState)
									: ('idle' as SessionState);
						const newBusySource = anyTabStillBusy ? s.busySource : undefined;

						logger.info('[onExit] Session state transition:', undefined, {
							sessionId: s.id.substring(0, 8),
							tabIdFromSession: tabIdFromSession?.substring(0, 8),
							previousState: s.state,
							newState,
							previousBusySource: s.busySource,
							newBusySource,
							anyTabStillBusy,
							tabStates: updatedAiTabs.map((t) => ({
								id: t.id.substring(0, 8),
								state: t.state,
							})),
						});

						return {
							...s,
							state: newState,
							busySource: newBusySource,
							thinkingStartTime: anyTabStillBusy ? s.thinkingStartTime : undefined,
							pendingAICommandForSynopsis: undefined,
							aiTabs: updatedAiTabs,
						};
					}

					// Terminal exit
					const exitLog: LogEntry = {
						id: generateId(),
						timestamp: Date.now(),
						source: 'system',
						text: `Terminal process exited with code ${code}`,
					};

					const anyAiTabBusy = s.aiTabs?.some((tab) => tab.state === 'busy') || false;

					return {
						...s,
						state: anyAiTabBusy ? s.state : ('idle' as SessionState),
						busySource: anyAiTabBusy ? s.busySource : undefined,
						// TODO: Remove shellLogs once terminal tabs migration is complete
						...(ownsSideEffects &&
							!s.terminalTabs?.length && { shellLogs: [...s.shellLogs, exitLog] }),
					};
				});

				// Settle any in-flight inline CLI handoff claimed by this renderer: even on
				// web-desktop where `ownsSideEffects` is false, the renderer that dispatched
				// the turn holds its own in-flight map entry and must settle/restore it.
				// History, notification, and queue effects below remain gated.
				if (isFromAi && exitingTabId) {
					settleInFlightProviderHandoff(actualSessionId, exitingTabId, turnSucceeded);
				}

				// Refresh git branches/tags after terminal command completes
				if (!isFromAi && ownsSideEffects) {
					const currentSession = getSessions().find((s) => s.id === actualSessionId);
					if (currentSession) {
						void (async () => {
							const result = await refreshGitRefsAfterTerminalExit(currentSession);
							if (!result) return;
							updateSessionWith(actualSessionId, (s) => ({
								...s,
								gitBranches: result.gitBranches,
								gitTags: result.gitTags,
								gitRefsCacheTime: Date.now(),
							}));
						})();
					}
				}

				// Fire side effects AFTER state update
				if (ownsSideEffects && toastData?.startTime && toastData?.agentType) {
					const sessionIdForStats = toastData.sessionId || actualSessionId;
					const isAutoRunQuery = deps.getBatchStateRef.current
						? deps.getBatchStateRef.current(sessionIdForStats).isRunning
						: false;
					const sessionForStats = getSessions().find((s) => s.id === sessionIdForStats);
					// Per-turn token/cost deltas for THIS turn, keyed by the raw process
					// id so concurrent turns on one agent stay separate. Never read
					// `session.usageStats` here - that is the agent's running lifetime
					// total, and writing it per row would re-count every earlier turn.
					const turnUsage = drainTurnUsage(sessionId);

					window.maestro.stats
						.recordQuery({
							sessionId: sessionIdForStats,
							agentType: toastData.agentType,
							...(isAutoRunQuery ? { source: 'auto' as const } : toastData.statsOrigin),
							startTime: toastData.startTime,
							duration: toastData.duration,
							projectPath: toastData.projectPath,
							tabId: toastData.tabId,
							isRemote: toastData.isRemote,
							isWorktree: !!sessionForStats?.parentSessionId,
							...turnUsageStatsFields(turnUsage),
							...toastData.modelStats,
						})
						.catch((err) => {
							logger.warn('[onProcessExit] Failed to record query stats:', undefined, err);
						});
				}

				// A message that asked for this turn's result to go to other agents
				// ("then send what you find to @Backend") armed a hand-off on the tab;
				// the turn is over, so forward its answer now. Flush first so the
				// answer's trailing chunks are in the store. A retry still counting
				// down means the turn will run again, so the hand-off waits for that
				// run instead of forwarding the failed one.
				if (isFromAi && ownsSideEffects && tabIdFromSession && !isRetryPending(tabIdFromSession)) {
					deps.batchedUpdater.flushNow();
					releaseMentionHandoff(actualSessionId, tabIdFromSession, { failed: code !== 0 });
				}

				// A turn refused on the context limit or by the model itself is recovered
				// by editing its session and resending, and that waits for exactly this:
				// the failed process is gone and the tab is settled. After the state update
				// above on purpose - the repair marks the tab busy again, and the update
				// would have idled it.
				if (isFromAi && tabIdFromSession) {
					noteFailedTurnExited(actualSessionId, tabIdFromSession);
				}

				// A step the model declined in prose, in a turn that otherwise worked, gets an
				// offer to ask the Refusal model. A message queued behind it changes nothing.
				// A turn that model answered in a session of its own goes back to the tab's.
				if (
					finishedTab &&
					code === 0 &&
					!toastData?.endedOnError &&
					!isRetryPending(finishedTab.id)
				) {
					handBackDetachedTurn(actualSessionId, finishedTab);
					if (!deps.getBatchStateRef.current?.(actualSessionId).isRunning) {
						void checkFinishedTurnForDecline(actualSessionId, finishedTab);
					}
				}

				// Auto Drive reads the settled turn and may answer it for the user. A turn
				// that will run again (a pending retry) has not ended, and an Auto Run
				// decides its own next message. A chat left at rest after that closes its
				// hand-offs to other agents with a summary.
				if (
					isFromAi &&
					ownsSideEffects &&
					tabIdFromSession &&
					code === 0 &&
					!toastData?.endedOnError &&
					!queuedItemToProcess &&
					!isRetryPending(tabIdFromSession) &&
					!deps.getBatchStateRef.current?.(actualSessionId).isRunning
				) {
					void autoDriveFinishedTurn(actualSessionId, tabIdFromSession).then(() =>
						summarizeFinishedDelegations(actualSessionId, tabIdFromSession)
					);
				}

				if (queuedItemToProcess && ownsSideEffects) {
					// Belt and braces for anything batched while this handler awaited
					// (git refresh, stats): it must not merge into the next response's
					// bubble (issue #1022). The flush that keeps the finished reply ahead
					// of the next message's card is at the top of this handler.
					deps.batchedUpdater.flushNow();
					setTimeout(() => {
						// This is the MAIN queue-drain path, and it used to reject into
						// nothing at all. `processQueuedItem` throws on a dispatch failure by
						// design, so an unhandled rejection here was how a spawn collision
						// destroyed a user's prompt: dequeued, carded in the transcript, never
						// sent, never put back. agentStore owns the recovery now; this only
						// has to own the rejection.
						deps.processQueuedItemRef
							.current?.(queuedItemToProcess!.sessionId, queuedItemToProcess!.item)
							.catch((err) => {
								logger.error(
									'[onProcessExit] Queued dispatch failed, item returned to queue',
									undefined,
									err
								);
							});
					}, 0);
				}

				// Nobody watches an agent that Pianola keeps going, so its failure has to say so.
				if (
					toastData?.endedOnError &&
					ownsSideEffects &&
					tabIdFromSession &&
					isDrivenByPianola(actualSessionId) &&
					!isRetryPending(tabIdFromSession)
				)
					notifyToast({
						type: 'error',
						title: 'It stopped on an error',
						message: 'Pianola cannot go on there by itself. Open the chat to see why.',
						group: toastData.groupName,
						project: toastData.projectName,
						tabName: toastData.tabName,
						sessionId: toastData.sessionId,
						tabId: toastData.tabId,
					});

				if (
					toastData &&
					!toastData.endedOnError &&
					!(tabIdFromSession && isRetryPending(tabIdFromSession)) &&
					(!queuedItemToProcess || useSettingsStore.getState().notificationHistoryQueuedReplies)
				) {
					// Retry attempts have failed, so they must not announce a successful completion.
					setTimeout(() => {
						window.maestro.logger.log('info', 'Agent process completed', 'App', {
							agentSessionId: toastData!.agentSessionId,
							group: toastData!.groupName,
							project: toastData!.projectName,
							durationMs: toastData!.duration,
							sessionSizeKB: toastData!.sessionSizeKB,
							prompt:
								toastData!.prompt?.substring(0, 200) +
								(toastData!.prompt && toastData!.prompt.length > 200 ? '...' : ''),
							response:
								toastData!.response?.substring(0, 500) +
								(toastData!.response && toastData!.response.length > 500 ? '...' : ''),
							inputTokens: toastData!.usageStats?.inputTokens,
							outputTokens: toastData!.usageStats?.outputTokens,
							cacheReadTokens: toastData!.usageStats?.cacheReadInputTokens,
							totalCostUsd: toastData!.usageStats?.totalCostUsd,
						});

						const currentActiveSession = getSessions().find((s) => s.id === getActiveSessionId());
						// A Quick Chat reply is read in the Quick Chat window (and an
						// ephemeral one sits in a hidden tab a toast could not open), so it
						// counts as watched: no visual toast, the audio cue still fires.
						const completedSession = getSessions().find((s) => s.id === actualSessionId);
						const completedAiTab = completedSession?.aiTabs?.find((t) => t.id === tabIdFromSession);
						const isQuickChatReply = isQuickChatTab(completedAiTab);
						// Pianola driven turns and internal judge handoffs are managed by Pianola's
						// own completion notices; skipping Notification Center entries avoids unread
						// spam on every intermediate turn.
						const isPianolaManagedTurn =
							!!toastData!.prompt?.startsWith(JUDGE_HANDOFF_OPENING) ||
							isDrivenByPianola(actualSessionId);
						if (isPianolaManagedTurn) return;
						// A hidden tab main opened for unwatched work (a dispatch callback with
						// no caller tab) finishes quietly: the entry still goes to the
						// Notification Center, but nothing pops and no cue plays.
						const isQuietReply = isQuietCompletionTab(completedAiTab);
						const isViewingCompletedTab =
							isQuickChatReply ||
							(currentActiveSession?.id === actualSessionId &&
								(!tabIdFromSession || currentActiveSession.activeTabId === tabIdFromSession));

						const historyOnly = !!queuedItemToProcess || isViewingCompletedTab || isQuietReply;
						notifyToast({
							historyOnly,
							type: 'success',
							title: toastData!.title,
							message: toastData!.summary,
							group: toastData!.groupName,
							project: toastData!.projectName,
							taskDuration: toastData!.duration,
							agentSessionId: toastData!.agentSessionId,
							tabName: toastData!.tabName,
							sessionId: toastData!.sessionId,
							tabId: toastData!.tabId,
						});
						if (isViewingCompletedTab && !queuedItemToProcess) {
							// Viewing the completed tab: the visual toast is suppressed (no need
							// to pop a toast about the tab you're already watching), but the
							// audio/TTS cue must still fire. Otherwise custom notifications are
							// silently dropped whenever you watch an agent finish - the synopsis
							// toast that does appear sets skipCustomNotification, so without this
							// the completion would make no sound at all.
							// The spoken cue runs a command on the HOST, so only the side-effect
							// owner may fire it; the visual toast above is per client.
							if (ownsSideEffects) {
								triggerCustomNotification(toastData!.summary, {
									agent: toastData!.projectName,
									tab: toastData!.tabName,
									group: toastData!.groupName,
									task: toastData!.title,
								});
							}
						}

						// The spoken notice (Settings > Notifications, off by default). Main
						// decides whether to say anything: it knows whether Maestro is focused
						// and whether a voice session is live. Spoken on the HOST, so only the
						// side-effect owner reports the turn, whichever tab is on screen.
						// A quiet tab (unwatched work main opened hidden) is not announced.
						if (ownsSideEffects && !isQuietReply) {
							announceAgentFinished({
								agentName: toastData!.projectName,
								prompt: toastData!.prompt,
								response: toastData!.response,
							});
						}
					}, 0);
				}

				// A turn that will run again gets its synopsis from the run that finishes. A
				// refused turn's session is also being edited right now, and a synopsis
				// resumes, and writes, that same session.
				if (
					synopsisData &&
					ownsSideEffects &&
					!(tabIdFromSession && isRetryPending(tabIdFromSession))
				) {
					dispatchSynopsis(synopsisData, synopsisDidWork);
				}
			}
		);

		return () => {
			unsubscribe();
			// Flush any pending debounced synopses so finished work still reaches
			// History when the listener tears down (navigation, reload, quit).
			const timers = debounceTimersRef.current;
			for (const entry of timers.values()) {
				clearTimeout(entry.timer);
				if (entry.anyWork) void runExitSynopsis(entry.data, runSynopsisDeps);
			}
			timers.clear();
		};
	}, [
		deps.activeHiddenToolRef,
		deps.addHistoryEntryRef,
		deps.getBatchStateRef,
		deps.processQueuedItemRef,
		deps.rightPanelRef,
		deps.spawnBackgroundSynopsisRef,
		ownedGate,
		sideEffectGate,
	]);
}
