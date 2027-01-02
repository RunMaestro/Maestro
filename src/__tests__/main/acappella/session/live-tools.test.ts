/**
 * @file live-tools.test.ts
 *
 * What the live model may ask for. The two locks of ADR-003: a mode offers only
 * its own tools, and every call is checked in code against the mode, the live
 * roster and the user's own words.
 */

import { describe, expect, it } from 'vitest';

import {
	asksAbout,
	asksToOperate,
	checkLiveCall,
	describeLiveContext,
	isToolJunk,
	liveToolsFor,
	toolsAfterReading,
	type LiveCallContext,
} from '../../../../main/acappella/session/live-tools';
import type { RosterAgent, VoiceScope } from '../../../../shared/acappella/protocol';

const CONDUCTOR: VoiceScope = { kind: 'conductor' };
const AGENT: VoiceScope = { kind: 'agent', sessionId: 'be' };
const TAB: VoiceScope = { kind: 'agent', sessionId: 'be', tabId: 'auth' };

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'be',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/secret/path',
		recentWork: 'Rotated the signing key',
		tabs: [
			{ id: 'auth', name: 'Auth', lastActiveAt: 1 },
			{ id: 'jobs', name: 'Jobs', lastActiveAt: 1 },
		],
	},
	{
		sessionId: 'docs',
		name: 'Docs',
		agentType: 'codex',
		cwd: '/docs',
		tabs: [{ id: 'guide', name: 'Guide', lastActiveAt: 1 }],
	},
] as RosterAgent[];

