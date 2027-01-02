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
	matchDictation,
	matchOperatorCommand,
	matchTerminalRunAnswer,
	navigationAction,
	normalizeCommandText,
	operatorLandingLine,
	operatorUnreadFilterLine,
	operatorWorkingLine,
	spokenAddress,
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
		["What's next unread?", 'next'],
		// What a recogniser writes for "next unread".
		['Next on read.', 'next'],
		['Nexon red tab.', 'next'],
	])('reads %s as %s unread', (utterance, direction) => {
		expect(match(utterance)).toEqual({
			kind: 'navigate',
			request: { action: 'unread', direction },
		});
	});

	it('puts a misheard Maestro word back only where it was meant', () => {
		expect(normalizeCommandText('Autoron docs.')).toBe('autorun docs');
		expect(normalizeCommandText('She left me on read.')).toBe('she left me on read');
	});
});

const nav = (request: object) => ({ kind: 'navigate', request });

describe('matchOperatorCommand: walking agents and tabs', () => {
	it.each([
		['next agent', 'agent', 'next'],
		['Go to the previous agent.', 'agent', 'previous'],
		['next tab', 'tab', 'next'],
		['switch to the previous conversation', 'tab', 'previous'],
		['prev chat', 'tab', 'previous'],
		// Any order, any count word, and the strip's own directions.
		['Go back a tab.', 'tab', 'previous'],
		['One tab back.', 'tab', 'previous'],
		['Go left a tab.', 'tab', 'previous'],
		['Move one tab to the right.', 'tab', 'next'],
		['Tab over.', 'tab', 'next'],
		['Take me to the previous tab.', 'tab', 'previous'],
		// The Left Bar is a column.
		['Agent down.', 'agent', 'next'],
		['Agent up.', 'agent', 'previous'],
		// A direction said alone walks the tab strip.
		['Next.', 'tab', 'next'],
		['Previous.', 'tab', 'previous'],
	])('reads %s as %s %s', (utterance, action, direction) => {
		expect(match(utterance)).toEqual(nav({ action, direction }));
	});

	it.each([
		// "Back" alone is Navigate Back, a palette row; the walk needs its noun.
		'go back',
		'left',
		// Up and down walk agents, left and right walk tabs.
		'agent left',
		'tab up',
		// Every word must belong to the walk.
		'one tab is enough',
		'the tab to the right has it',
		'next time',
		'next tab next tab',
	])('leaves %s alone', (utterance) => {
		expect(match(utterance)).toBeNull();
	});
});

describe('matchOperatorCommand: an agent or tab by place', () => {
	it.each([
		['agent three', 'agent', 3],
		['Agent number three.', 'agent', 3],
		['third agent', 'agent', 3],
		['Go to the first agent.', 'agent', 1],
		['last agent', 'agent', 'last'],
		['Switch back to the last tab.', 'tab', 'last'],
		['tab two', 'tab', 2],
		['Tab 2.', 'tab', 2],
		['the second tab', 'tab', 2],
		['5th tab', 'tab', 5],
		['first conversation', 'tab', 1],
		['tab twelve', 'tab', 12],
		['tab 99', 'tab', 99],
		// What a recogniser writes for "two" and "four", as the whole utterance only.
		['Tab to.', 'tab', 2],
		['tab too', 'tab', 2],
		['tab for', 'tab', 4],
		['Agent for.', 'agent', 4],
	])('reads %s as %s %s', (utterance, action, index) => {
		expect(match(utterance)).toEqual(nav({ action, index }));
	});

	it.each([
		// A place said in a sentence is about the tab, not a move to it.
		'tab two is broken',
		'agent three never replies',
		'the first tab should be pinned',
		// The homophones only as the two-word shape, and never for agents' "two".
		'go to tab to',
		'agent to',
		'tab for the logs',
		// The count after the noun, the place before it.
		'tab second',
		'three tab',
		'tab one two',
		'agents three',
		'tab 100',
		'tab zero',
	])('leaves %s alone', (utterance) => {
		expect(match(utterance)).toBeNull();
	});
});

describe('matchOperatorCommand: unread filters', () => {
	it.each([
		['show unread only', 'both', 'on'],
		['Show only unread.', 'both', 'on'],
		['unread only', 'both', 'on'],
		['only unread agents', 'agents', 'on'],
		['show unread tabs only', 'tabs', 'on'],
		['filter unread agents', 'agents', 'on'],
		['hide read tabs', 'tabs', 'on'],
		['turn on the unread filter', 'both', 'on'],
		['show everything', 'both', 'off'],
		['show all agents', 'agents', 'off'],
		['clear the filters', 'both', 'off'],
		['turn off unread tabs', 'tabs', 'off'],
		['stop filtering', 'both', 'off'],
		['unread off', 'both', 'off'],
		// A plural with no direction names the filtered list.
		['Unread tabs.', 'tabs', 'on'],
		['unread agents', 'agents', 'on'],
		['Show unread agents.', 'agents', 'on'],
	])('reads %s as %s %s', (utterance, scope, mode) => {
		expect(match(utterance)).toEqual(nav({ action: 'unread-filter', scope, mode }));
	});

	it('keeps a plural the walk when it has a direction or a going verb', () => {
		expect(match('next unread agents')).toEqual(nav({ action: 'unread', direction: 'next' }));
		expect(match('jump to unread tabs')).toEqual(nav({ action: 'unread', direction: 'next' }));
	});
});

