/**
 * What happened to an ask and why, in words a user can act on. PURE.
 *
 * The audit record keeps terse machine reasons and a lifecycle; this is the one
 * place that turns them into an outcome and a sentence. It never infers an
 * author: a reply is "yours" only when the record says a human sent it.
 */

import type { PianolaDecisionRecord } from './storage';

/** How an ask ended up, for labels, colors and filters. */
export type PianolaOutcome =
	| 'waiting'
	| 'unconfirmed'
	| 'deciding'
	| 'answered-by-rule'
	| 'answered-by-you'
	| 'answered-by-pianola'
	| 'moved-on'
	| 'failed'
	| 'dismissed'
	| 'ignored'
	| 'dry-run';

export interface PianolaDecisionExplanation {
	outcome: PianolaOutcome;
	/** One plain sentence: why Pianola did this. */
	why: string;
	/** The text sent to the agent, when something was sent on record. */
	sent?: string;
}

/** Reasons the policy engine and the watcher write, in the user's words. */
function explainReason(record: PianolaDecisionRecord, rule: string): string {
	const { reason } = record.decision;
	if (reason === 'no matching rule; escalating by default') return 'No rule covers this ask.';
	if (reason === 'high-risk prompt always escalates')
		return 'It reads as high risk. Those always come to you, whatever the rules say.';
	if (reason.startsWith('low-confidence classification'))
		return `${rule} fits, but Pianola was not sure this is a question, so it did not answer.`;
	if (reason === 'rule says escalate') return `${rule} sends these to you.`;
	if (reason === 'rule says ignore') return `${rule} ignores these.`;
	if (reason === 'matched auto-answer rule') return `${rule} answers these.`;
	if (reason.startsWith('auto-answer rule')) return `${rule} fits, but it is incomplete.`;
	if (reason.startsWith('auto-answer dispatch failed'))
		return `${rule} fits, but the answer could not be delivered.`;
	if (/handed off to Pianola/.test(reason))
		return 'No rule covers this ask, so Pianola was asked to judge it from what it knows about you.';
	if (reason.startsWith('handoff to Pianola timed out'))
		return 'No rule covers this ask, and Pianola did not decide in time.';
	if (reason.startsWith('handoff to Pianola failed'))
		return 'No rule covers this ask, and Pianola could not be reached to judge it.';
	// A manager's own words when it hands the question on, often ending on the
	// question itself, which every surface already shows.
	const { topic } = record.classification;
	return (topic && reason.endsWith(topic) && reason.slice(0, -topic.length).trim()) || reason;
}

/**
 * Explain one folded audit record. `ruleName` names the matched rule when it
 * still exists.
 */
export function explainDecision(
	record: PianolaDecisionRecord,
	ruleName?: string
): PianolaDecisionExplanation {
	const { decision, lifecycle: life } = record;
	const rule = ruleName ? `Your rule "${ruleName}"` : 'A rule you have since deleted';
	const why = explainReason(record, rule);

	if (record.dryRun)
		return {
			outcome: 'dry-run',
			why: `Dry run, nothing was sent. ${why}`,
		};
	if (decision.action === 'ignore') return { outcome: 'ignored', why };

	if (life) {
		const answered = decision.action === 'auto_answer';
		if (life.status === 'done' && life.source.kind === 'human' && !answered)
			return { outcome: 'dismissed', why: 'You closed it without a reply.' };
		if (life.status === 'mira_processing') return { outcome: 'deciding', why };
		if (
			life.status === 'blocked' &&
			life.phase === 'answer' &&
			(life.delivery === 'unknown' || life.delivery === 'intent')
		)
			return {
				outcome: 'unconfirmed',
				why: 'An answer was sent, but nothing confirms it arrived. Check the chat before you reply again.',
				...(answered ? { sent: decision.answer } : {}),
			};
		if (life.status === 'waiting_human' || (life.status === 'blocked' && life.phase !== 'answer'))
			return {
				outcome: 'waiting',
				why:
					life.delivery === 'rejected' && life.source.kind === 'human'
						? 'Your last answer did not reach the agent. Nothing was sent, so you can try again.'
						: life.source.kind === 'manager'
							? `No rule covers this ask. Pianola looked at it and left it to you: ${decision.reason}`
							: life.phase === 'judgment'
								? 'No rule covers this ask, and Pianola did not decide in time.'
								: why,
			};
		if (answered) {
			const sent = decision.answer;
			if (life.source.kind === 'human')
				return { outcome: 'answered-by-you', why: 'You answered it here.', sent };
			if (life.source.kind === 'manager')
				return {
					outcome: 'answered-by-pianola',
					why: 'No rule covers this ask. Pianola judged it from what it knows about you.',
					sent,
				};
			if (life.source.kind === 'rule')
				return life.delivery === 'rejected'
					? { outcome: 'failed', why: `${rule} fits, but the answer could not be delivered.` }
					: { outcome: 'answered-by-rule', why, sent };
		}
		if (life.status === 'paused') return { outcome: 'waiting', why };
		return { outcome: 'moved-on', why: `${why} The chat has moved on since.` };
	}

	// Records without a lifecycle come from single-chat watches.
	if (decision.action === 'auto_answer') {
		if (decision.reason.startsWith('handed-off ask resolved'))
			return {
				outcome: 'moved-on',
				why: 'Pianola was asked to judge it, and the chat moved on.',
			};
		return record.dispatched
			? { outcome: 'answered-by-rule', why, sent: decision.answer }
			: { outcome: 'failed', why: `${rule} fits, but the answer could not be delivered.` };
	}
	if (/handed off to Pianola/.test(decision.reason)) return { outcome: 'deciding', why };
	return { outcome: 'waiting', why };
}
