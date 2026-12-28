/**
 * The wire shape of `maestro-cli tab refresh`. Main validates the request before any renderer
 * sees it, and the CLI must never read a malformed answer as a refreshed tab.
 */

import { describe, expect, it } from 'vitest';
import {
	normalizeSessionRefreshResult,
	parseSessionRefreshRequest,
} from '../../shared/sessionRefresh';

describe('parseSessionRefreshRequest', () => {
	it('trims the ids and names the one refresh action', () => {
		expect(parseSessionRefreshRequest({ sessionId: ' agent-1 ', tabId: ' tab-1 ' })).toEqual({
			ok: true,
			request: { action: 'refresh', sessionId: 'agent-1', tabId: 'tab-1' },
		});
	});

	it('refuses a request that lost either id, so it never reaches a renderer', () => {
		expect(parseSessionRefreshRequest({ tabId: 'tab-1' })).toEqual({
			ok: false,
			error: 'Refreshing a session requires a sessionId',
		});
		expect(parseSessionRefreshRequest({ sessionId: 'agent-1', tabId: '   ' })).toEqual({
			ok: false,
			error: 'Refreshing a session requires a tabId',
		});
		expect(parseSessionRefreshRequest({ sessionId: 42, tabId: 'tab-1' }).ok).toBe(false);
	});
});

describe('normalizeSessionRefreshResult', () => {
	it('keeps what a successful refresh reloaded', () => {
		expect(
			normalizeSessionRefreshResult({ success: true, changed: true, messageCount: 12 })
		).toEqual({ success: true, changed: true, messageCount: 12 });
	});

	it('treats a malformed answer as a failed refresh, never a success', () => {
		expect(normalizeSessionRefreshResult(undefined)).toEqual({
			success: false,
			error: 'Invalid refresh response',
		});
		expect(normalizeSessionRefreshResult({ success: 'yes', changed: true })).toEqual({
			success: false,
			error: 'The session was not refreshed',
		});
	});

	it('defaults a success with a missing count or flag to no change and zero messages', () => {
		expect(normalizeSessionRefreshResult({ success: true, changed: 'yes' })).toEqual({
			success: true,
			changed: false,
			messageCount: 0,
		});
	});
});
