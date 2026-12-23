/**
 * A turn that ran in a provider session of its own (`QueuedItem.detachedSession`).
 *
 * The tab's provider session never saw the message or the answer, though both
 * are in the transcript the user reads. When the turn ends, this leaves the
 * exchange on the tab as context for the next message, so the tab's own model
 * picks up knowing what was said and done in its place.
 */

import { clipMiddle } from '../../shared/stringUtils';
import { updateAiTab } from '../stores/sessionStore';
import type { AITab } from '../types';
import { formatModelDisplayName } from '../utils/modelFamily';
import { readFinishedTurn } from './finishedTurn';

/** Longest part of each side of the exchange kept. The end of an answer holds its result. */
const HEAD_CHARS = 2000;
const TAIL_CHARS = 6000;

/** Hand a finished detached turn to the tab's own model. `tab` is the tab as the turn left it. */
export function handBackDetachedTurn(sessionId: string, tab: AITab): void {
	if (!tab.turnDetached) return;
	const turn = readFinishedTurn(tab);
	if (!turn) return;
	const model = tab.turnRunOn ?? (tab.turnModel ? formatModelDisplayName(tab.turnModel) : '');
	const context = [
		`Another model${model ? ` (${model})` : ''} answered the message below in this conversation, in a separate session. Its work is done; do not repeat it.`,
		`User: ${clipMiddle(turn.request.text, HEAD_CHARS, TAIL_CHARS)}`,
		`Other model: ${clipMiddle(turn.reply.text.trim(), HEAD_CHARS, TAIL_CHARS)}`,
	].join('\n\n');
	updateAiTab(sessionId, tab.id, (current) => ({
		...current,
		pendingMergedContext: [current.pendingMergedContext, context].filter(Boolean).join('\n\n'),
	}));
}
