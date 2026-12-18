/**
 * The `navigate_command` wire contract: what main lets through to a renderer,
 * and what it trusts back from one. A CLI of any version builds the request and
 * a renderer of any build answers it, so both directions fail closed.
 */

import { describe, expect, it } from 'vitest';
import {
	describeNavigateLocation,
	describePanelChange,
	describePanels,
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

describe('parseNavigateRequest: panels, the palette, files, and the browser', () => {
	const parsed = (message: Record<string, unknown>) => {
		const result = parseNavigateRequest(message);
		return result.ok ? result.request : result.error;
	};

	it('defaults a panel to toggle, and to open when a tab is named', () => {
		expect(parsed({ action: 'panel', side: 'left' })).toEqual({
			action: 'panel',
			side: 'left',
			mode: 'toggle',
		});
		expect(parsed({ action: 'panel', side: 'right', tab: 'history' })).toEqual({
			action: 'panel',
			side: 'right',
			mode: 'open',
			tab: 'history',
		});
	});

	it('refuses a panel request that cannot mean anything', () => {
		expect(parsed({ action: 'panel', side: 'top' })).toContain('left, right');
		expect(parsed({ action: 'panel', side: 'left', tab: 'files' })).toBe(
			'Only the right panel has tabs'
		);
		expect(parsed({ action: 'panel', side: 'right', tab: 'git' })).toContain(
			'files, history, autorun'
		);
		expect(parsed({ action: 'panel', side: 'right', mode: 'close', tab: 'files' })).toContain(
			'closing'
		);
	});

	it('takes a command id, a file query and an address as trimmed text, and refuses none', () => {
		expect(parsed({ action: 'commands' })).toEqual({ action: 'commands' });
		expect(parsed({ action: 'dismiss' })).toEqual({ action: 'dismiss' });
		expect(parsed({ action: 'command', id: ' gitDiff ' })).toEqual({
			action: 'command',
			id: 'gitDiff',
		});
		expect(parsed({ action: 'file', query: 'README.md' })).toEqual({
			action: 'file',
			query: 'README.md',
		});
		expect(parsed({ action: 'browse', address: 'github.com' })).toEqual({
			action: 'browse',
			address: 'github.com',
		});
		expect(parseNavigateRequest({ action: 'command', id: '   ' })).toMatchObject({ ok: false });
		expect(parseNavigateRequest({ action: 'file', query: 7 })).toMatchObject({ ok: false });
		expect(parseNavigateRequest({ action: 'browse' })).toMatchObject({ ok: false });
		expect(parseNavigateRequest({ action: 'command', id: 'x'.repeat(500) })).toMatchObject({
			ok: false,
		});
	});
});

describe('normalizeNavigateResult', () => {
	it('keeps the palette rows, the panels and what ran, dropping rows it cannot trust', () => {
		expect(
			normalizeNavigateResult({
				success: true,
				panels: { left: true, right: 'yes', rightTab: 'git' },
				commands: [
					{ id: 'gitDiff', label: 'Git: View Diff', keywords: ['changes', 3], shortcut: 'Cmd+D' },
					{ id: 7, label: 'No id' },
					'junk',
				],
				ran: { id: 'gitDiff', label: 'Git: View Diff' },
				file: { path: 'docs/README.md' },
				candidates: ['a.md', 4],
				url: 'https://github.com/',
			})
		).toEqual({
			success: true,
			moved: false,
			panels: { left: true, right: false, rightTab: 'files' },
			commands: [
				{ id: 'gitDiff', label: 'Git: View Diff', keywords: ['changes'], shortcut: 'Cmd+D' },
			],
			ran: { id: 'gitDiff', label: 'Git: View Diff' },
			candidates: ['a.md'],
			url: 'https://github.com/',
		});
	});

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

	it('names the panels, and what one panel command left on screen', () => {
		const panels = { left: false, right: true, rightTab: 'autorun' as const };
		expect(describePanels(panels)).toBe('Left Bar closed, Right Bar open on Auto Run');
		expect(describePanelChange({ side: 'left' }, panels)).toBe('Left Bar hidden');
		expect(describePanelChange({ side: 'right' }, panels)).toBe('Right Bar: Auto Run');
		expect(describePanelChange({ side: 'right' }, { ...panels, right: false })).toBe(
			'Right Bar hidden'
		);
	});

	it('names the filters that are on', () => {
		expect(describeUnreadFilters({ agents: true, tabs: true })).toBe(
			'Unread only: agents and tabs'
		);
		expect(describeUnreadFilters({ agents: false, tabs: false })).toBe('Unread filters off');
	});
});
