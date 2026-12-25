/**
 * Spawn a background synopsis run after a custom AI command tab exits, then
 * persist the result to history and refresh the right panel.
 *
 * Eligibility (encoded by the caller via `synopsisData != null`):
 * - Execution queue is empty
 * - Tab or session has an `agentSessionId`
 * - Either the tab opted-in via `saveToHistory` OR a custom command is
 *   pending (`pendingAICommandForSynopsis`)
 *
 * This function owns the post-spawn handling: parsing, history-entry
 * recording, name persistence, last-synopsis-time stamp, info toast, and
 * right-panel refresh. All state writes route through `updateLastSynopsisTime`
 * supplied by the caller so the helper doesn't reach into the session store
 * directly.
 */

import { logger } from '../../../../utils/logger';
import { notifyToast } from '../../../../stores/notificationStore';
import { notifySynopsisSaved } from '../../../../services/historyEntryToast';
import { formatRelativeTime } from '../../../../../shared/formatters';
import { parseSynopsis } from '../../../../../shared/synopsis';
import { isWorkbenchNativeHarness } from '../../../../../shared/ompWorkbench';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { hasRunnableQueueItem } from '../../../../utils/executionQueue';
import { isSessionIdLabel } from '../../../../utils/tabHelpers';
import type { AITab, ToolType, Session, LogEntry } from '../../../../types';
import type { UseAgentListenersDeps } from '../types';
import type { RightPanelHandle } from '../../../../components/RightPanel';
import { thisComputerName } from '../../../../services/thisComputer';

export interface SynopsisData {
	sessionId: string;
	cwd: string;
	projectRoot: string;
	agentSessionId: string;
	command: string;
	groupName: string;
	projectName: string;
	tabName?: string;
	tabId?: string;
	lastSynopsisTime?: number;
	taskDuration?: number;
	/** The computer another person sent the turn from (`turnSenderHost()`): the entry's `hostname`. */
	hostname?: string;
	toolType?: ToolType;
	sessionConfig?: {
		customPath?: string;
		customArgs?: string;
		customEnvVars?: Record<string, string>;
		customModel?: string;
		customContextWindow?: number;
		runOnOverride?: import('../../../../../shared/local-models/run-on').RunOnTarget;
		// Claude token-source selection, forwarded so the synopsis spawn honors
		// the agent's TUI/Dynamic/API choice (it runs under a synthetic sessionId,
		// so the spawn handler can't resolve it from the persisted session).
		enableMaestroP?: boolean;
		maestroPMode?: 'interactive' | 'dynamic';
		maestroPPath?: string;
	};
}

export interface RunExitSynopsisDeps {
	spawnBackgroundSynopsisRef: UseAgentListenersDeps['spawnBackgroundSynopsisRef'];
	addHistoryEntryRef: UseAgentListenersDeps['addHistoryEntryRef'];
	rightPanelRef: UseAgentListenersDeps['rightPanelRef'];
	/** Stamp `lastSynopsisTime` on the originating tab. */
	updateLastSynopsisTime: (sessionId: string, tabId: string, time: number) => void;
	getAutorunSynopsisPrompt: () => string;
}

export function buildSynopsisPrompt(
	data: Pick<SynopsisData, 'lastSynopsisTime'>,
	getAutorunSynopsisPrompt: () => string
): string {
	const base = getAutorunSynopsisPrompt();
	if (!data.lastSynopsisTime) return base;
	const timeAgo = formatRelativeTime(data.lastSynopsisTime);
	return `${base}\n\nIMPORTANT: Only synopsize work done since the last synopsis (${timeAgo}). Do not repeat previous work.`;
}

/**
 * `synopsisData` non-null means the caller has already validated eligibility
 * (queue empty, agentSessionId present, etc.). Callers should bail before
 * invoking this when their `synopsisData` is null.
 */
