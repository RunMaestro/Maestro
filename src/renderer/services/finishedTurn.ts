/**
 * The turn a chat tab came to rest on, for features that read it once it ends
 * (Auto Drive, the declined-step offer).
 */

import type { AITab, LogEntry } from '../types';
import { isAnswerEntry } from '../utils/logEntries';
import { hasActiveWizard } from '../utils/tabHelpers';
import { isTurnStoppedNote } from './turnInterrupt';

export interface FinishedTurn {
	/** The message that started the turn. */
	request: LogEntry;
	/** The turn's final answer: its last assistant entry with text. */
	reply: LogEntry;
}

/**
 * Read it, or `null` when the turn was stopped or said nothing, or when the
 * tab's conversation belongs to something else: a consult's caller, a wizard, a
 * document chat, a sketch.
 */
export function readFinishedTurn(tab: AITab): FinishedTurn | null {
	if (tab.consultOrigin || tab.documentOrigin || tab.sketchOrigin || hasActiveWizard(tab)) {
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
