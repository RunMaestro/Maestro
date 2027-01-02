/**
 * The refused turns of a Claude Code transcript, for importing refusals from
 * before Maestro recorded them.
 *
 * What counts as a refusal, and whether Claude recovered it, is
 * {@link createClaudeRefusalTracker}'s judgment, the one a live turn gets. A
 * transcript has no `result` event to end a turn, so the next prompt ends it.
 *
 * Pure: one line in at a time, and no text of the turn out.
 */

import { isClaudeUserPrompt } from './claudeTranscriptMessages';
import { createClaudeRefusalTracker, refusalText } from './modelRefusal';

/** One of these is in every transcript that holds a refusal, spelled as Claude Code writes it. */
export const CLAUDE_REFUSAL_MARKS = [
	'"stop_reason":"refusal"',
	'"subtype":"model_refusal_',
] as const;

export interface RefusedTranscriptTurn {
	/**
	 * The prompt's id, which names the turn. A resumed session copies the rows it came
	 * from but not always all of them, so this and not `messageId` tells copies apart.
	 */
	promptId: string;
	/** The refused message's id, as a live refusal records it. */
	messageId: string;
	model?: string;
	category?: string;
	/** Claude's own fallback model answered. */
	recovered: boolean;
	/** Epoch ms of the prompt. */
	turnStartedAt: number;
}

export interface ClaudeRefusalScan {
	line(line: string): void;
	finish(): RefusedTranscriptTurn[];
}

export function createClaudeRefusalScan(): ClaudeRefusalScan {
	const tracker = createClaudeRefusalTracker();
	const turns: RefusedTranscriptTurn[] = [];
	let prompt: { id?: string; startedAt: number } | null = null;

	const endTurn = () => {
		const turn = tracker.end();
		// A turn with no time belongs to no day, and one with no id could be counted twice.
		if (!turn || !prompt?.id || !Number.isFinite(prompt.startedAt)) return;
		turns.push({
			promptId: prompt.id,
			messageId: turn.messageId ?? turn.refusal.userMessageId ?? prompt.id,
			model: turn.refusal.model,
			category: turn.refusal.category,
			recovered: turn.recovered,
			turnStartedAt: prompt.startedAt,
		});
	};

	return {
		line(line) {
			let row: Record<string, unknown>;
			try {
				row = JSON.parse(line) as Record<string, unknown>;
			} catch {
				// A line cut short by a crash is not a row.
				return;
			}
			// A subagent's refusal is its parent turn's business, as it is live.
			if (!row || row.isSidechain === true) return;
			if (row.type === 'user' && isClaudeUserPrompt(row)) {
				endTurn();
				prompt = { id: refusalText(row.uuid), startedAt: Date.parse(String(row.timestamp)) };
				return;
			}
			tracker.observe(row);
		},
		finish() {
			endTurn();
			return turns;
		},
	};
}