export async function runExitSynopsis(
	synopsisData: SynopsisData,
	deps: RunExitSynopsisDeps
): Promise<void> {
	// OMP Workbench lean wrapper: skip injecting post-turn synopsis turns into
	// interactive Workbench native RPC/ACP transcripts to avoid token waste.
	const settingsState = useSettingsStore.getState();
	if (
		settingsState.encoreFeatures.ompWorkbench &&
		settingsState.ompWorkbenchSettings.leanInteractiveWrapper &&
		isWorkbenchNativeHarness(synopsisData.toolType)
	) {
		return;
	}
	const spawn = deps.spawnBackgroundSynopsisRef.current;
	const addHistoryEntry = deps.addHistoryEntryRef.current;
	if (!spawn || !addHistoryEntry) return;

	const SYNOPSIS_PROMPT = buildSynopsisPrompt(synopsisData, deps.getAutorunSynopsisPrompt);
	const startTime = Date.now();
	const synopsisTime = Date.now();

	try {
		const result = await spawn(
			synopsisData.sessionId,
			synopsisData.cwd,
			synopsisData.agentSessionId,
			SYNOPSIS_PROMPT,
			synopsisData.toolType,
			synopsisData.sessionConfig
		);

		const duration = Date.now() - startTime;

		if (!result.success || !result.response) {
			if (!result.success) {
				logger.warn(
					'[onProcessExit] Synopsis generation failed - no history entry created',
					undefined,
					{
						sessionId: synopsisData.sessionId,
						agentSessionId: synopsisData.agentSessionId,
						hasResponse: !!result.response,
						error: result.error,
					}
				);
				// Say so rather than going quiet. The usual cause is a transcript
				// too long to resume, which repeats on every turn until the user
				// starts a fresh tab - and the History entry they are waiting for
				// never arrives. `lastSynopsisTime` is deliberately NOT stamped
				// here, so the next successful synopsis still covers this turn.
				if (result.error) {
					notifyToast({
						color: 'yellow',
						title: 'Synopsis failed',
						message: result.error,
						group: synopsisData.groupName,
						project: synopsisData.projectName,
						sessionId: synopsisData.sessionId,
						tabId: synopsisData.tabId,
						tabName: synopsisData.tabName,
						skipCustomNotification: true,
					});
				}
			}
			return;
		}

		const parsed = parseSynopsis(result.response);

		if (parsed.nothingToReport) {
			logger.info(
				'[onProcessExit] Synopsis returned NOTHING_TO_REPORT - skipping history entry',
				undefined,
				{
					sessionId: synopsisData.sessionId,
					agentSessionId: synopsisData.agentSessionId,
				}
			);
			return;
		}

		const liveAddHistoryEntry = deps.addHistoryEntryRef.current;
		if (!liveAddHistoryEntry) return;

		liveAddHistoryEntry({
			type: 'USER',
			summary: parsed.shortSummary,
			fullResponse: parsed.fullSynopsis,
			agentSessionId: synopsisData.agentSessionId,
			usageStats: result.usageStats,
			contextUsage: result.contextUsage,
			sessionId: synopsisData.sessionId,
			// Carried so main can attribute the entry to the Web Login account
			// that started the turn - it noted the account at spawn, keyed by
			// agent + tab, because no acting user is in scope out here.
			tabId: synopsisData.tabId,
			projectPath: synopsisData.cwd,
			sessionName: synopsisData.tabName,
			elapsedTimeMs: synopsisData.taskDuration,
			...(synopsisData.hostname ? { hostname: synopsisData.hostname } : {}),
		});

		persistTabNameAfterSynopsis(synopsisData);

		if (synopsisData.tabId) {
			deps.updateLastSynopsisTime(synopsisData.sessionId, synopsisData.tabId, synopsisTime);
		}

		notifySynopsisSaved({
			summary: parsed.shortSummary,
			group: synopsisData.groupName,
			project: synopsisData.projectName,
			taskDuration: duration,
			sessionId: synopsisData.sessionId,
			tabId: synopsisData.tabId,
			tabName: synopsisData.tabName,
		});

		deps.rightPanelRef.current?.refreshHistoryPanel();
	} catch (err) {
		logger.error('[onProcessExit] Synopsis failed:', undefined, err);
	}
}

/**
 * Persist the tab name to the agent's session origins store so the session
 * remains searchable in TabSwitcherModal's "All Named" view after it closes.
 * Skips the id-label fallback an unnamed tab displays - that is not a
 * user-facing name, and storing it would hand a placeholder back to whatever
 * restores the session later.
 */
function persistTabNameAfterSynopsis(synopsisData: SynopsisData): void {
	const persistName = synopsisData.tabName;
	if (!persistName) return;
	if (isSessionIdLabel(persistName, synopsisData.agentSessionId)) return;
	if (!synopsisData.agentSessionId || !synopsisData.projectRoot) return;

	const persistAgentId = synopsisData.toolType || 'claude-code';
	const persistProjectRoot = synopsisData.projectRoot;
	const persistSessionId = synopsisData.agentSessionId;

	if (persistAgentId === 'claude-code') {
		window.maestro.claude
			.updateSessionName(persistProjectRoot, persistSessionId, persistName)
			.catch((err) =>
				logger.warn('[onProcessExit] Failed to persist synopsis tab name', undefined, err)
			);
	} else {
		window.maestro.agentSessions
			.setSessionName(persistAgentId, persistProjectRoot, persistSessionId, persistName)
			.catch((err) =>
				logger.warn('[onProcessExit] Failed to persist synopsis tab name', undefined, err)
			);
	}
}

