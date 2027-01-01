/**
 * @file watch.test.ts
 * @description Agents as the unit of watching: picking them, and saying
 * truthfully whether they are being watched.
 */

import { describe, expect, it } from 'vitest';
import {
	pickableAgents,
	watchRefusal,
	deriveWatchOverview,
	isAgentSelected,
	setGroupJoins,
	setMembers,
	toggleAgent,
} from '../../../../renderer/components/PianolaDashboard/watch';
import type { PianolaSupervisorState } from '../../../../renderer/components/PianolaDashboard/usePianolaSupervisor';
import type { PianolaAgentGroupSelection } from '../../../../shared/pianola/pianola-scope';
import type { PianolaSupervisedTarget } from '../../../../shared/pianola/storage';
import { session } from './fixtures';

const selection = (over: Partial<PianolaAgentGroupSelection> = {}): PianolaAgentGroupSelection => ({
	label: 'Watched agents',
	mode: 'agents-and-groups',
	agentIds: [],
	groupIds: [],
	excludedAgentIds: [],
	...over,
});

describe('choosing agents', () => {
	const loose = session({ id: 'loose' });
	const member = session({ id: 'member', groupId: 'shop' });
	const sibling = session({ id: 'sibling', groupId: 'shop' });

	it('offers top-level agents, with or without a chat, but never Pianola or a worktree', () => {
		const agents = pickableAgents([
			loose,
			member,
			session({ id: 'pianola', isPianola: true }),
			session({ id: 'worktree', parentSessionId: 'loose' }),
		]);
		expect(agents.map((agent) => agent.id)).toEqual(['loose', 'member']);
	});

	it('takes one agent out of a chosen group and puts it back without a second route', () => {
		const group = selection({ groupIds: ['shop'] });
		const without = toggleAgent(group, member);
		expect(isAgentSelected(without, member)).toBe(false);
		expect(isAgentSelected(without, sibling)).toBe(true);
		expect(toggleAgent(without, member)).toEqual(group);
	});

	it('ticks the agents a group has today without signing up the ones added later', () => {
		const start = selection({ agentIds: ['member', 'loose'] });
		const all = setMembers(start, [member, sibling], true);
		expect(all.groupIds).toEqual([]);
		expect([member, sibling].every((agent) => isAgentSelected(all, agent))).toBe(true);
		expect(setMembers(all, [member, sibling], false).agentIds).toEqual(['loose']);
	});

	it('changes who joins later without changing who is ticked now', () => {
		const start = selection({ agentIds: ['member'] });
		const added = session({ id: 'added', groupId: 'shop' });
		const ticks = (chosen: PianolaAgentGroupSelection) =>
			[member, sibling].map((agent) => isAgentSelected(chosen, agent));
		const joins = setGroupJoins(start, 'shop', [member, sibling], true);
		expect(ticks(joins)).toEqual([true, false]);
		expect(isAgentSelected(joins, added)).toBe(true);
		const closed = setGroupJoins(joins, 'shop', [member, sibling], false);
		expect(ticks(closed)).toEqual([true, false]);
		expect(isAgentSelected(closed, added)).toBe(false);
	});

	it('covers an agent created after "watch new agents" was turned on, and can leave it out', () => {
		const future = selection({ futureLocalAgents: true, futureAgentBaselineIds: ['loose'] });
		const created = session({ id: 'created' });
		expect(isAgentSelected(future, loose)).toBe(false);
		expect(isAgentSelected(future, created)).toBe(true);
		expect(toggleAgent(future, created).excludedAgentIds).toEqual(['created']);
	});
});

describe('deriveWatchOverview', () => {
	const target: PianolaSupervisedTarget = {
		id: 'scope',
		kind: 'watch-scope',
		enabled: true,
		createdAt: 0,
		managerAgentId: 'pianola',
		selection: selection({ agentIds: ['a', 'b'] }),
	};
	const tab = (agentId: string, over: object = {}) => ({
		agentId,
		tabId: `tab-${agentId}`,
		status: 'covered',
		reason: '',
		...over,
	});
	const overview = (
		coverage: object | undefined,
		health: object | undefined = { state: 'running' },
		over: Partial<PianolaSupervisedTarget> = {}
	) =>
		deriveWatchOverview([session({ id: 'a' }), session({ id: 'b', state: 'busy' })], {
			targets: [{ ...target, ...over }],
			health: health ? [{ id: 'scope', ...health }] : [],
			checkpoints: coverage ? [{ scopeId: 'scope', checkpoint: null, coverage }] : [],
			watched: [],
		} as unknown as PianolaSupervisorState);

	it('is on when the host covers it, with each agent in its live state', () => {
		const result = overview({ status: 'covered', tabs: [tab('a'), tab('b')] });
		expect(result).toMatchObject({ agentCount: 2, watchedCount: 2, lists: [{ health: 'on' }] });
		expect(result.lists[0].agents.map((agent) => agent.state)).toEqual(['idle', 'working']);
	});

	it('shows a chat that waits for its first turn as idle, not as a problem', () => {
		const waiting = {
			status: 'blocked',
			error: 'Transcript cursor unavailable',
			awaitingTurn: true,
		};
		const result = overview({ status: 'blocked', tabs: [tab('a', waiting)] });
		expect(result.lists[0].health).toBe('on');
		expect(result.lists[0].agents[0]).toMatchObject({ state: 'idle', watched: true });
	});

	it.each([
		['the worker gave up', undefined, { state: 'failed', lastError: 'boom' }, 'stopped'],
		['the worker is restarting', undefined, { state: 'backing-off' }, 'restarting'],
		[
			'no look around for minutes',
			{ status: 'stale', ageMs: 600_000, tabs: [] },
			undefined,
			'stopped',
		],
		['it was just saved', { status: 'stale', ageMs: null, tabs: [] }, undefined, 'starting'],
	] as const)('does not claim to be on when %s', (_why, coverage, health, status) => {
		const result = overview(coverage, health);
		expect(result.lists[0].health).toBe(status);
		// What the agent does is still true. That somebody watches it is not.
		expect(result.lists[0].agents).toMatchObject([
			{ state: 'idle', watched: false },
			{ state: 'working', watched: false },
		]);
	});

	it('is paused, not off, when its only list is paused', () => {
		const result = overview(undefined, undefined, { enabled: false });
		expect(result).toMatchObject({ agentCount: 2, watchedCount: 0, lists: [{ health: 'paused' }] });
		expect(result.lists[0].agents[1]).toMatchObject({ state: 'working', watched: false });
	});
});

it('allows SSH and hosted agents to be watched alongside local agents', () => {
	const sshAgent = session({
		id: 'ssh-agent',
		sessionSshRemoteConfig: { enabled: true, remoteId: 'studio-mac' },
	});
	const hostedAgent = session({
		id: 'hosted-agent',
		liftedTo: { peer: 'studio-mac', agentId: 'remote-1', at: 1000 },
	});
	const unknownRemote = session({
		id: 'unknown-remote',
		sessionSshRemoteConfig: { enabled: true, remoteId: null },
	});
	const near = session({ id: 'near' });
	expect(pickableAgents([sshAgent, hostedAgent, near]).map(({ id }) => id)).toEqual([
		'ssh-agent',
		'hosted-agent',
		'near',
	]);
	expect(watchRefusal(sshAgent)).toBeNull();
	expect(watchRefusal(hostedAgent)).toBeNull();
	expect(watchRefusal(near)).toBeNull();
	expect(watchRefusal(unknownRemote)).toContain('another host');
});