describe('matchOperatorCommand: where and who is working', () => {
	it.each(['where am I', 'which agent is this', 'what agent is active right now'])(
		'reads %s as where',
		(utterance) => {
			expect(match(utterance)).toEqual(nav({ action: 'where' }));
		}
	);

	it.each([
		"what's running",
		'which agents are working',
		'who is busy',
		'tell me the running agents',
		'is anything running',
	])('reads %s as the working report', (utterance) => {
		expect(match(utterance)).toEqual({ kind: 'report-working' });
	});

	it('leaves "show running agents" to the agent switcher: asking to see is not asking to hear', () => {
		expect(match('show running agents')).toBeNull();
		expect(match('show me the busy agents')).toBeNull();
	});

	it.each([
		['show me the next unread message', 'next'],
		['show me the first unread', 'next'],
		['read my unread messages', 'next'],
		['open the previous unread tab', 'previous'],
	])('reads %s as the %s unread walk', (utterance, direction) => {
		expect(match(utterance)).toEqual(nav({ action: 'unread', direction }));
	});
});

describe('matchOperatorCommand: tabs, terminals, and browsers', () => {
	it.each([
		['new tab', 'ai'],
		['open a new chat', 'ai'],
		['create a new conversation', 'ai'],
		['new terminal', 'terminal'],
		['open a terminal', 'terminal'],
		['start a new shell', 'terminal'],
		['open the browser', 'browser'],
		['open a new browser tab', 'browser'],
		['launch a web browser', 'browser'],
		['Fresh tab.', 'ai'],
		['open a blank terminal', 'terminal'],
	])('reads %s as a new %s tab', (utterance, tab) => {
		expect(match(utterance)).toEqual({ kind: 'open-tab', tab });
	});

	it('leaves a bare "terminal" alone: too thin to act on', () => {
		expect(match('terminal')).toBeNull();
	});

	it.each([
		'close tab',
		'close this tab',
		'close the current tab',
		'Close the browser tab.',
		'Kill this tab.',
	])('reads %s as closing the tab in front', (utterance) => {
		expect(match(utterance)).toEqual({ kind: 'close-tab' });
	});

	it('opens an address said or written, after agent and tab names', () => {
		expect(match('open github.com')).toEqual({
			kind: 'open-tab',
			tab: 'browser',
			url: 'https://github.com',
		});
		expect(match('open github dot com in a new tab')).toMatchObject({
			kind: 'open-tab',
			url: 'https://github.com',
		});
	});

	it('points the browser tab in front at an address said with a going verb', () => {
		expect(match('go to github dot com')).toEqual({
			kind: 'browse',
			address: 'https://github.com',
		});
		expect(match('browse to docs.github.com/en')).toEqual({
			kind: 'browse',
			address: 'https://docs.github.com/en',
		});
		// "In a new tab" overrides the verb: the page in front stays.
		expect(match('go to github.com in a new tab')).toMatchObject({ kind: 'open-tab' });
	});

	it('does not read a name as an address', () => {
		expect(match('go to backend')).toEqual({ kind: 'go-to', sessionId: 'a-backend' });
		expect(match('open the release notes')).toBeNull();
	});

	it('leaves a compound request with a tab in it to the Brain', () => {
		expect(match('open a new tab and ask it to run the tests')).toBeNull();
	});
});

describe('matchOperatorCommand: terminal input', () => {
	it('runs a command with Enter, and types one without it, keeping its flags', () => {
		expect(match('run ls -la in the terminal')).toEqual({
			kind: 'terminal-input',
			text: 'ls -la',
			submit: true,
		});
		expect(match('Type git status --short into the terminal.')).toEqual({
			kind: 'terminal-input',
			text: 'git status --short',
			submit: false,
		});
		expect(match('please execute npm test in my shell')).toMatchObject({ submit: true });
	});

	it('leaves a description of work to the Brain: it is a request, not a command', () => {
		expect(match('run the tests in the terminal')).toBeNull();
		expect(match('run all of it in the terminal')).toBeNull();
	});

	it('needs no place when the line starts with a program that only runs in a shell', () => {
		expect(match('Run npm test.')).toEqual({
			kind: 'terminal-input',
			text: 'npm test',
			submit: true,
		});
		expect(match('Type git status.')).toEqual({
			kind: 'terminal-input',
			text: 'git status',
			submit: false,
		});
	});

	it.each([
		// Prose after the program: a sentence about it, for an agent.
		'run git bisect to find the regression',
		// "type" and "make" are English before they are commands.
		'type check the repo',
		'type make sure it builds',
		// A long line with no place is more likely dictation than a command.
		'run npm install lodash express react',
	])('leaves %s to the Brain', (utterance) => {
		expect(match(utterance)).toBeNull();
	});
});