/**
 * Pure eligibility check used by callers BEFORE invoking `runExitSynopsis`.
 *
 * The completed tab must have no queued work of its own, there must be an
 * conversation to resume (`exitConversationId()`), AND either
 * the tab opted in via `saveToHistory` OR a `pendingAICommandForSynopsis` is set.
 *
 * Only the completed tab's queue items defer the synopsis. The queue is
 * agent-wide, and a synopsis resumes ONE provider session, so work queued for
 * another tab is no conflict. Checking the whole queue silently dropped the
 * History entry of every turn that finished while any other tab had a message
 * waiting, and nothing retries a skipped synopsis.
 */
export function shouldRunSynopsisOnExit(
	session: {
		executionQueue: Session['executionQueue'];
		agentSessionId?: Session['agentSessionId'];
		pendingAICommandForSynopsis?: Session['pendingAICommandForSynopsis'];
	},
	completedTab:
		| {
				id?: string;
				agentSessionId?: NonNullable<Session['aiTabs']>[number]['agentSessionId'];
				saveToHistory?: NonNullable<Session['aiTabs']>[number]['saveToHistory'];
				logs?: ReadonlyArray<Pick<LogEntry, 'source' | 'saveToHistory'>>;
		  }
		| undefined
): boolean {
	// Without a tab id there is no way to tell whose work is queued, so the
	// whole queue counts.
	const tabId = completedTab?.id;
	const tabQueue = tabId
		? session.executionQueue.filter((item) => item.tabId === tabId)
		: session.executionQueue;
	// Paused items won't auto-run, so a queue with only held items still counts
	// as "done" for synopsis purposes.
	if (hasRunnableQueueItem(tabQueue)) return false;
	// A consult hold is NOT paused work: its continuation is coming as soon as
	// the consulted agent replies, and it resumes this same provider session. A
	// synopsis started now would be a second writer on that session when it
	// lands. The synopsis runs after the continuation's turn instead.
	if (tabQueue.some((item) => item.awaitingConsult)) return false;
	if (!exitConversationId(session, completedTab)) return false;
	const optedIn = !!(turnSavesToHistory(completedTab) || session.pendingAICommandForSynopsis);
	return optedIn;
}

/**
 * The provider conversation the turn that just exited belongs to.
 *
 * A known tab answers for itself, even with "none": its first turn failed before the provider
 * named a conversation. The agent-level id is whichever tab reported last, so falling back to it
 * wrote the failed tab's synopsis into another tab's conversation. It answers only when no tab
 * is known.
 */
export function exitConversationId(
	session: { agentSessionId?: Session['agentSessionId'] },
	completedTab: { agentSessionId?: AITab['agentSessionId'] } | undefined
): string | undefined {
	return (completedTab ? completedTab.agentSessionId : session.agentSessionId) || undefined;
}

/**
 * Whether the turn that just finished on `tab` saves to History: the sender's own choice for that
 * message when it carried one (a Federation conductor's chip, stamped on the user entry by
 * `markTabRunningQueuedItem`), otherwise the tab's own chip.
 */
export function turnSavesToHistory(
	tab:
		| {
				saveToHistory?: boolean;
				logs?: ReadonlyArray<Pick<LogEntry, 'source' | 'saveToHistory'>>;
		  }
		| undefined
): boolean {
	const logs = tab?.logs ?? [];
	for (let i = logs.length - 1; i >= 0; i--) {
		if (logs[i].source !== 'user') continue;
		const choice = logs[i].saveToHistory;
		if (typeof choice === 'boolean') return choice;
		break;
	}
	return tab?.saveToHistory === true;
}

/**
 * The computer the turn that just finished on `tab` was sent from, when that is not this one: a
 * History entry with no `hostname` reads as written here.
 */
export function turnSenderHost(
	tab: { logs?: ReadonlyArray<Pick<LogEntry, 'source' | 'sentFrom'>> } | undefined
): string | undefined {
	const logs = tab?.logs ?? [];
	let at = logs.length - 1;
	while (at >= 0 && logs[at].source !== 'user') at--;
	const sentFrom = logs[at]?.sentFrom;
	return sentFrom === thisComputerName() ? undefined : sentFrom;
}

// The activity gate lives in shared code so a headless Federation host applies the same rule to
// its per-turn History entry (`createTurnRecorder`'s `summarize`).
export { turnDidMeaningfulWork } from '../../../../../shared/synopsis';

// Re-export the right-panel handle type for ergonomic test imports.
export type { RightPanelHandle };
