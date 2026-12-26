/**
 * Tests for reading refused turns out of a transcript, which has no `result` event:
 * the next prompt ends a turn, tool results and compaction do not.
 */

import { describe, expect, it } from 'vitest';
import { createClaudeRefusalScan } from '../../shared/claudeRefusalScan';

const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 10, minute)).toISOString();

const prompt = (minute: number, extra: object = {}) => ({
	type: 'user',
	uuid: `prompt-${minute}`,
	timestamp: at(minute),
	message: { role: 'user', content: 'SECRET prompt' },
	...extra,
});
const refusal = (id: string, extra: object = {}) => ({
	type: 'assistant',
	message: {
		id,
		model: 'claude-opus-5-5',
		stop_reason: 'refusal',
		stop_details: { category: 'cyber', explanation: 'SECRET reason' },
	},
	...extra,
});
const reply = (id: string) => ({
	type: 'assistant',
	message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'SECRET answer' }] },
});
const notice = (subtype: string, userId: string) => ({
	type: 'system',
	subtype,
	originalModel: 'claude-opus-5-5',
	apiRefusalCategory: 'cyber',
	apiRefusalExplanation: 'SECRET reason',
	refusedUserMessageUuid: userId,
});

const scan = (...rows: Array<object | string>) => {
	const reader = createClaudeRefusalScan();
	for (const row of rows) reader.line(typeof row === 'string' ? row : JSON.stringify(row));
	return reader.finish();
};

describe('createClaudeRefusalScan', () => {
	it('reads each refused turn once, dated by its prompt, and no text of it', () => {
		const turns = scan(
			prompt(0),
			reply('ok'),
			prompt(1),
			refusal('m1'),
			prompt(2),
			notice('model_refusal_fallback', 'prompt-2'),
			reply('answer')
		);
		expect(turns).toEqual([
			{
				promptId: 'prompt-1',
				messageId: 'm1',
				model: 'claude-opus-5-5',
				category: 'cyber',
				recovered: false,
				turnStartedAt: Date.parse(at(1)),
			},
			{
				promptId: 'prompt-2',
				messageId: 'prompt-2',
				model: 'claude-opus-5-5',
				category: 'cyber',
				recovered: true,
				turnStartedAt: Date.parse(at(2)),
			},
		]);
		expect(JSON.stringify(turns)).not.toContain('SECRET');
	});

	it('does not end a turn at a tool result, a meta row or a compaction', () => {
		const turns = scan(
			prompt(0),
			refusal('m1'),
			prompt(1, { message: { content: [{ type: 'tool_result', content: 'x' }] } }),
			prompt(2, { isMeta: true }),
			prompt(3, { isCompactSummary: true }),
			reply('answer')
		);
		expect(turns).toMatchObject([
			{ messageId: 'm1', recovered: true, turnStartedAt: Date.parse(at(0)) },
		]);
	});

	it("leaves out a subagent's refusal, a turn with no time, and a broken line", () => {
		expect(
			scan(
				'{"type":"assistant","mess',
				prompt(0),
				refusal('sub', { isSidechain: true }),
				prompt(1, { timestamp: undefined }),
				refusal('undated')
			)
		).toEqual([]);
	});
});
