/**
 * The turn a chat tab came to rest on, for features that read it once it ends
 * (Auto Drive, the declined-step offer). Every host reads it with these rules, so
 * a turn that ended on a headless host is judged as one that ended on a desktop.
 */

import { isClaudeLimitNotice } from '../../agentErrorPatterns';
import { TURN_CANCELED_NOTE } from '../store/transcript';

/** What decides whether a transcript entry is part of an agent's answer. */
export interface AnswerFields {
	source: string;
	text: string;
	shellCommand?: unknown;
	retryOutageId?: unknown;
	recoveryAction?: unknown;
	aiCommand?: unknown;
	snoozeReturn?: unknown;
	delegation?: unknown;
	delegationSummary?: unknown;
	contextCompaction?: unknown;
	refusalSideStep?: unknown;
	declinedStep?: unknown;
	contextTranslation?: unknown;
	metadata?: { hiddenProgress?: unknown; toolState?: unknown };
}

/**
 * True when the entry is a self-contained card rather than an open stream.
 *
 * ADD NEW CARD MARKERS HERE. If a new transcript entry field means "this entry is a
 * widget with its own body", list it below, or streamed output will start
 * getting appended to it wherever coalescing happens.
 */
export function isSelfContainedCard(entry: AnswerFields): boolean {
	return Boolean(
		// `!` command output card - text owned by services/shellCommand.ts
		entry.shellCommand ||
		// Agent Resilience outage card - driven by retryStore
		entry.retryOutageId ||
		// "Create new session from prior context" prompt
		entry.recoveryAction ||
		// Custom AI command chip on a user message
		entry.aiCommand ||
		// "Back from snooze" marker - text owned by utils/snoozeHelpers.ts
		entry.snoozeReturn ||
		// Agent-to-agent hand-off pill - owned by services/agentDelegation.ts
		entry.delegation ||
		// Closing summary of those hand-offs - owned by services/delegationSummary.ts
		entry.delegationSummary ||
		// Automatic context compaction pill - owned by services/contextCompaction.ts
		entry.contextCompaction ||
		// Refused message asked again on another model - owned by services/refusalSideStep.ts
		entry.refusalSideStep ||
		// Step the model declined in prose, with an offer - owned by services/declinedStep.ts
		entry.declinedStep ||
		// Committed provider translation marker - never a stream or assistant response.
		entry.contextTranslation ||
		// Tool call card / hidden-progress placeholder
		entry.metadata?.hiddenProgress ||
		entry.metadata?.toolState ||
		// Claude's plan-limit banner. Unlike every other kind above, this one has
		// no marker field to key off: Claude forwards the banner as ordinary
		// assistant output on the `result` envelope, AFTER the synthetic
		// `assistant` message before it already raised the failure that started
		// the retry. So the transcript holds a plain `stdout` entry whose entire
		// body is the notice, sitting right under the outage card that says the
		// same thing.
		//
		// It is a standalone notice, never the head of a reply, and the answer the
		// retry eventually produces lands as the NEXT `stdout` entry - half an
		// hour later, but still the next one in the same response group. Without
		// this the transcript renders that answer with "You've hit your session
		// limit - resets ..." glued to its front. Recognizing the text rather than
		// a marker also fixes transcripts already on disk.
		//
		// Anchored and length-capped by isClaudeLimitNotice, so an agent
		// *discussing* limits (which Maestro's own agents do constantly) carries
		// surrounding prose and does not match.
		isClaudeLimitNotice(entry.text)
	);
}

/** Assistant output that can carry a turn's answer (cards own their own text). */
export function isAnswerEntry(entry: AnswerFields): boolean {
	return (
		(entry.source === 'ai' || entry.source === 'stdout') &&
		!isSelfContainedCard(entry) &&
		!!entry.text?.trim()
	);
}

/** The system note a force-killed turn ends with (Stop's is `TURN_CANCELED_NOTE`). */
export const TURN_FORCE_KILLED_NOTE = 'Process forcefully terminated';

/** Whether a transcript entry is the note a stopped turn ends on (Stop, or a force-kill). */
export function isTurnStoppedNote(log: { source: string; text: string }): boolean {
	return (
		log.source === 'system' &&
		(log.text === TURN_CANCELED_NOTE || log.text === TURN_FORCE_KILLED_NOTE)
	);
}

export interface FinishedTurn<Entry> {
	/** The message that started the turn. */
	request: Entry;
	/** The turn's final answer: its last assistant entry with text. */
	reply: Entry;
}

/** A tab whose conversation may belong to something other than its user. */
export interface FinishedTurnTab<Entry> {
	logs: readonly Entry[];
	consultOrigin?: unknown;
	documentOrigin?: unknown;
	sketchOrigin?: unknown;
	wizardState?: unknown;
}

/**
 * Read it, or `null` when the turn was stopped or said nothing, or when the
 * tab's conversation belongs to something else: a consult's caller, a wizard, a
 * document chat, a sketch.
 */
export function readFinishedTurn<Entry extends AnswerFields>(
	tab: FinishedTurnTab<Entry>
): FinishedTurn<Entry> | null {
	const wizard = tab.wizardState as { isActive?: unknown } | null | undefined;
	if (tab.consultOrigin || tab.documentOrigin || tab.sketchOrigin || wizard?.isActive === true) {
		return null;
	}
	let at = tab.logs.length - 1;
	while (at >= 0 && tab.logs[at].source !== 'user') at--;
	if (at < 0) return null;
	const answered = tab.logs.slice(at + 1);
	if (answered.some(isTurnStoppedNote)) return null;
	const reply = answered.reverse().find(isAnswerEntry);
	return reply ? { request: tab.logs[at], reply } : null;
}
