import { describe, expect, it } from 'vitest';
import {
	createClaudeSubagentReader,
	parseClaudeSubagentRecord,
} from '../../../shared/subagents/claudeSubagentTranscript';
import type { SubagentRecord } from '../../../shared/subagents/types';

const META = JSON.stringify({
	agentType: 'Explore',
	description: 'find it',
	toolUseId: 'toolu_1',
	model: 'haiku',
});
const T1 = '"timestamp":"2026-12-28T05:13:07.777Z"';
const T2 = '"timestamp":"2026-12-28T05:13:20.000Z"';
const endOf = (...matches: string[]) => parseClaudeSubagentRecord('x1', META, matches)?.ended;

describe('parseClaudeSubagentRecord', () => {
	it('reads what started it, and its first and last time', () => {
		expect(
			parseClaudeSubagentRecord('x1', META, [T1, T2, '"stop_reason":"end_turn"'])
		).toMatchObject({
			toolCallId: 'toolu_1',
			agentId: 'x1',
			agentType: 'Explore',
			description: 'find it',
			model: 'haiku',
			background: false,
			ended: 'completed',
			startedAt: Date.parse('2026-12-28T05:13:07.777Z'),
			lastActivityAt: Date.parse('2026-12-28T05:13:20.000Z'),
		});
	});

	it('takes the last ending: a tool call after an answer means it went on', () => {
		expect(endOf('"stop_reason":"end_turn"', '"stop_reason":"tool_use"')).toBeNull();
		expect(endOf('"stop_reason":"tool_use"', '"stop_reason":"end_turn"')).toBe('completed');
		expect(endOf()).toBeNull();
	});

	it('calls an API error and a refusal a failure', () => {
		expect(endOf('"stop_reason":"stop_sequence"', '"isApiErrorMessage":true')).toBe('failed');
		expect(endOf('"stop_reason":"refusal"')).toBe('failed');
	});

	it('skips a meta file that is half written or names no call', () => {
		expect(parseClaudeSubagentRecord('x1', '{"toolUseId":"to', [])).toBeNull();
		expect(parseClaudeSubagentRecord('x1', '{"agentType":"Explore"}', [])).toBeNull();
	});
});

describe('createClaudeSubagentReader', () => {
	const record = (ended: SubagentRecord['ended']): SubagentRecord => ({
		toolCallId: 'toolu_1',
		agentId: 'x1',
		background: false,
		ended,
	});
	const line = (type: 'user' | 'assistant', content: unknown, extra = {}) =>
		JSON.stringify({ type, timestamp: '2026-12-28T05:13:07.777Z', message: { content }, ...extra });
	const read = (lines: string[], ended: SubagentRecord['ended'] = 'completed') => {
		const reader = createClaudeSubagentReader();
		for (const row of lines) reader.push(row);
		return reader.finish(record(ended));
	};
	const PROMPT = line('user', 'read a.txt');
	const CALL = line('assistant', [
		{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: 'a.txt' } },
	]);
	const RESULT = line('user', [
		{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'alpha' }] },
	]);

	it('splits a transcript into the prompt, the steps and the answer', () => {
		const detail = read([
			PROMPT,
			line('assistant', [{ type: 'text', text: 'Reading.' }]),
			CALL,
			RESULT,
			line('assistant', [{ type: 'text', text: 'It says' }]),
			line('assistant', [{ type: 'text', text: 'alpha.' }]),
		]);
		expect(detail.prompt).toBe('read a.txt');
		expect(detail.steps).toMatchObject([
			{ kind: 'text', text: 'Reading.' },
			{ kind: 'tool', name: 'Read', output: 'alpha', status: 'completed' },
		]);
		expect(detail.answer).toBe('It says\n\nalpha.');
	});

	it('has no answer while the subagent works: its last words are a step', () => {
		const detail = read([PROMPT, CALL, line('assistant', [{ type: 'text', text: 'Hm.' }])], null);
		expect(detail.answer).toBeNull();
		expect(detail.steps).toMatchObject([
			{ kind: 'tool', status: 'running' },
			{ kind: 'text', text: 'Hm.' },
		]);
	});

	it('marks a failed call, and one that ended with no result', () => {
		const failed = line('user', [
			{ type: 'tool_result', tool_use_id: 'c1', content: 'no such file', is_error: true },
		]);
		expect(read([PROMPT, CALL, failed]).steps).toMatchObject([
			{ status: 'failed', output: 'no such file' },
		]);
		expect(read([PROMPT, CALL]).steps).toMatchObject([{ status: 'failed' }]);
	});

	it('keeps a message the subagent was sent apart from its own words', () => {
		const detail = read([PROMPT, line('user', 'also read b.txt')]);
		expect(detail.steps).toMatchObject([{ kind: 'text', text: 'also read b.txt', received: true }]);
		expect(detail.answer).toBeNull();
	});

	it('ignores meta rows, other row types and a half-written last line', () => {
		const detail = read([
			line('user', 'reminder', { isMeta: true }),
			PROMPT,
			JSON.stringify({ type: 'progress' }),
			'{"type":"assistant","mess',
		]);
		expect(detail).toMatchObject({ prompt: 'read a.txt', steps: [], answer: null });
	});
});