function check(
	name: string,
	args: Record<string, unknown> | string,
	overrides: Partial<LiveCallContext> = {}
) {
	const scope = overrides.scope ?? CONDUCTOR;
	return checkLiveCall(
		{ callId: 'c', name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
		{
			scope,
			roster: ROSTER,
			front: { agentSessionId: 'be', tabId: 'auth' },
			utterance: '',
			agreed: null,
			offered: liveToolsFor(scope),
			...overrides,
		}
	);
}

const names = (scope: VoiceScope) => liveToolsFor(scope).map((tool) => tool.name);

describe('the tools of a mode', () => {
	it('gives Conductor all of them, Agent only the send, and every other mode none', () => {
		expect(names(CONDUCTOR)).toEqual(['send_to_agent', 'read_tab', 'list_working', 'use_maestro']);
		expect(names(AGENT)).toEqual(['send_to_agent']);
		expect(names(TAB)).toEqual([]);
		expect(names({ kind: 'document', sessionId: 'be', path: '/a.md' })).toEqual([]);
	});

	it('gives Agent mode no way to name an agent', () => {
		expect(JSON.stringify(liveToolsFor(AGENT))).not.toContain('agent_id');
	});

	it('leaves nothing that acts once a tab was read', () => {
		expect(toolsAfterReading(liveToolsFor(CONDUCTOR)).map((tool) => tool.name)).toEqual([
			'read_tab',
		]);
	});
});

describe('a send', () => {
	it('reaches an existing tab, a new one or the current one of a running agent', () => {
		expect(
			check('send_to_agent', { agent_id: 'be', tab: 'existing', tab_id: 'jobs', request: 'Go' })
		).toMatchObject({
			kind: 'send',
			decision: { target: { sessionId: 'be' }, tabAction: 'recall', tabId: 'jobs', prompt: 'Go' },
		});
		expect(
			check('send_to_agent', { agent_id: 'docs', tab: 'new', new_tab_name: 'FAQ', request: 'Go' })
		).toMatchObject({ kind: 'send', decision: { tabAction: 'new', tabName: 'FAQ' } });
		expect(
			check('send_to_agent', { agent_id: 'docs', tab: 'current', request: 'Go' })
		).toMatchObject({ kind: 'send', decision: { tabAction: 'current' } });
	});

	it.each([
		[
			'an agent that is not running',
			{ agent_id: 'gone', tab: 'current', request: 'Go' },
			/Backend \[be\]/,
		],
		[
			'a tab of another agent',
			{ agent_id: 'be', tab: 'existing', tab_id: 'guide', request: 'Go' },
			/Auth \[auth\]/,
		],
		['no tab id', { agent_id: 'be', tab: 'existing', request: 'Go' }, /no tab with that id/],
		['no agent', { tab: 'current', request: 'Go' }, /No agent has that id/],
		['an empty request', { agent_id: 'be', tab: 'current', request: ' ' }, /empty/],
	])('is refused with a reason for %s', (_what, args, reason) => {
		expect(check('send_to_agent', args)).toMatchObject({
			kind: 'refused',
			reason: expect.stringMatching(reason),
		});
	});

	it('is refused for a tab closed since the turn began', () => {
		const closed = [{ ...ROSTER[0], tabs: [ROSTER[0].tabs[0]] }];
		expect(
			check(
				'send_to_agent',
				{ agent_id: 'be', tab: 'existing', tab_id: 'jobs', request: 'Go' },
				{ roster: closed }
			).kind
		).toBe('refused');
	});

	it('goes to the bound agent in Agent mode, and never to another one it names', () => {
		const args = { tab: 'existing', tab_id: 'jobs', request: 'Go' };
		expect(check('send_to_agent', args, { scope: AGENT })).toMatchObject({
			kind: 'send',
			decision: { target: { sessionId: 'be' }, tabId: 'jobs' },
		});
		const elsewhere = check(
			'send_to_agent',
			{ agent_id: 'docs', tab: 'current', request: 'Go' },
			{ scope: AGENT }
		);
		expect(elsewhere.kind).toBe('refused');
		expect(JSON.stringify(elsewhere)).not.toContain('Docs');
	});

	it('is refused in Tab mode even when the model calls it', () => {
		const args = { agent_id: 'be', tab: 'current', request: 'Go' };
		expect(check('send_to_agent', args, { scope: TAB }).kind).toBe('refused');
		// The second lock alone, as if the first had let the tool through.
		expect(
			check('send_to_agent', args, { scope: TAB, offered: liveToolsFor(CONDUCTOR) }).kind
		).toBe('refused');
	});
});

describe('a call the model got wrong', () => {
	it('is refused, not guessed at', () => {
		expect(check('send_to_agent', '{oops').kind).toBe('refused');
		expect(check('delete_everything', {}).kind).toBe('refused');
		expect(check('use_maestro', { command: '' }).kind).toBe('refused');
		expect(check('read_tab', {}, { scope: AGENT }).kind).toBe('refused');
	});
});

describe('reading a tab', () => {
	it('is allowed when the user named it, by agent or by tab', () => {
		expect(
			check('read_tab', { agent_id: 'docs', tab_id: 'guide' }, { utterance: 'What did Docs say?' })
		).toMatchObject({ kind: 'read', tab: { agentSessionId: 'docs', tabId: 'guide' } });
		expect(
			check('read_tab', { agent_id: 'be', tab_id: 'jobs' }, { utterance: 'How are the jobs doing' })
				.kind
		).toBe('read');
	});

	it('is allowed for the tab in front when the user points at it', () => {
		for (const utterance of ["What's in this tab?", 'What did it say?', 'Is it done?']) {
			expect(check('read_tab', {}, { utterance })).toMatchObject({
				kind: 'read',
				tab: { agentSessionId: 'be', tabId: 'auth' },
			});
		}
	});

	it('is refused when the user did not ask, whatever the model wants', () => {
		for (const utterance of ['Good morning', 'What should I work on today?', 'What did it say?']) {
			expect(check('read_tab', { agent_id: 'docs', tab_id: 'guide' }, { utterance })).toMatchObject(
				{
					kind: 'refused',
					offer: { kind: 'read', tab: { agentSessionId: 'docs', tabId: 'guide' } },
				}
			);
		}
	});

	it('is allowed once the user said yes to that tab, and to no other', () => {
		const agreed = { kind: 'read' as const, tab: { agentSessionId: 'docs', tabId: 'guide' } };
		const utterance = 'yes';
		expect(
			check('read_tab', { agent_id: 'docs', tab_id: 'guide' }, { utterance, agreed }).kind
		).toBe('read');
		expect(check('read_tab', { agent_id: 'be', tab_id: 'jobs' }, { utterance, agreed }).kind).toBe(
			'refused'
		);
	});

	it('does not take a weak word of a name for the name', () => {
		expect(asksAbout('Does the main thing work?', ['Main work agent'], false)).toBe(false);
	});
});

describe('the context the model is given', () => {
	it('holds names and ids, and nothing an agent wrote or where it runs', () => {
		const context = describeLiveContext(CONDUCTOR, ROSTER, { agentSessionId: 'be', tabId: 'auth' });
		expect(context).toContain('Backend [be]');
		expect(context).toContain('tab guide: Guide');
		expect(context).not.toContain('Rotated');
		expect(context).not.toContain('/secret');
	});

	it('names only the bound agent in Agent mode', () => {
		const context = describeLiveContext(AGENT, ROSTER, null);
		expect(context).toContain('Backend');
		expect(context).not.toContain('Docs');
	});
});

describe('operating the window', () => {
	it.each([
		'Go to Backend',
		'Could you open the settings for me',
		'Take me to the Docs agent',
		"Where's the usage dashboard? Show me",
		'Um, switch to the dark theme',
	])('is allowed when the user asks for it: %s', (utterance) => {
		expect(asksToOperate(utterance)).toBe(true);
		expect(check('use_maestro', { command: 'go to Backend' }, { utterance }).kind).toBe('maestro');
	});

	it.each([
		'So has Backend finished those tests already?',
		'Is Docs still working?',
		'Did Backend run the tests?',
		"What's open right now?",
		'How are the agents doing',
		'Thanks, good work today',
	])('is refused on a question or small talk: %s', (utterance) => {
		expect(check('use_maestro', { command: 'go to Backend' }, { utterance })).toMatchObject({
			kind: 'refused',
			reason: expect.stringContaining('list_working'),
			offer: { kind: 'command', command: 'go to Backend' },
		});
	});

	it('runs what the user said yes to, not what the model makes of the yes', () => {
		const agreed = { kind: 'command' as const, command: 'go to Backend' };
		expect(
			check('use_maestro', { command: 'close every tab' }, { utterance: 'yes', agreed })
		).toEqual({ kind: 'maestro', command: 'go to Backend' });
	});
});

describe('a tool call that leaked into the words', () => {
	it.each([
		'functions.send_to_agent \u10db\u10d8\u10dcimized tool call no words.',
		'send_to_agent',
		'{"agent_id": "be"}',
		'Calling list_working now.',
		'\u10db\u10d8\u10dcimized',
	])('is junk: %s', (piece) => {
		expect(isToolJunk(piece)).toBe(true);
	});

	it.each([
		"It's the cobalt branch, isn't it?",
		'\u0633\u0644\u0627\u0645\u060c \u062d\u0627\u0644\u062a \u0686\u0637\u0648\u0631\u0647\u061f',
		'\u0628\u0631\u0646\u0686 cobalt \u0631\u0627 \u0628\u0628\u06cc\u0646.',
		'Caf\u00e9 na\u00efve, 3.5 hours.',
	])('is not junk: %s', (piece) => {
		expect(isToolJunk(piece)).toBe(false);
	});
});
