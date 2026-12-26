/**
 * What an ended turn means for a planned task while Pianola drives its agent. PURE.
 *
 * Without driving, a turn that ends without a question ends the task. With it the
 * driver reads that turn first, and may send the agent on. The plan has to wait for
 * the verdict, or it would start what depends on work that is still going on.
 */

import type { PianolaDecisionRecord, PianolaSupervisedTarget } from './storage';
import {
	isPianolaWatchSelection,
	pianolaOwnerSelectionState,
	type PianolaScopeOwner,
} from './pianola-scope';

/** The driver takes a turn within seconds. After this, nobody is going to. */
const UNREAD_MS = 10 * 60_000;

/**
 * `moving` while the driver works on it or waits for the person, `done` once it closed
 * the work, and null when the turn's own end decides.
 */
export function drivenTaskState(
	task: { agentId: string; tabId: string },
	run: { startedAt: number; endedAt: number },
	{
		targets,
		owners,
		decisions,
		now,
	}: {
		targets: readonly PianolaSupervisedTarget[];
		owners: readonly PianolaScopeOwner[];
		decisions: readonly PianolaDecisionRecord[];
		now: number;
	}
): 'moving' | 'done' | null {
	const byId = new Map(owners.map((owner) => [owner.id, owner]));
	const owner = byId.get(task.agentId);
	const driven =
		!!owner &&
		targets.some(
			({ enabled, drive, selection }) =>
				enabled &&
				drive === true &&
				isPianolaWatchSelection(selection) &&
				pianolaOwnerSelectionState(selection, owner, byId) === 'selected'
		);
	if (!driven) return null;
	const verdict = [...decisions]
		.reverse()
		.find(
			(record) =>
				record.tabId === task.tabId &&
				!!record.drive &&
				Date.parse(record.lifecycle?.updatedAt ?? record.timestamp) >= run.startedAt
		);
	if (!verdict) return now - run.endedAt > UNREAD_MS ? null : 'moving';
	return verdict.drive?.outcome === 'done' ? 'done' : 'moving';
}
