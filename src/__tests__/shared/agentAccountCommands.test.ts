/**
 * Tests for shared/agentAccountCommands - the wire contract behind
 * `maestro-cli account`. A switch with no target account must never reach the
 * renderer, and a malformed reply must read as a failure, never as a success.
 */

import { describe, it, expect } from 'vitest';
import {
	ACCOUNT_COMMAND_ACTIONS,
	normalizeAccountCommandResult,
	parseAccountCommandRequest,
} from '../../shared/agentAccountCommands';

describe('parseAccountCommandRequest', () => {
	it('rejects an unknown or missing action', () => {
		expect(parseAccountCommandRequest({})).toEqual({
			ok: false,
			error: expect.stringContaining('Invalid or missing account action'),
		});
		expect(parseAccountCommandRequest({ action: 'nap', sessionId: 's1' }).ok).toBe(false);
	});

	it('advertises both verbs', () => {
		expect(ACCOUNT_COMMAND_ACTIONS).toEqual(['list', 'switch']);
	});

	it('requires a sessionId on every verb', () => {
		for (const action of ['list', 'switch']) {
			expect(parseAccountCommandRequest({ action, targetAccountKey: '/a' }).ok, action).toBe(false);
		}
	});

	it('accepts list with only a sessionId', () => {
		expect(parseAccountCommandRequest({ action: 'list', sessionId: ' s1 ' })).toEqual({
			ok: true,
			request: { action: 'list', sessionId: 's1' },
		});
	});

	it('requires a target account on switch', () => {
		expect(parseAccountCommandRequest({ action: 'switch', sessionId: 's1' })).toEqual({
			ok: false,
			error: expect.stringContaining('target account'),
		});
		expect(
			parseAccountCommandRequest({ action: 'switch', sessionId: 's1', targetAccountKey: '  ' }).ok
		).toBe(false);
	});

	it('accepts switch with a target', () => {
		expect(
			parseAccountCommandRequest({
				action: 'switch',
				sessionId: 's1',
				targetAccountKey: '/h/.claude-work',
			})
		).toEqual({
			ok: true,
			request: { action: 'switch', sessionId: 's1', targetAccountKey: '/h/.claude-work' },
		});
	});
});

describe('normalizeAccountCommandResult', () => {
	it('treats a non-object reply as a failure', () => {
		expect(normalizeAccountCommandResult(undefined)).toEqual({
			success: false,
			error: 'Invalid account response',
		});
	});

	it('treats a reply without success: true as a failure', () => {
		expect(normalizeAccountCommandResult({ success: 'yes' })).toEqual({
			success: false,
			error: 'Account command failed',
		});
		expect(normalizeAccountCommandResult({ success: false, error: 'nope' })).toEqual({
			success: false,
			error: 'nope',
		});
	});

	it('passes a success through', () => {
		expect(normalizeAccountCommandResult({ success: true, missingConversations: 2 })).toEqual({
			success: true,
			missingConversations: 2,
		});
	});
});
