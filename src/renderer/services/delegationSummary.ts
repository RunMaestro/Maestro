/**
 * Delegation summary: close a chat's hand-offs with one card.
 *
 * `summarizeFinishedDelegations` is called when a tab's turn has ended well and
 * nothing is about to follow it. When the tab handed work to other agents and
 * every result it waits for is in, a model reads the reports
 * (`src/main/delegation-summary/`) and one card at the end of the chat says who
 * was involved, what each got done, and what still needs the user.
 *
 * The card raises no unread and moves no focus: the closing reply above it
 * already did. The agent never sees it.
 */

import {
	boundDelegationSummaryInput,
	formatDelegationSummaryText,
	type DelegationSummaryRecord,
	type DelegationSummaryResult,
} from '../../shared/delegationSummary';
import { ipcErrorMessage } from '../../shared/serializeError';
import { selectSessionById, updateAiTab, useSessionStore } from '../stores/sessionStore';
import type { LogEntry } from '../types';
import {
	collectDelegationCascade,
	dispatchCallbackOf,
	type DelegationCascade,
} from '../utils/delegationCascade';
import { helperTurnLaunch } from '../utils/helperTurnLaunch';
import { generateId } from '../utils/ids';
import { logger } from '../utils/logger';

const LOG_CONTEXT = '[DelegationSummary]';

/** Tabs whose summary is being written, so two ended turns cannot both write one. */
const writing = new Set<string>();

function buildSummaryEntry(
	cascade: DelegationCascade,
	endedAt: number,
	result: Extract<DelegationSummaryResult, { status: 'ok' | 'unavailable' }>
): LogEntry {
	const record: DelegationSummaryRecord = {
		agents: cascade.agents.map((agent, index) => {
			const outcome = result.status === 'ok' ? result.outcomes[index] : undefined;
			return { ...agent, ...(outcome ? { outcome } : {}) };
		}),
		durationMs: Math.max(0, endedAt - cascade.startedAt),
		...(result.status === 'ok'
			? { summary: result.summary, ...(result.open.length > 0 ? { open: result.open } : {}) }
			: { problem: result.reason }),
	};
	return {
		id: generateId(),
		// When the work ended, not when the model finished writing: the turn above
		// keeps its real duration, and a message sent meanwhile stays below.
		timestamp: endedAt,
		source: 'system',
		text: formatDelegationSummaryText(record),
		delegationSummary: record,
	};
}

/**
 * Put the card right after the last entry it read. Nothing is written when that
 * entry is gone, or when the work went on meanwhile (a late result, an Auto
 * Drive message): the end of that work summarizes all of it.
 */
function insertSummary(logs: LogEntry[], lastEntryId: string, card: LogEntry): LogEntry[] {
	const index = logs.findIndex((entry) => entry.id === lastEntryId);
	if (index === -1) return logs;
	const since = logs.slice(index + 1);
	if (since.some((entry) => entry.autoDrive || dispatchCallbackOf(entry))) return logs;
	return [...logs.slice(0, index + 1), card, ...since];
}

/** Summarize the tab's finished hand-offs. Never throws: the caller does not wait. */
export async function summarizeFinishedDelegations(
	sessionId: string,
	tabId: string
): Promise<void> {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	const tab = session?.aiTabs?.find((candidate) => candidate.id === tabId);
	if (!session || !tab || tab.state === 'busy' || tab.agentError || writing.has(tabId)) return;
	if (session.executionQueue?.some((item) => item.tabId === tabId)) return;
	const cascade = collectDelegationCascade(tab.logs);
	if (!cascade) return;

	const endedAt = Date.now();
	writing.add(tabId);
	try {
		let result: DelegationSummaryResult;
		try {
			result = await window.maestro.delegationSummary.write({
				agentId: sessionId,
				tabId,
				input: boundDelegationSummaryInput(cascade.input),
				launch: helperTurnLaunch(session, tab),
			});
		} catch (error) {
			logger.error('Summary not written', LOG_CONTEXT, error);
			result = { status: 'unavailable', reason: ipcErrorMessage(error) };
		}
		if (result.status === 'waiting' || result.status === 'off') return;
		const card = buildSummaryEntry(cascade, endedAt, result);
		updateAiTab(sessionId, tabId, (current) => {
			const logs = insertSummary(current.logs, cascade.lastEntryId, card);
			return logs === current.logs ? current : { ...current, logs };
		});
	} finally {
		writing.delete(tabId);
	}
}
