/**
 * One spoken request for many agents. Two things are pinned here, because each
 * failure would act on agents the user did not mean: a sentence whose agents are
 * not fully understood is no fleet request, and the agents found are exactly the
 * ones the audience describes.
 */

import { describe, expect, it } from 'vitest';
import {
	agentAudienceKey,
	briefFleetRequest,
	fleetResultLine,
	matchFleetRequest,
	MAX_FLEET_AGENTS,
	type AgentAudience,
} from '../../shared/acappella/fleet-request';
import type { OverviewAgent, WorkspaceOverview } from '../../shared/workspaceOverview';

const agent = (name: string, over: Partial<OverviewAgent> = {}): OverviewAgent => ({
	id: `a-${name.toLowerCase()}`,
	name,
	state: 'idle',
	queued: 0,
	tabs: [],
	snoozed: [],
	...over,
});

const workspace = (agents: OverviewAgent[], groups: string[] = []): WorkspaceOverview => ({
	activeAgentId: null,
	agents,
	groups,
	groupChats: [],
});

describe('matchFleetRequest', () => {
	it.each([
		// The two ways the request that started this was said.
		[
			'For each agent that has work trees, I would like you to ask the primary agent to clean up any work trees that it is done with.',
			'worktrees',
			'Clean up any work trees that it is done with.',
		],
		[
			'Go to every agent that has work trees and ask the agent to clean up any finished work trees.',
			'worktrees',
			'Clean up any finished work trees.',
		],
		[
			'Ask every idle agent to run the tests, and then commit.',
			'idle',
			'Run the tests, and then commit.',
		],
		[
			'Tell all agents in the Substrate group that we are freezing the release.',
			'all@substrate',
			'We are freezing the release.',
		],
		['Tell everyone to commit their work.', 'all', 'Commit their work.'],
		[
			'I want every agent with unread tabs to summarize where it stands.',
			'unread',
			'Summarize where it stands.',
		],
		[
			'Ask all of the agents that are on auto run what they are doing.',
			'auto-run',
			'What they are doing.',
		],
		[
			'Go through every agent with worktrees and ask each one to merge main.',
			'worktrees',
			'Merge main.',
		],
	])('reads %s', (utterance, audience, prompt) => {
		const request = matchFleetRequest(utterance);
		expect(request && agentAudienceKey(request.audience)).toBe(audience);
		expect(request?.prompt).toBe(prompt);
	});

	it.each([
		// Agents narrowed by something it cannot read: never widened to all of them.
		'Ask every agent that has no worktrees to make one.',
		"Tell all agents that aren't busy to run the tests.",
		'Ask all agents except Backend to commit.',
		'Ask every agent on Codex to update.',
		'Ask all agents and groups to report.',
		// Somebody else is asked, or nobody is.
		'Ask Backend to list all agents.',
		'For every agent, ask Backend about it.',
		'Fix the bug where all agents show as idle.',
		'Have all agents finished?',
		// Only means something to a turn already running, and these start new ones.
		'Tell all agents to stop.',
		// Not finished yet.
		'Ask every idle agent to',
	])('leaves %s alone', (utterance) => {
		expect(matchFleetRequest(utterance)).toBeNull();
	});
});

describe('briefFleetRequest', () => {
	const names = (audience: AgentAudience, overview: WorkspaceOverview) => {
		const briefing = briefFleetRequest(audience, overview);
		return briefing.kind === 'ask'
			? briefing.members.map((member) => member.name)
			: briefing.spoken;
	};
	const overview = workspace(
		[
			agent('Maestro', { worktrees: 6 }),
			agent('Relay', { state: 'working', group: '💻 Substrate' }),
			agent('Archive', { worktrees: 2, group: 'Old', parked: true }),
		],
		['💻 Substrate', 'Old']
	);

	it('names the agents and asks for a yes', () => {
		expect(briefFleetRequest({ state: 'worktrees' }, overview)).toEqual({
			kind: 'ask',
			members: [{ id: 'a-maestro', name: 'Maestro' }],
			question: '1 agent with worktrees: Maestro. Say yes to ask them.',
		});
	});

	it('leaves a parked agent out unless its group is named', () => {
		expect(names({}, overview)).toEqual(['Maestro', 'Relay']);
		expect(names({ group: 'old' }, overview)).toEqual(['Archive']);
	});

	it('finds a group by a name the recogniser got nearly right, and refuses one that is not there', () => {
		expect(names({ group: 'sub strate' }, overview)).toEqual(['Relay']);
		expect(names({ group: 'clients' }, overview)).toBe('There is no group called clients.');
	});

	it('refuses an audience of none, and one too large to say yes to', () => {
		expect(names({ state: 'error' }, overview)).toBe('No agents with an error.');
		const crowd = Array.from({ length: MAX_FLEET_AGENTS + 1 }, (_, index) => agent(`N${index}`));
		expect(names({}, workspace(crowd))).toContain(`at most ${MAX_FLEET_AGENTS} at once`);
	});
});

describe('fleetResultLine', () => {
	it('says who has the request and names who does not', () => {
		expect(fleetResultLine([{ name: 'A' }, { name: 'B' }])).toBe('Asked 2 agents.');
		expect(fleetResultLine([{ name: 'A' }, { name: 'B', error: 'gone' }])).toBe(
			'Asked 1 agent. I got no answer from B.'
		);
		expect(fleetResultLine([{ name: 'B', error: 'gone' }])).toBe('I got no answer from B.');
	});
});
