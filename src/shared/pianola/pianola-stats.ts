/**
 * What a set of Pianola driving events adds up to. Shared by the Usage Dashboard's
 * Pianola section and tests so counts stay consistent everywhere.
 */

import type { PianolaEvent } from '../stats-types';

export interface PianolaStatsSummary {
	/** Every finished turn Pianola evaluated. */
	turns: number;
	/** Replies Pianola sent to keep agents moving. */
	sent: number;
	/** Distinct agents Pianola sent at least one reply to. */
	agentsAnswered: number;
	/** Turns Pianola marked done (no further reply needed). */
	done: number;
	/** Turns left for the user: handed off, held on a risky step, or superseded by the user. */
	leftForUser: number;
	/** The part of `leftForUser` held or stopped on a risky step. */
	held: number;
	/** The part of `leftForUser` where the user wrote first. */
	superseded: number;
	/** Turns where no reader model could produce a decision. */
	unavailable: number;
	/** Turns that were not already finished (`turns - done`). */
	needed: number;
	/** `sent` over `needed`, 0-100. */
	answerRate: number;
}

export function summarizePianolaEvents(events: readonly PianolaEvent[]): PianolaStatsSummary {
	const count = (outcome: PianolaEvent['outcome']): number =>
		events.filter((event) => event.outcome === outcome).length;
	const sent = count('sent');
	const done = count('done');
	const held = count('held');
	const superseded = count('superseded');
	const needed = events.length - done;
	return {
		turns: events.length,
		sent,
		agentsAnswered: new Set(
			events.filter((event) => event.outcome === 'sent').map((event) => event.sessionId)
		).size,
		done,
		leftForUser: count('person') + held + superseded,
		held,
		superseded,
		unavailable: count('unavailable'),
		needed,
		answerRate: needed > 0 ? Math.round((sent / needed) * 100) : 0,
	};
}
