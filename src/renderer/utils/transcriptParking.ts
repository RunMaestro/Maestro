/**
 * Which AI tabs may keep their rows on disk instead of in memory (`src/shared/parkedTranscript.ts`).
 * Pure: the holds that live in other stores (a retry, a consult) are added by the service that acts
 * on the answer, `src/renderer/services/parkedTranscripts.ts`.
 */

import type { AITab, LogEntry, Session } from '../types';
import { isTranscriptParked, tabLastLogAt } from '../../shared/parkedTranscript';
import { isPastQuickChatDailyTab } from '../../shared/quickChatDaily';
import { collectLeafTabRefs } from './panelLayout';
import { isAiTabHidden } from './unifiedTabOrderUtils';

/** How long a tab must have been quiet, and how long a loaded transcript stays loaded. */
export const PARK_AFTER_IDLE_MS = 10 * 60 * 1000;

/** Whether a tab's rows are somewhere else: parked on this machine, or not yet sent to this client. */
export function isTranscriptElsewhere(session: Session, tab: AITab): boolean {
	return isTranscriptParked(tab) || session.deferredContent?.tabIds.includes(tab.id) === true;
}

/** An agent whose tabs never park: its transcripts are its host's, or Pianola reads them live. */
export function agentKeepsTranscripts(session: Session): boolean {
	return Boolean(session.liftedTo) || session.isPianola === true;
}

/**
 * Hidden tabs a feature reads and writes in place, by the marker the feature sets: a consult tab its
 * asker reuses, a Quick Chat tab its window draws, a document chat its document's panel draws. Such a
 * tab always keeps its rows in memory. A new
 * feature that works with a hidden tab this way adds its marker here, and nowhere else.
 *
 * Quick Chat keeps one hidden tab per day for good, so a day that is over lets go of its rows.
 */
export function isTranscriptReadInPlace(tab: AITab, now: number = Date.now()): boolean {
	return Boolean(
		tab.consultOrigin || tab.documentOrigin || (tab.quickChat && !isPastQuickChatDailyTab(tab, now))
	);
}

/** A row something may still write to, or that is only a copy of a host's row. */
function isOpenRow(row: LogEntry): boolean {
	return (
		row.hostLive === true ||
		row.keptForHost === true ||
		row.shellCommand?.status === 'running' ||
		row.delegation?.status === 'pending' ||
		row.contextCompaction?.status === 'pending' ||
		row.metadata?.crossAgent?.streaming === true
	);
}

/**
 * Why this tab needs its rows in memory, or null when nothing does. It also decides when a parked
 * tab loads: any reason that appears brings the rows back.
 */
export function transcriptHold(
	session: Session,
	tab: AITab,
	now: number = Date.now()
): string | null {
	if (!isAiTabHidden(tab)) return 'visible';
	if (isTranscriptReadInPlace(tab, now)) return 'read in place';
	if (tab.id === session.activeTabId) return 'active';
	if (
		session.tabGroups?.some((group) =>
			collectLeafTabRefs(group.layout).some((ref) => ref.type === 'ai' && ref.id === tab.id)
		)
	) {
		return 'tiled';
	}
	if (tab.state !== 'idle' || tab.awaitingSessionId || tab.thinkingStartTime) return 'busy';
	if (session.executionQueue?.some((item) => item.tabId === tab.id)) return 'queued';
	if (tab.agentError) return 'error';
	if (tab.wizardState || tab.isGeneratingName || tab.relayConversation) return 'in use';
	if (tab.pendingMergedContext || tab.pendingProviderHandoff || tab.pendingMentionHandoff) {
		return 'handing off';
	}
	if (tab.pendingHostTab || tab.autoSendOnActivate) return 'waiting to send';
	if (tab.inputValue || tab.stagedImages?.length || tab.stagedDesignPicks?.length) return 'draft';
	if (tab.logs.some(isOpenRow)) return 'open row';
	// Rows beside a marker arrived while the tab was parked: something is using it again.
	if (isTranscriptParked(tab) && tab.logs.length > 0) return 'new rows';
	return null;
}

/** Whether the tab is one that may be parked now, as far as its own record says. */
export function canParkTranscript(session: Session, tab: AITab, now: number): boolean {
	if (agentKeepsTranscripts(session) || isTranscriptParked(tab) || tab.logs.length === 0) {
		return false;
	}
	// Rows are found again by id. One without an id could not be merged back.
	if (tab.logs.some((row) => typeof row.id !== 'string' || !row.id)) return false;
	if (now - (tabLastLogAt(tab) ?? now) < PARK_AFTER_IDLE_MS) return false;
	return transcriptHold(session, tab, now) === null;
}
