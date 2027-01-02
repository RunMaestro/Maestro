/**
 * useAgentErrorListener - registers `window.maestro.process.onAgentError`
 *
 * Three branches:
 *  1. Group chat errors → routed to `groupChatStore.setGroupChatError` and
 *     a `⚠️` system message in the chat. `session_not_found` is suppressed
 *     here because the exit listener handles recovery.
 *  2. Synopsis processes → ignored (errors don't surface).
 *  3. Per-session errors → an error log entry is appended to the targeted
 *     tab; `session.agentError` + `agentErrorTabId` + `agentErrorPaused`
 *     are stamped; the agentError modal opens. On `session_not_found`
 *     specifically, non-Grok sessions clear the stale `agentSessionId` for
 *     recovery and suppress the modal. Grok preserves its native resume ID
 *     and surfaces the failure without starting a fresh conversation.
 *
 * If the failing process is a live Auto Run's own task, this listener pauses the
 * run via `pauseBatchOnErrorRef` and records a USER-facing history entry with a
 * remediation hint specific to the error type. A chat tab failing while a run is
 * active on the same agent is NOT the run's error and leaves it alone.
 *
 * Auto Run's own `{sessionId}-batch-{timestamp}` processes own no AI tab, so
 * branch 3 never falls back to the active tab for them: the batch banner is
 * the surface, and borrowing the chat tab corrupted an unrelated conversation.
 */

