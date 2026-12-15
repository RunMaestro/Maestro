/**
 * The Operator: deterministic voice commands that drive Maestro's interface.
 *
 * The matcher's contract is asymmetric on purpose. A miss costs one Brain round
 * trip; a false match throws a real request away. So the tests that matter most
 * are the ones proving it says NO: compound requests, shared names, near names.
 */

import { describe, expect, it } from 'vitest';
import {
	OPERATOR_NOTHING_UNREAD,
	isNavigationDecision,
	matchOperatorCommand,
	navigationAction,
	operatorLandingLine,
	operatorSurfaceLine,
} from '../../shared/acappella/operator';
import type { RosterAgent } from '../../shared/acappella/protocol';
import type { RouteDecision } from '../../shared/acappella/route-decision';
import type { UiSurface } from '../../shared/uiSurfaces';

function agent(
	sessionId: string,
	name: string,
	tabs: Array<[string, string | null]> = []
): RosterAgent {
	return {
		sessionId,
		name,
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: tabs.map(([id, tabName]) => ({ id, name: tabName, lastActiveAt: null })),
	};
}

const ROSTER: RosterAgent[] = [
	agent('a-backend', 'Backend', [
		['t-auth', 'Auth bug'],
		['t-shared-1', 'Release notes'],
	]),
	agent('a-frontend', 'Frontend', [['t-shared-2', 'Release notes']]),
	agent('a-settings', 'Settings'),
	agent('a-twin-1', 'Docs'),
	agent('a-twin-2', 'Docs'),
];

const SURFACES: UiSurface[] = [
	{
		id: 'usage',
		label: 'Usage Dashboard',
		aliases: ['usage', 'stats'],
		modal: 'usage',
		description: '',
	},
	{ id: 'settings', label: 'Settings', modal: 'settings', description: '' },
	{
		id: 'agent-settings',
		label: 'Agent Settings',
		modal: 'agent-settings',
		description: '',
		agentClick: 'right-click an agent',
	},
	{
		id: 'group-settings',
		label: 'Group Settings',
		modal: 'group-settings',
		description: '',
		groupRequired: true,
	},
];

const match = (utterance: string) => matchOperatorCommand(utterance, ROSTER, SURFACES);

describe('matchOperatorCommand: unread', () => {
	it.each([
		['next unread', 'next'],
		['Next unread, please.', 'next'],
		['go to the next unread tab', 'next'],
		['jump to unread', 'next'],
		["what's next", 'next'],
		['what is waiting', 'next'],
		['previous unread', 'previous'],
		['last unread one', 'previous'],
		['okay so prev unread', 'previous'],
	])('reads %s as %s unread', (utterance, direction) => {
		expect(match(utterance)).toEqual({ kind: 'unread', direction });
	});
});

describe('matchOperatorCommand: go to', () => {
	it('lands on an agent by its exact name, with or without the type noun', () => {
		expect(match('go to backend')).toEqual({ kind: 'go-to', sessionId: 'a-backend' });
		expect(match('Take me to the Backend agent.')).toEqual({
			kind: 'go-to',
			sessionId: 'a-backend',
		});
		expect(match('switch over to frontend please')).toEqual({
			kind: 'go-to',
			sessionId: 'a-frontend',
		});
	});

	it('lands on a tab by its exact name when no agent has that name', () => {
		expect(match('go to the auth bug tab')).toEqual({
			kind: 'go-to',
			sessionId: 'a-backend',
			tabId: 't-auth',
		});
	});

	it('means the agent when the verb is "go to", even when a surface shares the name', () => {
		expect(match('go to settings')).toEqual({ kind: 'go-to', sessionId: 'a-settings' });
	});

	it('falls back to a surface for "go to" when nothing on the roster matches', () => {
		expect(match('go to the usage dashboard')).toEqual({ kind: 'open-surface', surface: 'usage' });
	});
});

