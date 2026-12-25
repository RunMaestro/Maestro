/**
 * @file watch.test.ts
 * @description Agents as the unit of watching: picking them, and saying
 * truthfully whether they are being watched.
 */

import { describe, expect, it } from 'vitest';
import {
	deriveWatchOverview,
	isAgentSelected,
	pickableAgents,
	toggleAgent,
	toggleGroup,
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

	it('choosing a group replaces its individual ticks, and releasing it leaves nobody behind', () => {
		const chosen = toggleGroup(
			selection({ agentIds: ['member', 'loose'], excludedAgentIds: ['sibling'] }),
			'shop',
			[member, sibling]
		);
		expect(chosen).toMatchObject({ agentIds: ['loose'], groupIds: ['shop'], excludedAgentIds: [] });
		expect(toggleGroup(chosen, 'shop', [member, sibling])).toMatchObject({
			agentIds: ['loose'],
			groupIds: [],
		});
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
		expect(result).toMatchObject({ status: 'on', agentCount: 2 });
		expect(result.lists[0].agents.map((agent) => agent.state)).toEqual(['idle', 'working']);
	});

	it('shows a chat that waits for its first turn as idle, not as a problem', () => {
		const waiting = {
			status: 'blocked',
			error: 'Transcript cursor unavailable',
			awaitingTurn: true,
		};
		const result = overview({ status: 'blocked', tabs: [tab('a', waiting)] });
		expect(result.status).toBe('on');
		expect(result.lists[0].agents[0].state).toBe('idle');
	});

	it.each([
		['the worker gave up', undefined, { state: 'failed', lastError: 'boom' }, 'problem'],
		['the worker is restarting', undefined, { state: 'backing-off' }, 'problem'],
		[
			'no look around for minutes',
			{ status: 'stale', ageMs: 600_000, tabs: [] },
			undefined,
			'problem',
		],
		['it was just saved', { status: 'stale', ageMs: null, tabs: [] }, undefined, 'starting'],
	] as const)('does not claim to be on when %s', (_why, coverage, health, status) => {
		const result = overview(coverage, health);
		expect(result.status).toBe(status);
		// Nor may an agent look fine while nobody is watching it.
		if (health) expect(result.lists[0].agents[0].state).toBe('unwatched');
	});

	it('is paused, not off, when its only list is paused', () => {
		const result = overview(undefined, undefined, { enabled: false });
		expect(result).toMatchObject({ status: 'paused', agentCount: 0 });
		expect(result.lists[0].agents).toHaveLength(2);
	});
});
