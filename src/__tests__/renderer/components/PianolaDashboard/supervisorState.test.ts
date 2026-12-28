/**
 * @file supervisorState.test.ts
 * @description The one sentence every surface shows about whether Pianola is on.
 * It may never say "watching" while nobody watches.
 */

import { describe, expect, it } from 'vitest';
import type { StoppedChat } from '../../../../renderer/components/PianolaDashboard/needs';
import {
	deriveSupervisorState,
	needsMark,
} from '../../../../renderer/components/PianolaDashboard/supervisorState';
import { deriveWatchOverview } from '../../../../renderer/components/PianolaDashboard/watch';
import type { PianolaSupervisedTarget } from '../../../../shared/pianola/storage';
import { session } from './fixtures';

interface ListSetup {
	agents: string[];
	enabled?: boolean;
	worker?: object | null;
	coverage?: object;
}

/** The state for a set of lists, read from the same host snapshot the app gets. */
function stateOf(
	lists: ListSetup[],
	over: Partial<Parameters<typeof deriveSupervisorState>[0]> = {}
) {
	const agentIds = lists.flatMap((list) => list.agents);
	const targets = lists.map(
		({ agents, enabled = true }, index) =>
			({
				id: `list-${index}`,
				kind: 'watch-scope',
				enabled,
				createdAt: 0,
				selection: {
					label: 'Watched agents',
					mode: 'agents-and-groups',
					agentIds: agents,
					groupIds: [],
					excludedAgentIds: [],
				},
			}) as PianolaSupervisedTarget
	);
	const covered = (agents: string[]) => ({
		status: 'covered',
		tabs: agents.map((agentId) => ({ agentId, tabId: agentId, status: 'covered' })),
	});
	const overview = deriveWatchOverview(
		agentIds.map((id) => session({ id })),
		{
			targets,
			health: lists.flatMap(({ worker = { state: 'running' } }, index) =>
				worker ? [{ id: `list-${index}`, ...worker }] : []
			),
			checkpoints: lists.map(({ agents, coverage }, index) => ({
				scopeId: `list-${index}`,
				coverage: coverage ?? covered(agents),
			})),
			watched: [],
		} as never
	);
	return deriveSupervisorState({ loaded: true, error: null, overview, ...over });
}

const judge: StoppedChat = {
	agentId: 'pianola',
	tabId: 'tab',
	agentName: 'Pianola',
	provider: 'Claude Code',
	signedOut: true,
	text: '',
	judges: true,
	since: 0,
};

describe('deriveSupervisorState', () => {
	it('follows a watch from start to failure and back without ever overclaiming', () => {
		const agents = ['a', 'b'];
		const states = [
			stateOf([]),
			stateOf([{ agents, worker: null }]),
			stateOf([{ agents }]),
			stateOf([{ agents, worker: { state: 'backing-off' } }]),
			stateOf([{ agents, worker: { state: 'failed', failedAt: 1, lastError: 'exited with 1' } }]),
			stateOf([{ agents }]),
			stateOf([{ agents, enabled: false }]),
		];
		expect(states.map(({ kind }) => kind)).toEqual([
			'none',
			'starting',
			'watching',
			'restarting',
			'stopped',
			'watching',
			'paused',
		]);
		for (const state of states)
			expect(/^Watching/.test(state.headline)).toBe(state.kind === 'watching');
		// Business as usual leaves no mark on the Left Bar; everything else does.
		expect(states.map(needsMark)).toEqual([false, false, false, true, true, false, true]);
		// The system's own words belong behind "Details", not in the headline.
		expect(states[4].detail).not.toContain('exited');
	});

	it('claims nothing before the first read, and nothing after a failed one', () => {
		const lists = [{ agents: ['a'] }];
		expect(stateOf(lists, { loaded: false }).kind).toBe('loading');
		expect(stateOf(lists, { error: 'EISDIR' })).toMatchObject({ kind: 'unknown', tone: 'bad' });
	});

	it('counts only agents it really sees', () => {
		const running = { agents: ['a', 'b'] };
		expect(stateOf([running, { agents: ['c'], enabled: false }])).toMatchObject({
			kind: 'partly',
			tone: 'on',
			headline: 'Watching 2 of 3 agents',
		});
		expect(stateOf([running, { agents: ['c'], worker: { state: 'failed' } }])).toMatchObject({
			kind: 'partly',
			tone: 'warn',
			headline: 'Watching 2 of 3 agents',
		});
		const oneBroken = {
			status: 'blocked',
			tabs: [
				{ agentId: 'a', tabId: 'a', status: 'covered' },
				{ agentId: 'b', tabId: 'b', status: 'blocked', error: 'cursor' },
			],
		};
		expect(stateOf([{ agents: ['a', 'b'], coverage: oneBroken }]).headline).toBe(
			'Watching 1 of 2 agents'
		);
	});

	it('gives one account of where questions go while files are damaged', () => {
		const lists = [{ agents: ['a'], worker: { state: 'backing-off' } }];
		const both = stateOf(lists, { unreadable: ['rules', 'decisions'], judging: true });
		// It cannot come back on its own, and no rule or judge runs meanwhile.
		expect(both).toMatchObject({ kind: 'stopped', headline: 'Not watching' });
		expect(both.detail).toContain('no new question reaches this page');
		expect(both.detail).not.toMatch(/judge|comes? to you/);
		const rules = stateOf([{ agents: ['a'] }], { unreadable: ['rules'] });
		expect(rules).toMatchObject({ tone: 'warn', headline: 'Watching 1 agent, rules are off' });
		expect(rules.detail).toContain('Every question comes to you');
	});

	it('is not green while a watched agent is signed out', () => {
		const agent = { ...judge, agentName: 'Infra scripts', judges: false };
		expect(stateOf([{ agents: ['a', 'b'] }], { signedOut: [agent] })).toMatchObject({
			tone: 'warn',
			headline: 'Watching 2 agents, 1 signed out',
		});
	});

	it('stays amber while the judge is signed out, and says the rules still answer', () => {
		const state = stateOf([{ agents: ['a'] }], { judgeDown: judge });
		expect(state).toMatchObject({ kind: 'signed-out', tone: 'warn' });
		expect(state.detail).toContain('Your rules still answer');
		// Nothing is judged anyway while watching is off, so that is not the news.
		expect(stateOf([{ agents: ['a'], enabled: false }], { judgeDown: judge }).kind).toBe('paused');
	});
});