import { useEffect } from 'react';
import {
	settleInFlightProviderHandoff,
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../../../stores/sessionStore';
import { useModalStore } from '../../../stores/modalStore';
import { selectStudioEnabled, useSettingsStore } from '../../../stores/settingsStore';
import { useGroupChatStore } from '../../../stores/groupChatStore';
import { notifyToast, useNotificationStore } from '../../../stores/notificationStore';
import { studioBarSpeaks } from '../../ui/useStudioBarSpeaks';
import {
	parseSessionId,
	parseGroupChatSessionId,
	isCueAssistSession,
	isSynopsisSession,
} from '../../../utils/sessionIdParser';
import { getActiveTab, settleClosedTabCopy } from '../../../utils/tabHelpers';
import { foldParkedIntoOpenTabs } from '../../../../shared/aiTabTurnState';
import { resolveTurnProvider } from '../../../utils/providerTabSessions';
import { generateId } from '../../../utils/ids';
import { logger } from '../../../utils/logger';
import { cleanupExitedTabLogs, removeHiddenProgressLog } from './helpers/exitTabCleanup';
import { drainThinkingForTab } from './useAgentThinkingListener';
import { getErrorTitleForType } from './helpers/errorTitles';
import { isLimitError } from '../../../../shared/types';
import { isValidAgentId } from '../../../../shared/agentIds';
import { inlineErrorText } from '../../../../shared/failureScreen';
import {
	classifyAgentErrorMissingBinary,
	missingRuntimeLabel,
} from '../../../../shared/agentInstall';
import { useOwnedSessionGate, useOwnedSideEffectGate } from './useOwnedSessionGate';
import {
	scheduleRetryForError,
	getRetryEntry,
	failInFlightRetry,
	persistDispatchSnapshotForAuth,
	registerAgentErrorSurfacer,
	noteOutageCutReply,
	noteRefusedTurnError,
	type RaisedErrorRetry,
} from '../../../stores/retryStore';
import { scheduleAutoResume } from '../../../stores/autoRunResumeStore';
import { announceAuthFailure } from '../../../services/signInPrompt';
import {
	isSshRemoteDown,
	isSshTransportError,
	useSshOutageStore,
} from '../../../stores/sshOutageStore';
import { maybeAutoResetCodexUsage } from '../../../services/codexAutoReset';
import { recoverFromHarnessRulesFailure } from '../../../services/harnessRulesRecovery';
import { isEffortFallbackArmed, observeEffortRejection } from '../../../services/effortRejection';
import type { AgentError, AITab, GroupChatMessage, LogEntry, SessionState } from '../../../types';
import type { UseAgentListenersDeps, ToolProgressState } from './types';

export interface UseAgentErrorListenerDeps {
	getBatchStateRef: UseAgentListenersDeps['getBatchStateRef'];
	pauseBatchOnErrorRef: UseAgentListenersDeps['pauseBatchOnErrorRef'];
	addHistoryEntryRef: UseAgentListenersDeps['addHistoryEntryRef'];
	batchedUpdater: UseAgentListenersDeps['batchedUpdater'];
	activeHiddenToolRef: React.RefObject<
		Map<string, { toolName: string; toolState?: ToolProgressState }>
	>;
}

export function useAgentErrorListener(deps: UseAgentErrorListenerDeps): void {
	const ownedGate = useOwnedSessionGate();
	const sideEffectGate = useOwnedSideEffectGate();
	useEffect(() => {
		const getSessions = () => useSessionStore.getState().sessions;
		const { openModal } = useModalStore.getState();

		// `retry` comes only from `raiseAgentError()` (a hosted turn's error raised here): how the
		// retry it schedules goes on. A process's own error never carries it.
		const handleAgentError = (
			sessionId: string,
			error: Parameters<Parameters<typeof window.maestro.process.onAgentError>[0]>[1],
			retry?: RaisedErrorRetry
		) => {
			// Window scoping: only the owning window handles the error (and pauses
			// its batch). Events are broadcast to all windows.
			if (!ownedGate.current?.(sessionId)) return;
			// The History entry below is written once app-wide, by the desktop
			// renderer; a web-desktop client renders the error but never records it.
			const ownsSideEffects = sideEffectGate.current?.(sessionId) ?? true;
			const agentError: AgentError = {
				type: error.type as AgentError['type'],
				message: error.message,
				recoverable: error.recoverable,
				agentId: error.agentId,
				sessionId: error.sessionId,
				timestamp: error.timestamp,
				raw: error.raw,
				parsedJson: error.parsedJson,
				failureScreen: error.failureScreen,
				// Lets an ssh failure defer to the one outage dialog for its remote.
				sshRemoteId: error.sshRemoteId,
				// A turn machine sleep cut off resends as a continuation.
				interruption: error.interruption,
			};

			// A provider refusing the effort level a turn asked for. Noted (and
			// toasted, once) for every spawn, ahead of all the routing below, so it
			// is not silent for the synthetic ids this handler otherwise ignores.
			// When the spawn that hit it is armed to retry itself, nothing else
			// here may run: parking an Auto Run behind an error banner for a task
			// that is about to be re-run would stop the run it is trying to save.
			const effortRejection = observeEffortRejection(sessionId, agentError);
			if (effortRejection && isEffortFallbackArmed(sessionId)) {
				logger.info('[onAgentError] Effort rejected; the spawn will retry itself:', undefined, {
					rawSessionId: sessionId,
					...effortRejection,
				});
				return;
			}

			// Limit pauses (rate-limit / token-or-credit exhaustion) get auto-resume
			// bookkeeping seeded here: a zeroed retry counter now, and a best-effort
			// `limitResetAt` patched in below (asynchronously, never blocking the pause).
			const isLimit = isLimitError(agentError);
			if (isLimit) {
				agentError.resumeAttemptCount = 0;
			}

			const groupChatParsed = parseGroupChatSessionId(sessionId);
			if (groupChatParsed.isGroupChat) {
				const groupChatId = groupChatParsed.groupChatId!;
				const isModeratorError = groupChatParsed.isModerator ?? false;
				const participantOrModerator = isModeratorError
					? 'moderator'
					: groupChatParsed.participantName!;

				logger.info('[onAgentError] Group chat error received:', undefined, {
					rawSessionId: sessionId,
					groupChatId,
					participantName: isModeratorError ? 'Moderator' : participantOrModerator,
					errorType: error.type,
					message: error.message,
					recoverable: error.recoverable,
				});

				if (agentError.type === 'session_not_found') {
					logger.info(
						'[onAgentError] Suppressing session_not_found for group chat - exit-listener will handle recovery:',
						undefined,
						{
							groupChatId,
							participantName: isModeratorError ? 'Moderator' : participantOrModerator,
						}
					);
					return;
				}

				const gcStore = useGroupChatStore.getState();
				gcStore.setGroupChatError({
					groupChatId,
					error: agentError,
					participantName: isModeratorError ? 'Moderator' : participantOrModerator,
				});

				const errorMessage: GroupChatMessage = {
					timestamp: new Date(agentError.timestamp).toISOString(),
					from: 'system',
					content: `⚠️ ${
						isModeratorError ? 'Moderator' : participantOrModerator
					} error: ${agentError.message}`,
				};
				gcStore.setGroupChatMessages((prev) => [...prev, errorMessage]);

				gcStore.setGroupChatState('idle');
				gcStore.setGroupChatStates((prev) => {
					const next = new Map(prev);
					next.set(groupChatId, 'idle');
					return next;
				});
				return;
			}

			if (isSynopsisSession(sessionId)) {
				logger.info('[onAgentError] Ignoring synopsis process error:', undefined, {
					rawSessionId: sessionId,
					errorType: error.type,
					message: error.message,
				});
				return;
			}

			// The Cue editor's assistant chat shows its own errors (`useCueAiChat`).
			// It owns no AI tab, so the fallback below would put them on whatever
			// chat tab is open and block that agent.
			if (isCueAssistSession(sessionId)) {
				logger.info('[onAgentError] Ignoring Cue assistant process error:', undefined, {
					rawSessionId: sessionId,
					errorType: error.type,
					message: error.message,
				});
				return;
			}

			const parsed = parseSessionId(sessionId);
			const actualSessionId = parsed.baseSessionId;
			const tabIdFromSession = parsed.tabId ?? undefined;
			// An Auto Run task runs in its own `{sessionId}-batch-{timestamp}` process,
			// which owns no AI tab. Without this flag the tab fallback below resolves
			// to `getActiveTab()`, so a batch failure lands on whatever chat tab the
			// user happens to have open: it appends an error frame to that transcript,
			// flips the whole agent to `error` (blocking the composer), and on
			// `session_not_found` nulls that tab's `agentSessionId`, severing the
			// user's interactive resume chain. Killing an Auto Run therefore read as
			// "it killed my whole session". Auto Run surfaces its own failures through
			// `pauseBatchOnError` (banner + history entry + toast) further down.
			const isBatchError = parsed.type === 'batch';

			logger.info('[onAgentError] Agent error received:', undefined, {
				rawSessionId: sessionId,
				actualSessionId,
				isBatchError,
				errorType: error.type,
				message: error.message,
				recoverable: error.recoverable,
			});

			// The model refused this turn and the message is about to be asked again on
			// the Refusal model. The error is the refusal in other words, so it is held
			// and shown only if the side-step cannot land.
			if (tabIdFromSession && noteRefusedTurnError(actualSessionId, tabIdFromSession, agentError)) {
				return;
			}

			const errorSession = getSessions().find((s) => s.id === actualSessionId);
			const errorTab = tabIdFromSession
				? errorSession?.aiTabs.find((tab) => tab.id === tabIdFromSession)
				: !isBatchError && errorSession
					? getActiveTab(errorSession)
					: undefined;
			// The error names its provider even when the agent switched mid-turn.
			// Older events fall back to the originating tab's captured provider.
			const errorProvider =
				agentError.agentId || (errorSession && resolveTurnProvider(errorTab, errorSession));
			// A failed Grok resume must retain its native identity and history. Clearing
			// the ID here would silently turn the next send into a fresh conversation.
			const canRecoverMissingSession =
				agentError.type === 'session_not_found' && errorProvider !== 'grok';

			if (
				agentError.type === 'session_not_found' &&
				errorProvider === 'grok' &&
				errorSession &&
				errorSession.toolType !== errorProvider
			) {
				// The old provider's failure remains in its originating transcript, but
				// must not pause the incoming provider, its retries or an active Auto Run.
				if (errorTab) {
					deps.batchedUpdater.flushNow();
					const errorLogEntry: LogEntry = {
						id: generateId(),
						timestamp: agentError.timestamp,
						source: 'error',
						text: agentError.message,
						agentError,
					};
					updateAiTab(actualSessionId, errorTab.id, (tab) => ({
						...tab,
						logs: [...tab.logs, errorLogEntry],
					}));
				}
				return;
			}

			// Agent Resilience: for transient upstream / quota errors, auto-retry
			// instead of surfacing the blocking error modal, by resending the
			// snapshotted prompt. Gated on the per-agent toggles inside
			// scheduleRetryForError. Skipped for session_not_found (recovered below).
			// Requires a concrete tab so the retry targets the right turn / countdown,
			// which an Auto Run task never has: its failures park the run below.
			const canAutoRetry =
				ownsSideEffects && agentError.type !== 'session_not_found' && !!tabIdFromSession;
			const willAutoRetry =
				canAutoRetry &&
				scheduleRetryForError(
					actualSessionId,
					tabIdFromSession!,
					agentError,
					retry?.freshOutage ? { freshOutage: retry.freshOutage } : undefined
				);

			// The live Auto Run this error belongs to, if any. The failing process has
			// to BE the run's task: a chat tab can fail while a run is active on the
			// same agent, and treating that as the run's failure parked a healthy run
			// and never re-sent the user's message.
			// A MIRRORED batch belongs to another Maestro client (see
			// useAutoRunStateMirror). `agent:error` fans out to every client, so
			// without this the mirroring client would also park a loop it does not
			// have, and write a second copy of the owner's history entry. Treat a
			// mirror as no batch at all: the owner handles its own run, and this
			// client behaves exactly as it did before it could see the run.
			const batchState = isBatchError
				? deps.getBatchStateRef.current?.(actualSessionId)
				: undefined;
			const owningBatch =
				batchState?.isRunning && !batchState.errorPaused && batchState.mirrored !== true
					? batchState
					: undefined;
			// Harness rules: a Claude TUI turn that died on a startup dialog forces
			// a rules pack check; a newer pack retries the turn once (on top of, or
			// instead of, the retry above). See services/harnessRulesRecovery.ts.
			if (canAutoRetry) {
				recoverFromHarnessRulesFailure(actualSessionId, tabIdFromSession!, agentError);
			}

			// A resend that comes back with an error auto-retry did not take over
			// (session not found, auth, ...) ended the outage badly. Say so now;
			// otherwise the exit listener reads the still-in-flight entry as a
			// clean completion and paints the card green.
			if (ownsSideEffects && !willAutoRetry && tabIdFromSession) {
				failInFlightRetry(actualSessionId, tabIdFromSession, agentError.message);
			}

			// Agent Resilience transcript card: the auto-retry path collapses all
			// attempts into ONE live status bubble (RetryStatusCard) instead of a
			// wall of error frames. Append the anchor marker only on the FIRST
			// failure of an outage (attempt 0); continuations update the store-backed
			// card in place and add nothing to the transcript.
			const activeRetry =
				willAutoRetry && tabIdFromSession
					? getRetryEntry(actualSessionId, tabIdFromSession)
					: undefined;
			// A full context window is being compacted and the prompt resent. That
			// recovery owns its own transcript pill, and the failure it masks is
			// shown nowhere unless the compaction cannot land (the retry store then
			// hands this same error back through `registerAgentErrorSurfacer`).
			const isContextCompaction = !!activeRetry?.compaction;
			const isFirstOutageFailure = activeRetry?.attempt === 0 && !isContextCompaction;
			const retryOutageId = isContextCompaction ? undefined : activeRetry?.outageId;

			if (tabIdFromSession) {
				deps.activeHiddenToolRef.current?.delete(`${actualSessionId}:${tabIdFromSession}`);
			}

			// When a live Auto Run owns this failure, its error banner (Resume / Skip /
			// Abort) is the surface the user acts on. Flipping the agent into `error`
			// on top of that would also block the chat tab, which is a separate
			// conversation from the batch run. A batch error with no running batch
			// (e.g. a straggler after a kill) still falls through to the generic
			// handling below so it is never swallowed silently.
			if (!owningBatch) {
				// Main sends a failed turn's last output ahead of its error, but the
				// renderer still holds that output in the batch. Land it first, or the
				// error card is appended above the text it ends. Thinking has its own batch.
				if (tabIdFromSession) drainThinkingForTab(actualSessionId, tabIdFromSession);
				deps.batchedUpdater.flushNow();
				// The error of a tab closed mid-turn is kept nowhere, so an exit with code 0 would
				// count as a success and lose the provider handoff the turn carried.
				if (
					tabIdFromSession &&
					errorSession?.orphanedThinkingTabs?.some((tab) => tab.id === tabIdFromSession)
				) {
					settleInFlightProviderHandoff(actualSessionId, tabIdFromSession, false);
				}
				updateSessionWith(actualSessionId, (live) => {
					const s = foldParkedIntoOpenTabs(live);
					// If the error is for a tab the user closed mid-thinking, drop the
					// orphan entry - there's no tab UI to surface the error on, and the
					// pill should stop showing this thinking item. What the turn wrote before
					// it failed stays in the closed-tab history entry.
					//
					// Unless the queue still holds work for it: the message an auto-retry
					// just took over (scheduleRetryForError puts it back in the queue), or
					// a follow-up the user sent before closing the tab. The parked tab is
					// the only place that work can run, so it takes the error below like
					// an open tab does. The exit that follows settles its busy state.
					const orphan = tabIdFromSession
						? s.orphanedThinkingTabs?.find((tab) => tab.id === tabIdFromSession)
						: undefined;
					const orphanHasPendingItems =
						!!orphan && (s.executionQueue ?? []).some((item) => item.tabId === orphan.id);
					if (orphan && !orphanHasPendingItems && s.orphanedThinkingTabs) {
						const updatedOrphans = s.orphanedThinkingTabs.filter(
							(tab) => tab.id !== tabIdFromSession
						);
						const anyAiTabStillBusy = s.aiTabs?.some((tab) => tab.state === 'busy') ?? false;
						const stillThinking =
							anyAiTabStillBusy || updatedOrphans.some((tab) => tab.state === 'busy');
						return {
							...settleClosedTabCopy(s, orphan.id, (tab) =>
								cleanupExitedTabLogs(tab.logs, tab.id, tab)
							),
							orphanedThinkingTabs: updatedOrphans.length > 0 ? updatedOrphans : undefined,
							state:
								stillThinking || (s.state === 'error' && s.agentError)
									? s.state
									: ('idle' as SessionState),
							busySource: stillThinking ? s.busySource : undefined,
							thinkingStartTime: stillThinking ? s.thinkingStartTime : undefined,
						};
					}

					const targetTab = tabIdFromSession
						? (s.aiTabs.find((tab) => tab.id === tabIdFromSession) ?? orphan)
						: isBatchError
							? undefined
							: getActiveTab(s);

					// For session_not_found, find the most recent user message on the
					// target tab so the recovery modal can re-send it after grooming.
					// Without this, the prompt that triggered the dead session is lost.
					// Limit pauses reuse the same capture: when the prompt that hit the
					// limit was a direct send (not a queued item the drainer would replay),
					// stashing it as `recoveryAction.lastUserPrompt` lets Phase 3 re-fire it.
					const lastUserPrompt =
						(canRecoverMissingSession || isLimit) && targetTab
							? [...targetTab.logs].reverse().find((l) => l.source === 'user')?.text
							: undefined;

					// Tag the error frame with `renderStyle: 'text-stream'` when the
					// session is running through maestro-p (interactive TUI) so the
					// bottom-center pill on the error card reads "TUI" instead of
					// "API". The same tagger runs on assistant output in
					// useBatchedSessionUpdates; errors live in their own listener and
					// need parity here. system-source entries (session_not_found
					// recovery) stay untagged - they aren't real Claude turns.
					const isInteractive = s.claudeInteractive?.mode === 'interactive';
					const canOfferRecovery = canRecoverMissingSession && !!lastUserPrompt && !!targetTab;
					// Limit pauses keep the normal error log (message + agentError), but
					// also carry the captured prompt so the auto-resume coordinator can
					// re-fire a direct send. The `canOfferRecovery` session_not_found flow
					// owns the special "recover raw or compressed" copy; this only adds data.
					// When auto-retry takes over (willAutoRetry) we instead log a
					// non-blocking outage marker; the marker renders as a live
					// RetryStatusCard (driven by retryStore) showing attempt count,
					// elapsed time, next-retry countdown, and Try now / Stop controls. The
					// retry already owns the prompt, so the marker must not stash it too:
					// after a Stop the coordinator would send what the user just stopped.
					const stashLimitPrompt = isLimit && !willAutoRetry && !!lastUserPrompt && !!targetTab;
					const errorLogEntry: LogEntry = {
						// Every client logs the same failure, so they must agree on its id or
						// the one that sent the turn shows it twice once they sync.
						id: targetTab ? `agent-error-${targetTab.id}-${agentError.timestamp}` : generateId(),
						timestamp: agentError.timestamp,
						source: canRecoverMissingSession || willAutoRetry ? 'system' : 'error',
						text: canOfferRecovery
							? 'Session not found, however we can recover it raw or compressed.'
							: agentError.message,
						agentError: canRecoverMissingSession || willAutoRetry ? undefined : agentError,
						...(willAutoRetry && retryOutageId ? { retryOutageId } : {}),
						...(isInteractive && !canRecoverMissingSession && !willAutoRetry
							? { renderStyle: 'text-stream' as const }
							: {}),
						...(canOfferRecovery || stashLimitPrompt
							? { recoveryAction: { lastUserPrompt: lastUserPrompt!, tabId: targetTab!.id } }
							: {}),
					};
					// On a continued outage (attempt > 0) the card already lives in the
					// transcript - just strip the transient progress log, append nothing.
					const isRetryContinuation = willAutoRetry && !isFirstOutageFailure;
					const withError = (tab: AITab): AITab =>
						tab.id === targetTab?.id
							? {
									...tab,
									logs: isRetryContinuation
										? removeHiddenProgressLog(tab.logs, tab.id)
										: [...removeHiddenProgressLog(tab.logs, tab.id), errorLogEntry],
									agentError:
										canRecoverMissingSession || isContextCompaction ? undefined : agentError,
									...(canRecoverMissingSession ? { agentSessionId: null } : {}),
								}
							: tab;

					// A closed tab's error never blocks the agent: the user has no tab to
					// act on it from.
					if (orphan) {
						return { ...s, orphanedThinkingTabs: s.orphanedThinkingTabs?.map(withError) };
					}

					const updatedAiTabs = targetTab ? s.aiTabs.map(withError) : s.aiTabs;

					// Recoverable missing sessions and auto-retry keep the session
					// out of the blocking `error` state (the countdown chip owns the
					// UI, and the exit listener idles the tab).
					if (canRecoverMissingSession || willAutoRetry) {
						return { ...s, aiTabs: updatedAiTabs };
					}

					return {
						...s,
						agentError,
						agentErrorTabId: targetTab?.id,
						agentErrorPaused: true,
						state: 'error' as SessionState,
						aiTabs: updatedAiTabs,
					};
				});

				// A dropped link that cut a reply mid-stream: its card says the text above it is the
				// cut run, since the resend runs the message again from the start (F-H6-3). Read after
				// the flush above, so the streamed text is in the tab. Every failure of the outage: a
				// resend that streamed before it failed cut a reply too (CodeRabbit on #2204).
				if (retryOutageId) {
					noteOutageCutReply(
						retryOutageId,
						getSessions()
							.find((s) => s.id === actualSessionId)
							?.aiTabs.find((tab) => tab.id === tabIdFromSession)?.logs
					);
				}

				// Best-effort: estimate when the provider limit window reopens and stamp
				// it onto the paused error so the auto-resume coordinator (Phase 3) can
				// schedule its probe. Fired AFTER the synchronous pause above so it never
				// blocks it; a missing bridge / non-Claude provider just leaves it unset.
				//
				// Skip SSH-backed sessions: the usage snapshot is sampled on THIS machine
				// and reflects the local account, not the remote one. Stamping a local
				// reset time would make isEligibleToProbe defer the probe on the wrong
				// window; leaving limitResetAt unset routes SSH sessions through the
				// interval-based fallback that probeAvailability was designed for.
				const pausedSession = getSessions().find((s) => s.id === actualSessionId);
				const isSshBacked = !!pausedSession?.sshRemoteId;

				// Automatic Codex usage reset. Gated hard inside the service (Codex
				// only, opted in only, real limit only, fresh confirmation only, once
				// per outage), so calling it for every limit error is safe. Fired
				// after the synchronous pause above and never awaited: a reset that
				// succeeds is picked up by the existing retry/auto-resume machinery
				// on its next probe, and one that fails must not disturb the pause.
				if (ownsSideEffects && pausedSession) {
					void maybeAutoResetCodexUsage(pausedSession, agentError).catch(() => {
						// The service reports its own outcome to the user; a throw here
						// would only mean the attempt never started.
					});
				}
				if (ownsSideEffects && isLimit && !isSshBacked && window.maestro.agents?.getLimitResetAt) {
					void window.maestro.agents
						.getLimitResetAt(agentError.agentId)
						.then((resetAt) => {
							if (typeof resetAt !== 'number') return;
							updateSessionWith(actualSessionId, (s) => {
								// Only patch if THIS error is still the active one (a newer
								// error would carry a different timestamp).
								if (s.agentError?.timestamp !== agentError.timestamp) return s;
								const patchedError: AgentError = { ...s.agentError, limitResetAt: resetAt };
								return {
									...s,
									agentError: patchedError,
									aiTabs: s.aiTabs.map((tab) =>
										tab.agentError?.timestamp === agentError.timestamp
											? { ...tab, agentError: patchedError }
											: tab
									),
								};
							});
						})
						.catch(() => {
							// Reset estimate is advisory - swallow so a probe failure never
							// disrupts the pause/notification flow.
						});
				}
			}

			// Pause the Auto Run whose task failed and record history.
			if (ownsSideEffects && owningBatch && deps.pauseBatchOnErrorRef.current) {
				logger.info(
					'[onAgentError] Pausing active batch run due to error:',
					undefined,
					actualSessionId
				);
				const currentDoc = owningBatch.documents[owningBatch.currentDocumentIndex];
				deps.pauseBatchOnErrorRef.current(
					actualSessionId,
					agentError,
					owningBatch.currentDocumentIndex,
					currentDoc ? `Processing ${currentDoc}` : undefined
				);

				// Auto Run auto-resume. Schedules the run's configured wait and
				// counts the attempt against its ceiling; when it declines (opted
				// out, a limit error the limit coordinator owns, or attempts
				// exhausted) the run stays paused and the ERR badge asks for a human.
				scheduleAutoResume(actualSessionId, owningBatch.autoResumePolicy, agentError);

				const session = getSessions().find((s) => s.id === actualSessionId);
				const errorTitle = getErrorTitleForType(agentError.type);

				if (deps.addHistoryEntryRef.current && session) {
					const missingBinaryReason = classifyAgentErrorMissingBinary(agentError);
					const errorExplanation = [
						`**Auto Run Error: ${errorTitle}**`,
						'',
						`Auto Run encountered an error while processing:`,
						currentDoc ? `- Document: ${currentDoc}` : '',
						`- Error: ${agentError.message}`,
						'',
						'**What to do:**',
						agentError.type === 'auth_expired'
							? '- Re-authenticate with the provider (e.g., run `claude login` in terminal)'
							: agentError.type === 'agent_not_installed'
								? missingBinaryReason?.reason === 'runtime-missing'
									? `- Restore ${missingRuntimeLabel(missingBinaryReason.runtime ?? 'node')} to PATH (follow the steps in the error), then resume`
									: '- Install the provider CLI (open the error for the install command), then resume'
								: agentError.type === 'token_exhaustion'
									? '- Start a new session to reset the context window'
									: agentError.type === 'rate_limited'
										? '- Wait a few minutes before retrying'
										: agentError.type === 'network_error'
											? '- Check your internet connection and try again'
											: '- Review the error message and take appropriate action',
						'',
						'After resolving the issue, you can resume, skip, or abort the Auto Run.',
					]
						.filter(Boolean)
						.join('\n');

					deps.addHistoryEntryRef.current({
						type: 'AUTO',
						summary: `Auto Run error: ${errorTitle}${currentDoc ? ` (${currentDoc})` : ''}`,
						fullResponse: errorExplanation,
						projectPath: session.cwd,
						sessionId: actualSessionId,
						success: false,
					});
				}

				notifyToast({
					type: 'error',
					title: `Auto Run: ${errorTitle}`,
					message: inlineErrorText(agentError.message),
					sessionId: actualSessionId,
				});
			}

			const erroredSession = getSessions().find((s) => s.id === actualSessionId);

			if (!canRecoverMissingSession && !willAutoRetry) {
				// An expired token is not a per-turn error: it fails every agent on
				// that provider at once. The outage store groups them, so the tenth
				// agent to fail joins the prompt already on screen instead of stacking
				// a tenth copy of it - and joining is what puts the agent on the list
				// of work to resume once the login succeeds.
				if (agentError.type === 'auth_expired') {
					// Write this tab's dispatch snapshot to disk before anything else.
					// Re-authenticating means leaving the app, often quitting it on the
					// way back, and the snapshot map lives in memory - so without this
					// "Resume Agent" after a restart has nothing to replay, which is the
					// one flow it exists for. Fire-and-forget: a failed write costs the
					// restart-resume, never the outage prompt the user needs right now.
					// Never borrow the active chat tab for an Auto Run failure: replaying
					// that tab's last turn after re-auth would re-send the user's chat
					// message, not the batch task that actually failed.
					const authTabId =
						tabIdFromSession ??
						(!isBatchError && erroredSession ? getActiveTab(erroredSession)?.id : undefined);
					if (ownsSideEffects && authTabId) {
						void persistDispatchSnapshotForAuth(actualSessionId, authTabId);
					}
					announceAuthFailure({
						sessionId: actualSessionId,
						message: agentError.message,
						provider: isValidAgentId(agentError.agentId) ? agentError.agentId : undefined,
						// Recorded now so the resume can replay exactly this turn. Same
						// resolution the state update above used: the tab named by the
						// process id, else the active one.
						tabId: authTabId,
					});
				} else if (!owningBatch) {
					// The dialog blocks the whole window, so only the agent on screen may
					// raise it (an open group chat covers the active agent). An agent in the
					// background says it with a toast that jumps there; its Left Bar badge and
					// the error in its tab stay either way. A synthetic id (tab naming) has no
					// agent to show or to jump to. Every client shows its own toast, a browser
					// too, but only the owner runs the host's notification command.
					const showAgentError = () => {
						const isOnScreen =
							useSessionStore.getState().activeSessionId === actualSessionId &&
							useGroupChatStore.getState().activeGroupChatId === null;
						if (isOnScreen) {
							// Studio keeps the failure in the thread: the bar above it says what
							// happened, tries again, and opens this same dialog for the details.
							if (selectStudioEnabled(useSettingsStore.getState())) return;
							openModal('agentError', { sessionId: actualSessionId });
						} else if (erroredSession) {
							const toastId = notifyToast({
								type: 'error',
								title: getErrorTitleForType(agentError.type),
								message: inlineErrorText(agentError.message),
								sessionId: actualSessionId,
								tabId: tabIdFromSession,
								skipCustomNotification: !ownsSideEffects,
							});
							// The sound, system notification and history entry have gone out. Studio's
							// open Left Bar names the failure itself, so the popup is not needed too.
							if (studioBarSpeaks()) useNotificationStore.getState().removeToast(toastId);
						}
					};
					if (isSshTransportError(agentError)) {
						// ssh could not reach the host. When the remote is confirmed down,
						// the one SSH outage dialog speaks for every agent on it; a
						// per-agent modal on top would say the same thing again. The tab
						// keeps its error either way.
						const remoteId = agentError.sshRemoteId;
						void isSshRemoteDown(remoteId).then((down) => {
							// A live turn died on it: show the outage even if the user
							// is looking at another agent.
							if (down) useSshOutageStore.getState().surface(remoteId);
							else showAgentError();
						});
					} else {
						showAgentError();
					}
				}
			}
		};

		const unsubscribe = window.maestro.process.onAgentError((sessionId, error) =>
			handleAgentError(sessionId, error)
		);
		registerAgentErrorSurfacer(handleAgentError);

		return () => {
			unsubscribe();
			registerAgentErrorSurfacer(null);
		};
	}, [
		deps.activeHiddenToolRef,
		deps.addHistoryEntryRef,
		sideEffectGate,
		deps.getBatchStateRef,
		deps.pauseBatchOnErrorRef,
		ownedGate,
	]);

	// Auth expiry raised outside the streaming path (Cue pipeline runs). Those
	// agents are spawned by Cue itself, so they never reach `agent:error` - and
	// an unattended pipeline is exactly the case where a silent auth failure
	// costs the most. Routed through the same outage store as an interactive
	// failure, so a board where both chat agents and pipelines share one expired
	// token still produces exactly one prompt listing all of them.
	useEffect(() => {
		return window.maestro.process.onAuthExpired((payload) => {
			announceAuthFailure({
				sessionId: payload.sessionId,
				message: payload.message,
				fromPipeline: payload.fromPipeline,
			});
		});
	}, []);
}
