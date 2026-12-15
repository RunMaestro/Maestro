/**
 * The `navigate_command` wire contract: what main lets through to a renderer,
 * and what it trusts back from one. A CLI of any version builds the request and
 * a renderer of any build answers it, so both directions fail closed.
 */

import { describe, expect, it } from 'vitest';
import {
	describeNavigateLocation,
	describeUnreadFilters,
	normalizeNavigateResult,
	parseNavigateRequest,
} from '../../shared/interfaceNavigation';

describe('parseNavigateRequest', () => {
	it('accepts every verb and defaults a walk to next', () => {
		expect(parseNavigateRequest({ action: 'where' })).toEqual({
			ok: true,
			request: { action: 'where' },
		});
		expect(parseNavigateRequest({ action: 'agent' })).toEqual({
			ok: true,
			request: { action: 'agent', direction: 'next' },
		});
		expect(parseNavigateRequest({ action: 'tab', direction: 'previous' })).toMatchObject({
			ok: true,
		});
		expect(
			parseNavigateRequest({ action: 'unread-filter', scope: 'agents', mode: 'toggle' })
		).toEqual({ ok: true, request: { action: 'unread-filter', scope: 'agents', mode: 'toggle' } });
	});

	it('names what is wrong instead of passing a half-formed request', () => {
		expect(parseNavigateRequest({ action: 'teleport' })).toMatchObject({ ok: false });
		expect(parseNavigateRequest({ action: 'unread', direction: 'sideways' })).toMatchObject({
			ok: false,
		});
		const scope = parseNavigateRequest({ action: 'unread-filter', scope: 'groups', mode: 'on' });
		expect(scope.ok ? '' : scope.error).toContain('agents, tabs, both');
		expect(
			parseNavigateRequest({ action: 'unread-filter', scope: 'both', mode: 'maybe' })
		).toMatchObject({ ok: false });
	});
});

describe('normalizeNavigateResult', () => {
	it('turns a malformed or failed answer into a failure, never a success', () => {
		expect(normalizeNavigateResult(null)).toMatchObject({ success: false });
		expect(normalizeNavigateResult({ success: 'yes' })).toMatchObject({ success: false });
		expect(normalizeNavigateResult({ success: false, error: 'No window' })).toEqual({
			success: false,
			error: 'No window',
		});
	});

	it('keeps a good answer and drops what it cannot trust', () => {
		expect(
			normalizeNavigateResult({
				success: true,
				moved: true,
				location: { agentId: 'a', agentName: 'Backend', tabId: 7, tabKind: 'hologram' },
				filters: { agents: true, tabs: 'on' },
			})
		).toEqual({
			success: true,
			moved: true,
			location: { agentId: 'a', agentName: 'Backend', tabId: null, tabName: null, tabKind: null },
			filters: { agents: true, tabs: false },
		});
	});
});

describe('describe helpers', () => {
	it('names a location by agent, then tab', () => {
		const base = { agentId: 'a', agentName: 'Backend', tabId: 't', tabKind: 'ai' as const };
		expect(describeNavigateLocation({ ...base, tabName: 'Auth bug' })).toBe('Backend, Auth bug');
		expect(describeNavigateLocation({ ...base, tabName: null })).toBe('Backend');
		expect(describeNavigateLocation(undefined)).toBe('No agent');
	});

	it('names the filters that are on', () => {
		expect(describeUnreadFilters({ agents: true, tabs: true })).toBe(
			'Unread only: agents and tabs'
		);
		expect(describeUnreadFilters({ agents: false, tabs: false })).toBe('Unread filters off');
	});
});
