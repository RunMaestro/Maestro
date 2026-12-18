import { describe, it, expect } from 'vitest';
import {
	isMatchingAgentErrorLog,
	removeMatchingAgentErrorLog,
} from '../../../../../../renderer/hooks/agent/internal/helpers/agentErrorLogMatch';
import type { LogEntry, AgentError } from '../../../../../../renderer/types';

const baseError: AgentError = {
	timestamp: 1700000000000,
	type: 'auth_expired',
	message: 'token expired',
	agentId: 'claude-code',
} as unknown as AgentError;

function errorLog(agentError: AgentError): LogEntry {
	return {
		id: 'err-1',
		timestamp: agentError.timestamp,
		source: 'error',
		text: agentError.message,
		agentError,
	} as LogEntry;
}

describe('isMatchingAgentErrorLog', () => {
	it('returns true on full tuple match', () => {
		expect(isMatchingAgentErrorLog(errorLog(baseError), baseError)).toBe(true);
	});

	it('returns false when source is not error', () => {
		const log = { ...errorLog(baseError), source: 'ai' as const };
		expect(isMatchingAgentErrorLog(log, baseError)).toBe(false);
	});

	it('returns false when any tuple field differs', () => {
		const log = errorLog({ ...baseError, message: 'different' });
		expect(isMatchingAgentErrorLog(log, baseError)).toBe(false);
	});
});

describe('removeMatchingAgentErrorLog', () => {
	it('removes the most recent matching entry', () => {
		const olderMatch = errorLog(baseError);
		const newerMatch = { ...errorLog(baseError), id: 'err-2' };
		const logs: LogEntry[] = [
			olderMatch,
			{ id: 'a', timestamp: 0, source: 'ai', text: '' },
			newerMatch,
		];
		const out = removeMatchingAgentErrorLog(logs, baseError);
		expect(out.find((l) => l.id === 'err-2')).toBeUndefined();
		expect(out.find((l) => l.id === 'err-1')).toBeDefined();
	});

	it('returns the same array reference when no match exists', () => {
		const logs: LogEntry[] = [{ id: 'a', timestamp: 0, source: 'ai', text: '' }];
		const out = removeMatchingAgentErrorLog(logs, baseError);
		expect(out).toBe(logs);
	});
});

// F-H6-2: a cut turn's error entry vanished when the NEXT turn's first chunk
// landed, so the tab and `maestro-cli session show` read a partial reply with
// no error.
describe('removeMatchingAgentErrorLog across turns', () => {
	it('keeps the error of an ended turn once a later message started a new turn', () => {
		const logs: LogEntry[] = [
			{ id: 'u1', timestamp: 0, source: 'user', text: 'first' },
			{ id: 'a1', timestamp: 1, source: 'stdout', text: 'partial' },
			errorLog(baseError),
			{ id: 'u2', timestamp: 2, source: 'user', text: 'follow-up' },
		];
		expect(removeMatchingAgentErrorLog(logs, baseError)).toBe(logs);
	});

	it('still removes the error of the turn that is streaming now', () => {
		const logs: LogEntry[] = [
			{ id: 'u1', timestamp: 0, source: 'user', text: 'first' },
			errorLog(baseError),
			{ id: 'a1', timestamp: 1, source: 'stdout', text: 'recovered' },
		];
		expect(removeMatchingAgentErrorLog(logs, baseError).map((l) => l.id)).toEqual(['u1', 'a1']);
	});
});
