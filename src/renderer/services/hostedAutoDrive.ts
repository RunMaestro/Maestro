/**
 * Auto Drive for a hosted agent. Its turns end on the host, so no exit listener
 * runs here: `syncHostedAgents()` calls this on every sync of the window that
 * owns the hosted agents, and a tab the host reports idle after a turn is handed
 * to `autoDriveFinishedTurn()`, as a local or SSH agent's exit does.
 *
 * The host's idle report and the turn's saved transcript arrive separately. A
 * turn is handed over only once an answer written since it started is here, so
 * the turn before it is never answered twice.
 */

import { activeAutoDrive } from '../../shared/autoDrive';
import type { AITab, Session } from '../types';
import { autoDriveFinishedTurn } from './autoDrive';
import { collectHandoffTurn, type HostedTranscriptAccess } from './crossAgentHandoff';

/** How long an ended turn waits for its saved answer before it is left to the user. */
const SAVED_ANSWER_MAX_MS = 60_000;

interface EndedTurn {
	/** When the turn started, on the host's clock: the clock its entries are stamped with. */
	startedAt: number;
	/** When it was seen to end, on this machine's clock. */
	endedAt: number;
}

/** Ended turns whose saved answer is not here yet, by record id, then tab id. */
const endedTurns = new Map<string, Map<string, EndedTurn>>();

/** Whether `tab` holds the saved answer of the turn that began at `startedAt`. */
function holdsSavedAnswer(tab: AITab, startedAt: number): boolean {
	return (
		!tab.logs.some((entry) => entry.hostLive) &&
		collectHandoffTurn(tab.logs.filter((entry) => entry.timestamp >= startedAt)) !== null
	);
}

export function followHostedAutoDrive(
	/** The record before this sync, and as this sync drew it. */
	prior: Session,
	next: Session,
	transcript: HostedTranscriptAccess,
	host: {
		/** A tab gone idle on this sync ended its turn: the link is up and no Auto Run drives it. */
		ended: boolean;
		/** Tabs drawn idle because they were stopped here, whatever the host reports. */
		endedHere?: ReadonlySet<string>;
		/**
		 * The host answers this agent's turns itself, a desktop or a headless host with its Auto
		 * Drive switched on: never both.
		 */
		hostAnswers: boolean;
	},
	now = Date.now()
): void {
	if (!activeAutoDrive(next.autoDrive) || host.hostAnswers) {
		endedTurns.delete(next.id);
		return;
	}
	const waiting = endedTurns.get(next.id) ?? new Map<string, EndedTurn>();
	if (host.ended) {
		for (const tab of next.aiTabs) {
			if (tab.state === 'busy' || host.endedHere?.has(tab.id)) continue;
			const before = prior.aiTabs.find((candidate) => candidate.id === tab.id);
			if (before?.state !== 'busy' || !before.thinkingStartTime) continue;
			waiting.set(tab.id, { startedAt: before.thinkingStartTime, endedAt: now });
		}
	}
	for (const [tabId, turn] of [...waiting]) {
		const tab = next.aiTabs.find((candidate) => candidate.id === tabId);
		if (!tab || tab.state === 'busy' || now - turn.endedAt > SAVED_ANSWER_MAX_MS) {
			waiting.delete(tabId);
		} else if (holdsSavedAnswer(tab, turn.startedAt)) {
			waiting.delete(tabId);
			void autoDriveFinishedTurn(next.id, tabId);
		} else if (!transcript.isCurrent(tabId)) {
			transcript.read(tabId);
		}
	}
	if (waiting.size > 0) endedTurns.set(next.id, waiting);
	else endedTurns.delete(next.id);
}

/** Forget the records that are no longer hosted. */
export function pruneHostedAutoDrive(hostedIds: ReadonlySet<string>): void {
	for (const id of endedTurns.keys()) if (!hostedIds.has(id)) endedTurns.delete(id);
}
