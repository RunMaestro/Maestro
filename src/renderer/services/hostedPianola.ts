/**
 * Pianola transcript sync for a hosted agent. Its turns end on the host, so no
 * local process exit runs here: `syncHostedAgents()` calls this on every sync of
 * the window that owns the hosted agents. When a tab the host runs transitions
 * from busy to idle for an agent Pianola keeps moving (and the host does not
 * drive it itself), this pulls its saved transcript so Pianola's scope worker
 * sees the finished turn and decides it through the normal driver path.
 */

import type { AITab, Session } from '../types';
import { collectHandoffTurn, type HostedTranscriptAccess } from './crossAgentHandoff';
import { isDrivenByPianola } from './pianolaDriving';

/** How long an ended hosted turn waits for its saved answer before we stop pulling. */
const SAVED_ANSWER_MAX_MS = 60_000;

interface EndedHostedTurn {
	/** When the turn started, on the host's clock. */
	startedAt: number;
	/** When it was seen to end, on this machine's clock. */
	endedAt: number;
}

/** Ended turns whose saved answer is not here yet, by record id, then tab id. */
const endedTurns = new Map<string, Map<string, EndedHostedTurn>>();

/** Whether `tab` holds the saved answer of the turn that began at `startedAt`. */
function holdsSavedAnswer(tab: AITab, startedAt: number): boolean {
	return (
		!tab.logs.some((entry) => entry.hostLive) &&
		collectHandoffTurn(tab.logs.filter((entry) => entry.timestamp >= startedAt)) !== null
	);
}

export function followHostedPianola(
	/** The record before this sync, and as this sync drew it. */
	prior: Session,
	next: Session,
	transcript: HostedTranscriptAccess,
	host: {
		/** A tab gone idle on this sync ended its turn: the link is up and no Auto Run drives it. */
		ended: boolean;
		/** Tabs drawn idle because they were stopped here, whatever the host reports. */
		endedHere?: ReadonlySet<string>;
		/** The host answers this agent's turns itself with headless Pianola: never both. */
		hostAnswers: boolean;
		/** Whether the peer mirror marked this tab's transcript stale (catches fast turns whose busy state coalesced). */
		isStale?: (tabId: string) => boolean;
	},
	now = Date.now()
): void {
	if (!isDrivenByPianola(next.id) || host.hostAnswers) {
		endedTurns.delete(next.id);
		return;
	}
	const waiting = endedTurns.get(next.id) ?? new Map<string, EndedHostedTurn>();
	if (host.ended) {
		for (const tab of next.aiTabs) {
			if (tab.state === 'busy' || host.endedHere?.has(tab.id)) continue;
			const before = prior.aiTabs.find((candidate) => candidate.id === tab.id);
			if (before?.state === 'busy' && before.thinkingStartTime) {
				waiting.set(tab.id, { startedAt: before.thinkingStartTime, endedAt: now });
			} else if (host.isStale?.(tab.id) && !transcript.isCurrent(tab.id)) {
				transcript.read(tab.id);
			}
		}
	}
	for (const [tabId, turn] of [...waiting]) {
		const tab = next.aiTabs.find((candidate) => candidate.id === tabId);
		if (!tab || tab.state === 'busy' || now - turn.endedAt > SAVED_ANSWER_MAX_MS) {
			waiting.delete(tabId);
		} else if (holdsSavedAnswer(tab, turn.startedAt)) {
			waiting.delete(tabId);
		} else if (!transcript.isCurrent(tabId)) {
			transcript.read(tabId);
		}
	}
	if (waiting.size > 0) endedTurns.set(next.id, waiting);
	else endedTurns.delete(next.id);
}

/** Forget the records that are no longer hosted. */
export function pruneHostedPianola(hostedIds: ReadonlySet<string>): void {
	for (const id of endedTurns.keys()) if (!hostedIds.has(id)) endedTurns.delete(id);
}