describe('spokenAddress', () => {
	it.each([
		['open runmaestro.ai', 'https://runmaestro.ai'],
		['open run maestro dot ai', 'https://runmaestro.ai'],
		['go to github com', 'https://github.com'],
		['visit the site news dot ycombinator dot com', 'https://news.ycombinator.com'],
	])('reads %s as %s', (utterance, url) => {
		expect(spokenAddress(utterance)).toBe(url);
	});

	it('is null without a known ending or a browse verb', () => {
		expect(spokenAddress('open backend')).toBeNull();
		expect(spokenAddress('github.com')).toBeNull();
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
	});
});

describe('Operator lines', () => {
	it('names who is working in a sentence', () => {
		expect(operatorWorkingLine([])).toBe('Nobody is working.');
		expect(operatorWorkingLine(['Backend'])).toBe('Backend is working.');
		expect(operatorWorkingLine(['Backend', 'Docs', 'Web'])).toBe(
			'Backend, Docs and Web are working.'
		);
	});

	it('names which unread filters are on', () => {
		expect(operatorUnreadFilterLine({ agents: true, tabs: true })).toBe('Unread only.');
		expect(operatorUnreadFilterLine({ agents: true, tabs: false })).toBe('Unread agents only.');
		expect(operatorUnreadFilterLine({ agents: false, tabs: true })).toBe('Unread tabs only.');
		expect(operatorUnreadFilterLine({ agents: false, tabs: false })).toBe('Showing everything.');
	});
});

describe('matchTerminalRunAnswer', () => {
	it('reads a yes, a no, or no answer at all', () => {
		for (const yes of ['Yes.', 'yeah', 'Go ahead!', 'run it', 'Yes please', 'press enter']) {
			expect(matchTerminalRunAnswer(yes)).toBe('run');
		}
		for (const no of ['No', "don't", 'never mind', 'Cancel.', 'leave it']) {
			expect(matchTerminalRunAnswer(no)).toBe('cancel');
		}
		// A sentence that merely contains "yes" is not an answer to the question.
		for (const other of ['yes and then open settings', 'next unread', '']) {
			expect(matchTerminalRunAnswer(other)).toBeNull();
		}
	});
});

describe('Operator typing', () => {
	it('keeps typed content out of agent chat', () => {
		expect(matchOperatorCommand('type Review this change into the current input', ROSTER)).toEqual({
			kind: 'composer-input',
			text: 'Review this change',
		});
		expect(matchOperatorCommand('Review this change', ROSTER)).toBeNull();
	});

	it('types "dictate <text>" as said, punctuation and casing kept, without submitting', () => {
		expect(matchDictation('Dictate Hello, world. How are you?')).toEqual({
			kind: 'composer-input',
			text: 'Hello, world. How are you?',
			dictated: true,
		});
		expect(matchDictation('OK, dictate: ship it on Friday!')).toEqual({
			kind: 'composer-input',
			text: 'ship it on Friday!',
			dictated: true,
		});
		expect(matchOperatorCommand('dictate the release notes', ROSTER)).toEqual({
			kind: 'composer-input',
			text: 'the release notes',
			dictated: true,
		});
	});

	it('submits "dictate <text> and send it"', () => {
		expect(matchDictation('Dictate looks good to me, and send it.')).toEqual({
			kind: 'composer-input',
			text: 'looks good to me',
			submit: true,
			dictated: true,
		});
		expect(matchDictation('dictate LGTM and send it')).toEqual({
			kind: 'composer-input',
			text: 'LGTM',
			submit: true,
			dictated: true,
		});
	});

	it.each([
		['Type auth bug here.', 'auth bug'],
		['type auth bug in the box', 'auth bug'],
		['Type auth bug into the field.', 'auth bug'],
		['type auth bug into the input', 'auth bug'],
		['enter auth bug in the search box', 'auth bug'],
		['Please type fix: the header, into the current input.', 'fix: the header'],
		['write Review this change into the message box', 'Review this change'],
	])('types "%s" without submitting', (line, text) => {
		expect(matchDictation(line)).toEqual({ kind: 'composer-input', text });
	});

	it.each([
		// A bare "type" or "write" is a request for an agent.
		'type check the repo',
		'write a test',
		'type the user id as a string, not a number',
		'write a function that dictates the order',
		// "write" needs the composer named; a box by place takes only "type".
		'write the validation in the field',
		'write the check here',
		// "type" and "enter" as the first word of a name: the sentence is about it.
		'Type errors show up here.',
		'Enter key does nothing in the search box.',
		'type checking is slow in the box',
		// "Dictate" alone arms dictation mode; "dictated" is a word in a sentence.
		'dictate',
		'Dictate.',
		'dictated the terms to the vendor',
		'dictate, and send it',
	])('leaves "%s" alone', (line) => {
		expect(matchDictation(line)).toBeNull();
	});
});
