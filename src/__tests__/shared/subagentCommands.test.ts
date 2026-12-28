import { describe, expect, it } from 'vitest';
import {
	normalizeSubagentsCommandResult,
	parseSubagentsCommandRequest,
} from '../../shared/subagentCommands';

const base = { sessionId: 'agent-1', tabId: 'tab-1' };

describe('parseSubagentsCommandRequest', () => {
	it('accepts a list and a show, and drops fields it does not know', () => {
		expect(parseSubagentsCommandRequest({ ...base, action: 'list', type: 'x' })).toEqual({
			ok: true,
			request: { ...base, action: 'list' },
		});
		expect(
			parseSubagentsCommandRequest({ ...base, action: 'show', subagentId: ' toolu_1 ' })
		).toEqual({ ok: true, request: { ...base, action: 'show', subagentId: 'toolu_1' } });
	});

	it.each([
		[{ ...base, action: 'kill' }, 'Invalid or missing subagents action'],
		[{ action: 'list', tabId: 'tab-1' }, 'requires a sessionId'],
		[{ action: 'list', sessionId: 'agent-1' }, 'requires a tabId'],
		[{ ...base, action: 'show', subagentId: '  ' }, 'requires a subagent id'],
	])('refuses %j', (message, error) => {
		expect(parseSubagentsCommandRequest(message)).toMatchObject({
			ok: false,
			error: expect.stringContaining(error),
		});
	});
});

describe('normalizeSubagentsCommandResult', () => {
	it('reads anything malformed as a failure', () => {
		expect(normalizeSubagentsCommandResult(null).success).toBe(false);
		expect(normalizeSubagentsCommandResult({ subagents: [] })).toEqual({
			success: false,
			error: 'Subagents command failed',
		});
	});

	it('keeps the read error of a list that succeeded', () => {
		expect(
			normalizeSubagentsCommandResult({
				success: true,
				subagents: [],
				runningCount: 0,
				readError: 'no route to host',
			})
		).toEqual({ success: true, subagents: [], runningCount: 0, readError: 'no route to host' });
	});
});
