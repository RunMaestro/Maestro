/**
 * The `navigate_command` wire contract: what main lets through to a renderer,
 * and what it trusts back from one. A CLI of any version builds the request and
 * a renderer of any build answers it, so both directions fail closed.
 */

import { describe, expect, it } from 'vitest';
import { matchByIdOrName } from '../../shared/navigateFields';
import {
	describeDismissed,
	describeErased,
	describeLanding,
	describeNavigateLocation,
	describePanelChange,
	describePanels,
	describeTyped,
	describeUnreadFilters,
	MAX_TYPE_TEXT_CHARS,
	NAVIGATE_CLI_ONLY_ACTIONS,
	navigateIndexOutOfRange,
	navigateTargetFields,
	normalizeNavigateResult,
	parseNavigateRequest,
	resolveNavigateIndex,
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

describe('parseNavigateRequest: an agent or tab by place', () => {
	it('takes a whole number from 1 to 99, or last, for an agent or a tab', () => {
		expect(parseNavigateRequest({ action: 'agent', index: 3 })).toEqual({
			ok: true,
			request: { action: 'agent', index: 3 },
		});
		expect(parseNavigateRequest({ action: 'tab', index: 'last' })).toEqual({
			ok: true,
			request: { action: 'tab', index: 'last' },
		});
		expect(parseNavigateRequest({ action: 'tab', index: 99 })).toMatchObject({ ok: true });
	});

	it.each([0, -2, 2.5, 100, '3', 'first', null])('refuses index %p', (index) => {
		const parsed = parseNavigateRequest({ action: 'tab', index });
		expect(parsed.ok ? '' : parsed.error).toContain('1 to 99');
	});

	it('refuses a place on the unread walk, and a place given with a direction', () => {
		expect(parseNavigateRequest({ action: 'unread', index: 2 })).toMatchObject({ ok: false });
		expect(parseNavigateRequest({ action: 'agent', index: 2, direction: 'next' })).toMatchObject({
			ok: false,
		});
	});

	it('reads a CLI target word as a walk or a place', () => {
		expect(navigateTargetFields(undefined)).toEqual({});
		expect(navigateTargetFields('previous')).toEqual({ direction: 'previous' });
		expect(navigateTargetFields('first')).toEqual({ index: 1 });
		expect(navigateTargetFields('LAST')).toEqual({ index: 'last' });
		expect(navigateTargetFields('3')).toEqual({ index: 3 });
		// A bad number still becomes an index, so the parser names the range.
		const zero = parseNavigateRequest({ action: 'agent', ...navigateTargetFields('0') });
		expect(zero.ok ? '' : zero.error).toContain('1 to 99');
		expect(navigateTargetFields(' Release Notes ')).toEqual({ name: 'Release Notes' });
	});

	it('takes a name on its own, for an agent or a tab only', () => {
		expect(parseNavigateRequest({ action: 'tab', name: ' Release Notes ' })).toEqual({
			ok: true,
			request: { action: 'tab', name: 'Release Notes' },
		});
		expect(parseNavigateRequest({ action: 'tab', name: '  ' }).ok).toBe(false);
		expect(parseNavigateRequest({ action: 'tab', name: 'Docs', index: 2 }).ok).toBe(false);
		expect(parseNavigateRequest({ action: 'unread', name: 'Docs' }).ok).toBe(false);
	});

	it('matches an exact id, then a name in any case, then a unique id prefix, and never guesses', () => {
		const tabs = [
			{ id: 'aa-1', name: 'Release Notes' },
			{ id: 'aa-2', name: 'Plan' },
			{ id: 'bb-3', name: 'plan' },
			{ id: 'cc-4', name: 'aa-1' },
		];
		const id = (ref: string) => {
			const match = matchByIdOrName(tabs, ref, 'tab');
			return match.ok ? match.entry.id : match.error;
		};
		expect(id('aa-1')).toBe('aa-1');
		expect(id('release notes')).toBe('aa-1');
		expect(id('bb')).toBe('bb-3');
		expect(id('PLAN')).toBe('Ambiguous tab "PLAN" (2 matches: aa-2, bb-3)');
		expect(id('aa')).toContain('Ambiguous');
		expect(id('Release')).toBe('There is no tab "Release"');
	});

	it('resolves a place against a count, and words the refusal with the count', () => {
		expect(resolveNavigateIndex(2, 3)).toBe(1);
		expect(resolveNavigateIndex('last', 3)).toBe(2);
		expect(resolveNavigateIndex(4, 3)).toBeNull();
		expect(resolveNavigateIndex('last', 0)).toBeNull();
		expect(navigateIndexOutOfRange('agent', 4)).toBe('There are only 4 agents.');
		expect(navigateIndexOutOfRange('tab', 1)).toBe('There is only 1 tab.');
		expect(navigateIndexOutOfRange('tab', 0)).toBe('There are no tabs.');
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

describe('parseNavigateRequest: type', () => {
	it('keeps line breaks and tabs and drops every other control character', () => {
		expect(
			parseNavigateRequest({ action: 'type', text: 'line one\r\nline\ttwo\u001b[2J\u202e end' })
		).toEqual({
			ok: true,
			request: { action: 'type', text: 'line one\nline\ttwo[2J end' },
		});
	});

	it('carries submit only when it is true', () => {
		expect(parseNavigateRequest({ action: 'type', text: 'hi', submit: true })).toEqual({
			ok: true,
			request: { action: 'type', text: 'hi', submit: true },
		});
		expect(parseNavigateRequest({ action: 'type', text: 'hi', submit: false })).toEqual({
			ok: true,
			request: { action: 'type', text: 'hi' },
		});
		expect(parseNavigateRequest({ action: 'type', text: 'hi', submit: 'yes' })).toMatchObject({
			ok: false,
		});
	});

	it('refuses missing, blank, and control-only text', () => {
		for (const text of [undefined, 42, '', '   \n ', '\u001b\u0007']) {
			expect(parseNavigateRequest({ action: 'type', text })).toEqual({
				ok: false,
				error: 'Text to type is required',
			});
		}
	});

	it('takes 20 000 characters and refuses one more, counted after stripping', () => {
		const max = 'a'.repeat(MAX_TYPE_TEXT_CHARS);
		expect(parseNavigateRequest({ action: 'type', text: max })).toMatchObject({ ok: true });
		expect(parseNavigateRequest({ action: 'type', text: `${max}b` })).toMatchObject({
			ok: false,
			error: expect.stringContaining('20,000'),
		});
		// Control characters do not count against the limit: they are never typed.
		expect(parseNavigateRequest({ action: 'type', text: `${max}\u0007` })).toMatchObject({
			ok: true,
		});
	});

	it('types spaces and line breaks only when exact, and keeps them', () => {
		expect(parseNavigateRequest({ action: 'type', text: '\n\n', exact: true })).toEqual({
			ok: true,
			request: { action: 'type', text: '\n\n', exact: true },
		});
		expect(parseNavigateRequest({ action: 'type', text: 'word ', exact: true })).toEqual({
			ok: true,
			request: { action: 'type', text: 'word ', exact: true },
		});
		expect(parseNavigateRequest({ action: 'type', text: '\n', exact: false })).toEqual({
			ok: false,
			error: 'Text to type is required',
		});
		expect(parseNavigateRequest({ action: 'type', text: 'hi', exact: 1 })).toMatchObject({
			ok: false,
		});
	});

	it('reads empty text with submit as a bare submit, and refuses it without', () => {
		expect(parseNavigateRequest({ action: 'type', text: '', submit: true })).toEqual({
			ok: true,
			request: { action: 'type', text: '', submit: true },
		});
		expect(parseNavigateRequest({ action: 'type', text: '' })).toEqual({
			ok: false,
			error: 'Text to type is required',
		});
	});

	it('is a CLI-only action over the web bridge', () => {
		expect(NAVIGATE_CLI_ONLY_ACTIONS.has('type')).toBe(true);
	});
});

describe('parseNavigateRequest: erase', () => {
	it('keeps the text exactly, line breaks and trailing space included', () => {
		expect(parseNavigateRequest({ action: 'erase', text: 'one \u001b' })).toEqual({
			ok: true,
			request: { action: 'erase', text: 'one ' },
		});
		expect(parseNavigateRequest({ action: 'erase', text: '\n' })).toEqual({
			ok: true,
			request: { action: 'erase', text: '\n' },
		});
	});

	it('refuses missing, empty, control-only and oversized text', () => {
		for (const text of [undefined, 42, '', '\u0007']) {
			expect(parseNavigateRequest({ action: 'erase', text })).toEqual({
				ok: false,
				error: 'Text to erase is required',
			});
		}
		expect(
			parseNavigateRequest({ action: 'erase', text: 'a'.repeat(MAX_TYPE_TEXT_CHARS + 1) })
		).toMatchObject({ ok: false, error: expect.stringContaining('20,000') });
	});

	it('is a CLI-only action over the web bridge', () => {
		expect(NAVIGATE_CLI_ONLY_ACTIONS.has('erase')).toBe(true);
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

	it('keeps null apart from a desktop that does not say which modal is open', () => {
		expect(normalizeNavigateResult({ success: true, modal: null }).modal).toBeNull();
		expect(normalizeNavigateResult({ success: true })).not.toHaveProperty('modal');
		const modal = {
			surface: 'usage-dashboard',
			label: 'Usage Dashboard',
			tab: { id: 'tokens', label: 'Tokens', selected: true },
			tabs: [{ id: 'tokens', label: 'Tokens', selected: true }, { label: 'Groups' }],
			under: [{ surface: null, label: 'New Agent' }],
		};
		expect(normalizeNavigateResult({ success: true, modal }).modal).toEqual(modal);
		// A refusal says where the caller still is.
		expect(normalizeNavigateResult({ success: false, error: 'No', modal })).toMatchObject({
			modal,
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

describe('normalizeNavigateResult: type', () => {
	it('keeps where the text went and drops a destination it does not know', () => {
		expect(
			normalizeNavigateResult({
				success: true,
				typedInto: 'composer',
				typedLabel: 'Auth bug',
				submitted: true,
			})
		).toMatchObject({ typedInto: 'composer', typedLabel: 'Auth bug', submitted: true });
		const odd = normalizeNavigateResult({ success: true, typedInto: 'terminal', submitted: 'yes' });
		expect(odd).not.toHaveProperty('typedInto');
		expect(odd).not.toHaveProperty('submitted');
	});
});

describe('describeTyped', () => {
	it('names the box, the composer, and a submit', () => {
		expect(describeTyped({ typedInto: 'field', typedLabel: 'Search files' })).toBe(
			'Typed into Search files'
		);
		expect(describeTyped({ typedInto: 'field' })).toBe('Typed into the focused box');
		expect(describeTyped({ typedInto: 'field', typedLabel: 'Rename', submitted: true })).toBe(
			'Typed into Rename and submitted it'
		);
		expect(describeTyped({ typedInto: 'composer', typedLabel: 'Auth bug', submitted: true })).toBe(
			'Typed into the Auth bug composer and sent it'
		);
		expect(describeTyped({ typedInto: 'composer' })).toBe('Typed into the composer');
	});
});

describe('describeErased', () => {
	it('names the box or the composer it erased from', () => {
		expect(describeErased({ typedInto: 'field', typedLabel: 'Search files' })).toBe(
			'Erased from Search files'
		);
		expect(describeErased({ typedInto: 'composer', typedLabel: 'Auth bug' })).toBe(
			'Erased from the Auth bug composer'
		);
	});
});

describe('describe helpers', () => {
	it('names a location by agent, then tab', () => {
		const base = { agentId: 'a', agentName: 'Backend', tabId: 't', tabKind: 'ai' as const };
		expect(describeNavigateLocation({ ...base, tabName: 'Auth bug' })).toBe('Backend, Auth bug');
		expect(describeNavigateLocation({ ...base, tabName: null })).toBe('Backend');
		expect(describeNavigateLocation(undefined)).toBe('No agent');
	});

	it('names a group chat in front, and carries it across the wire', () => {
		const location = {
			agentId: null,
			agentName: null,
			tabId: null,
			tabName: null,
			tabKind: null,
			groupChat: { id: 'g', name: 'Launch plan' },
		};
		expect(describeNavigateLocation(location)).toBe('Launch plan, group chat');
		expect(normalizeNavigateResult({ success: true, location }).location).toEqual(location);
	});

	it('says what modal still covers a landing, unless it floats and leaves the window in view', () => {
		const modal = {
			surface: 'settings',
			label: 'Settings',
			tab: null,
			tabs: [],
			under: [],
		};
		const location = {
			agentId: 'a',
			agentName: 'Backend',
			tabId: 't',
			tabName: 'Auth bug',
			tabKind: 'ai' as const,
		};
		expect(describeLanding({ location, modal })).toBe('Backend, Auth bug. Settings is on top');
		expect(describeLanding({ location, modal: { ...modal, floating: true } })).toBe(
			'Backend, Auth bug'
		);
		expect(describeLanding({ location, modal: null })).toBe('Backend, Auth bug');
	});

	it('says what dismiss closed, what it met instead, and what it found none of', () => {
		const modal = {
			surface: 'graph',
			label: 'Document Graph',
			tab: null,
			tabs: [],
			under: [],
		};
		expect(describeDismissed({ moved: true, modal: null })).toBe('Closed the top modal');
		expect(describeDismissed({ moved: false, modal: null })).toBe('Nothing was open to close');
		expect(describeDismissed({ moved: false, modal })).toBe(
			'Nothing closed. Document Graph is on top'
		);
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
