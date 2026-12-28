/**
 * Tests for shared/chatShellCommands - the wire contract behind
 * `maestro-cli dispatch --shell` and `maestro-cli shell`.
 */

import { describe, it, expect } from 'vitest';
import {
	normalizeChatShellCommandResult,
	parseChatShellCommandRequest,
} from '../../shared/chatShellCommands';

describe('parseChatShellCommandRequest', () => {
	it('accepts a run and trims the command', () => {
		expect(
			parseChatShellCommandRequest({
				action: 'run',
				sessionId: 'a1',
				tabId: 't1',
				command: '  git status ',
				background: true,
			})
		).toEqual({
			ok: true,
			request: {
				action: 'run',
				sessionId: 'a1',
				tabId: 't1',
				command: 'git status',
				background: true,
			},
		});
	});

	it.each([
		[{ action: 'delete', sessionId: 'a1' }, /action/],
		[{ action: 'run', command: 'ls' }, /sessionId/],
		[{ action: 'run', sessionId: 'a1', command: '   ' }, /command/],
		[{ action: 'read', sessionId: 'a1', tail: 0 }, /tail/],
		[{ action: 'read', sessionId: 'a1', tail: 1.5 }, /tail/],
	])('rejects %j', (message, error) => {
		const parsed = parseChatShellCommandRequest(message);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toMatch(error);
	});

	it('refuses a malformed id rather than falling back to the active tab or newest run', () => {
		expect(
			parseChatShellCommandRequest({ action: 'run', sessionId: 'a1', command: 'ls', tabId: '' }).ok
		).toBe(false);
		expect(parseChatShellCommandRequest({ action: 'stop', sessionId: 'a1', runId: 7 }).ok).toBe(
			false
		);
	});
});

describe('normalizeChatShellCommandResult', () => {
	it('reads a success without a run as a failure', () => {
		expect(normalizeChatShellCommandResult({ success: true }).success).toBe(false);
		expect(normalizeChatShellCommandResult(null).success).toBe(false);
	});

	it('keeps the error and code of a refusal', () => {
		const refusal = { success: false, error: 'Tab not found: t9', code: 'TAB_NOT_FOUND' };
		expect(normalizeChatShellCommandResult(refusal)).toEqual(refusal);
	});
});
