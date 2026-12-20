import { describe, expect, it } from 'vitest';
import { refusalSideStepRows } from '../../../../renderer/components/TerminalOutput/utils/refusalSideStepRows';
import type { LogEntry } from '../../../../renderer/types';

let seq = 0;
const entry = (source: LogEntry['source'], extra: Partial<LogEntry> = {}): LogEntry => ({
	id: `e${++seq}`,
	timestamp: seq,
	source,
	text: '',
	...extra,
});

const record = { fromModel: 'Opus 5.5', toModel: 'Codex', category: 'cyber' };

describe('refusalSideStepRows', () => {
	it('pairs the message asked again with the Refusal model answer, and folds the pill into the question', () => {
		const before = entry('user');
		const beforeReply = entry('stdout');
		const question = entry('user', { queuedItemId: 'item-1' });
		const pill = entry('system', { queuedItemId: 'item-1', refusalSideStep: record });
		const thinking = entry('thinking');
		const tool = entry('tool');
		const answer = entry('stdout');
		const next = entry('user');
		const nextReply = entry('stdout');

		const rows = refusalSideStepRows([
			before,
			beforeReply,
			question,
			pill,
			thinking,
			tool,
			answer,
			next,
			nextReply,
		]);

		expect(rows.get(question.id)).toEqual({ role: 'question', record });
		expect(rows.get(pill.id)).toEqual({ role: 'marker' });
		expect(rows.get(answer.id)).toEqual({ role: 'answer' });
		// Thinking and tool activity keep their own look, and the conversation
		// around the detour is untouched.
		for (const untouched of [before, beforeReply, thinking, tool, next, nextReply]) {
			expect(rows.has(untouched.id)).toBe(false);
		}
	});

	it('leaves the pill as its own row when its message is not the one above it', () => {
		const other = entry('user', { queuedItemId: 'item-other' });
		const pill = entry('system', { queuedItemId: 'item-2', refusalSideStep: record });
		const answer = entry('stdout');

		const rows = refusalSideStepRows([other, pill, answer]);

		expect(rows.size).toBe(0);
	});

	it('leaves the pill as its own row when no message is above it (history not loaded)', () => {
		const pill = entry('system', { refusalSideStep: record });
		expect(refusalSideStepRows([pill, entry('stdout')]).size).toBe(0);
	});
});
