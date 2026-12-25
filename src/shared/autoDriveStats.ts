/**
 * What a set of Auto Drive events adds up to. Shared by the Usage Dashboard's
 * Auto Drive section and `maestro-cli stats-activity`, so the two agree.
 */

import type { AutoDriveEvent } from './stats-types';

export interface AutoDriveSummary {
	/** Every finished turn Auto Drive looked at. */
	turns: number;
	/** Messages it sent for the user. */
	sent: number;
	/** Agents it sent at least one message to. */
	agentsAnswered: number;
	/** Turns whose reply asked for nothing the instructions cover. */
	noQuestion: number;
	/** Turns that waited for the user: its model's choice, a held question, the limit, or the user was first. */
	leftForUser: number;
	/** The part of `leftForUser` that the agent held for the user. */
	held: number;
	/** The part of `leftForUser` that stopped at the limit of messages in a row. */
	limited: number;
	/** Turns its model gave no decision on. */
	unavailable: number;
	/** Turns that may have needed an answer: all but `noQuestion`. */
	needed: number;
	/** `sent` over `needed`, 0-100. */
	answerRate: number;
}

export function summarizeAutoDriveEvents(events: readonly AutoDriveEvent[]): AutoDriveSummary {
	const count = (outcome: AutoDriveEvent['outcome']): number =>
		events.filter((event) => event.outcome === outcome).length;
	const sent = count('sent');
	const noQuestion = count('no-question');
	const held = count('held');
	const limited = count('limit');
	const needed = events.length - noQuestion;
	return {
		turns: events.length,
		sent,
		agentsAnswered: new Set(
			events.filter((event) => event.outcome === 'sent').map((event) => event.sessionId)
		).size,
		noQuestion,
		leftForUser: count('left') + held + limited + count('superseded'),
		held,
		limited,
		unavailable: count('unavailable'),
		needed,
		answerRate: needed > 0 ? Math.round((sent / needed) * 100) : 0,
	};
}