describe('matchOperatorCommand: open', () => {
	it('opens a surface by label, id or alias', () => {
		expect(match('open the usage dashboard')).toEqual({ kind: 'open-surface', surface: 'usage' });
		expect(match('pull up stats')).toEqual({ kind: 'open-surface', surface: 'usage' });
		expect(match('show me usage')).toEqual({ kind: 'open-surface', surface: 'usage' });
	});

	it('means the surface when the verb is "open", even when an agent shares the name', () => {
		expect(match('open settings')).toEqual({ kind: 'open-surface', surface: 'settings' });
	});

	it('reads "show me" as the verb, not part of the name', () => {
		expect(match('show me the backend agent')).toEqual({ kind: 'go-to', sessionId: 'a-backend' });
	});

	it('never opens a surface that needs an agent or a group a voice cannot name', () => {
		expect(match('open agent settings')).toBeNull();
		expect(match('open group settings')).toBeNull();
	});
});

describe('matchOperatorCommand: leaves real requests to the Brain', () => {
	it.each([
		'go to backend and tell it to run the tests',
		'go to backend then open the auth bug',
		'switch to frontend so it can rebuild',
		'take me to backend and ask about the migration',
	])('does not take the compound request %s', (utterance) => {
		expect(match(utterance)).toBeNull();
	});

	it('does not guess between two agents with the same name', () => {
		expect(match('go to docs')).toBeNull();
	});

	it('does not guess between two tabs with the same name', () => {
		expect(match('go to release notes')).toBeNull();
	});

	it('does not fuzzy-match a near name', () => {
		expect(match('go to backends')).toBeNull();
		expect(match('go to back end')).toBeNull();
	});

	it.each(['run the tests', 'what did the backend do today', 'unread messages are piling up', ''])(
		'ignores the non-command %s',
		(utterance) => {
			expect(match(utterance)).toBeNull();
		}
	);
});

describe('navigationAction', () => {
	const base: RouteDecision = {
		target: { sessionId: 'a-backend' },
		tabAction: 'current',
		prompt: '',
		confidence: 0.9,
		intent: 'navigate',
	};

	it('is only a navigation with the navigate intent and a real agent', () => {
		expect(isNavigationDecision(base)).toBe(true);
		expect(isNavigationDecision({ ...base, intent: 'send' })).toBe(false);
		expect(isNavigationDecision({ ...base, intent: undefined })).toBe(false);
		expect(isNavigationDecision({ ...base, target: 'conductor' })).toBe(false);
		expect(navigationAction({ ...base, intent: 'send' })).toBeNull();
	});

	it('lands on the current tab', () => {
		expect(navigationAction(base)).toEqual({ kind: 'go-to', sessionId: 'a-backend' });
	});

	it('recalls a named tab', () => {
		expect(navigationAction({ ...base, tabAction: 'recall', tabId: 't-auth' })).toEqual({
			kind: 'go-to',
			sessionId: 'a-backend',
			tabId: 't-auth',
		});
	});

	it('opens a fresh tab, carrying its name when there is one', () => {
		expect(navigationAction({ ...base, tabAction: 'new', tabName: 'Perf' })).toEqual({
			kind: 'go-to',
			sessionId: 'a-backend',
			newTab: true,
			tabName: 'Perf',
		});
		expect(navigationAction({ ...base, tabAction: 'new' })).toEqual({
			kind: 'go-to',
			sessionId: 'a-backend',
			newTab: true,
		});
	});
});

describe('what the Operator says back', () => {
	it('names the agent, then the tab when it has a name', () => {
		const landing = {
			agentSessionId: 'a-backend',
			agentName: 'Backend',
			tabId: 't-auth',
			action: 'focused' as const,
		};
		expect(operatorLandingLine(landing)).toBe('Backend.');
		expect(operatorLandingLine({ ...landing, tabName: 'Auth bug' })).toBe('Backend, Auth bug.');
		expect(operatorLandingLine({ ...landing, action: 'created' })).toBe('New tab on Backend.');
	});

	it('has short lines for the other outcomes', () => {
		expect(OPERATOR_NOTHING_UNREAD).toBe('Nothing unread.');
		expect(operatorSurfaceLine('Usage Dashboard')).toBe('Opening Usage Dashboard.');
	});
});
