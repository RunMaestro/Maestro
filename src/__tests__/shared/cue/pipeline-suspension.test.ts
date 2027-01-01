import { describe, it, expect } from 'vitest';
import type { CueGraphSession, CueSubscription } from '../../../shared/cue/contracts';
import {
	compareNewestPipelineFirst,
	graphInvolvement,
	pipelineRunState,
	resolvePipelineOwners,
	selectCuePipelines,
	summarizePipelineSuspension,
	type CuePipelineSuspension,
} from '../../../shared/cue/pipeline-suspension';

function sub(name: string, extra: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name,
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'p',
		interval_minutes: 5,
		...extra,
	} as CueSubscription;
}

function session(
	sessionId: string,
	sessionName: string,
	subscriptions: CueSubscription[]
): CueGraphSession {
	return { sessionId, sessionName, toolType: 'claude-code', subscriptions };
}

describe('resolvePipelineOwners', () => {
	it('files a pipeline under the agent declaring most of its subscriptions', () => {
		const owners = resolvePipelineOwners([
			session('a', 'Alpha', [sub('x-1', { pipeline_name: 'X' })]),
			session('b', 'Bravo', [
				sub('x-2', { pipeline_name: 'X' }),
				sub('x-3', { pipeline_name: 'X' }),
			]),
		]);
		expect(owners.get('X')).toEqual({ sessionId: 'b', sessionName: 'Bravo' });
	});

	it('breaks a tie toward the agent that runs the pipeline, not a fan-out owner', () => {
		// "Alpha" declares a fan-out to Zulu; both list the one subscription.
		const fanOut = sub('fan', { pipeline_name: 'F', fan_out: ['Zulu'] });
		const graph = [session('a', 'Alpha', [fanOut]), session('z', 'Zulu', [fanOut])];
		expect(resolvePipelineOwners(graph).get('F')).toEqual({ sessionId: 'z', sessionName: 'Zulu' });
	});

	it('breaks a full tie alphabetically', () => {
		const graph = [
			session('m', 'Mike', [sub('t-1', { pipeline_name: 'T' })]),
			session('c', 'Charlie', [sub('t-2', { pipeline_name: 'T' })]),
		];
		expect(resolvePipelineOwners(graph).get('T')?.sessionName).toBe('Charlie');
	});

	it('takes a caller-supplied involvement test', () => {
		const graph = [
			session('c', 'Charlie', [sub('t-1', { pipeline_name: 'T' })]),
			session('m', 'Mike', [sub('t-2', { pipeline_name: 'T' })]),
		];
		const owners = resolvePipelineOwners(graph, (_name, sessionId) => sessionId === 'm');
		expect(owners.get('T')?.sessionId).toBe('m');
	});

	it('groups a legacy subscription by its name suffix', () => {
		const owners = resolvePipelineOwners([
			session('a', 'Alpha', [sub('Legacy'), sub('Legacy-chain-1')]),
		]);
		expect(Array.from(owners.keys())).toEqual(['Legacy']);
	});
});

describe('graphInvolvement', () => {
	it('counts an agent that runs a subscription, or is a fan-out target', () => {
		const involved = graphInvolvement([
			session('a', 'Alpha', [sub('fan', { pipeline_name: 'F', fan_out: ['Zulu'] })]),
			session('z', 'Zulu', [sub('fan', { pipeline_name: 'F', fan_out: ['Zulu'] })]),
			session('d', 'Delta', [sub('own', { pipeline_name: 'O' })]),
		]);
		expect(involved('F', 'a')).toBe(false);
		expect(involved('F', 'z')).toBe(true);
		expect(involved('O', 'd')).toBe(true);
	});
});

describe('pipelineRunState', () => {
	it('names the three states', () => {
		expect(pipelineRunState(3, 3)).toBe('active');
		expect(pipelineRunState(0, 3)).toBe('suspended');
		expect(pipelineRunState(1, 3)).toBe('partial');
		expect(pipelineRunState(0, 0)).toBe('active');
	});
});

describe('summarizePipelineSuspension', () => {
	const fanOut = sub('fan', { pipeline_name: 'F', fan_out: ['Zulu'], enabled: false });
	const graph = [
		session('a', 'Alpha', [
			sub('x-1', { pipeline_name: 'X' }),
			sub('x-2', { pipeline_name: 'X', enabled: false }),
			fanOut,
		]),
		session('z', 'Zulu', [fanOut]),
	];

	it('reports owner, group, and on/off counts, counting a shared member once', () => {
		const summary = summarizePipelineSuspension(
			graph,
			[{ id: 'a', groupId: 'g1' }, { id: 'z' }],
			[{ id: 'g1', name: 'Ops' }]
		);
		expect(summary).toEqual([
			{
				name: 'F',
				ownerId: 'z',
				ownerName: 'Zulu',
				groupId: null,
				groupName: null,
				subscriptionCount: 1,
				enabledCount: 0,
				state: 'suspended',
				firstSeenAt: null,
			},
			{
				name: 'X',
				ownerId: 'a',
				ownerName: 'Alpha',
				groupId: 'g1',
				groupName: 'Ops',
				subscriptionCount: 2,
				enabledCount: 1,
				state: 'partial',
				firstSeenAt: null,
			},
		]);
	});

	it('takes the first-seen date from any agent that reports one', () => {
		const dated = [graph[0], { ...graph[1], pipelineFirstSeenAt: { F: 500 } }];
		const byName = new Map(
			summarizePipelineSuspension(dated, [], []).map((p) => [p.name, p.firstSeenAt])
		);
		expect(byName.get('F')).toBe(500);
		expect(byName.get('X')).toBeNull();
	});
});

describe('compareNewestPipelineFirst', () => {
	it('puts undated pipelines first, then newest, and breaks a tie by name without its emoji', () => {
		const list = [
			{ name: '🚀 Zulu', firstSeenAt: 1_000 },
			{ name: 'Alpha', firstSeenAt: 1_000 },
			{ name: 'Recent', firstSeenAt: 2_000 },
			{ name: 'Undated', firstSeenAt: null },
		];
		expect(list.sort(compareNewestPipelineFirst).map((p) => p.name)).toEqual([
			'Undated',
			'Recent',
			'Alpha',
			'🚀 Zulu',
		]);
	});
});

describe('selectCuePipelines', () => {
	const entry = (
		name: string,
		ownerId: string | null,
		groupId: string | null
	): CuePipelineSuspension => ({
		name,
		ownerId,
		ownerName: ownerId,
		groupId,
		groupName: groupId,
		subscriptionCount: 1,
		enabledCount: 1,
		state: 'active',
		firstSeenAt: null,
	});
	const all = [
		entry('Bench Lab', 'bench', 'sans'),
		entry('NorseStar X', 'sec590', 'sans'),
		entry('Tasks', 'pedsidian', 'obsidian'),
		entry('tasks', 'other', null),
	];

	it('selects by exact name, then by a unique case-insensitive name', () => {
		expect(
			selectCuePipelines(all, { pipelines: ['bench lab'] }).selected.map((p) => p.name)
		).toEqual(['Bench Lab']);
		expect(selectCuePipelines(all, { pipelines: ['Tasks'] }).selected.map((p) => p.name)).toEqual([
			'Tasks',
		]);
	});

	it('reports a name that matches nothing, or several pipelines loosely', () => {
		expect(selectCuePipelines(all, { pipelines: ['TASKS', 'nope'] }).unmatched).toEqual([
			'TASKS',
			'nope',
		]);
	});

	it('selects every pipeline an agent or a group owns, each once', () => {
		const byGroup = selectCuePipelines(all, { groupId: 'sans', agentId: 'bench' });
		expect(byGroup.selected.map((p) => p.name)).toEqual(['Bench Lab', 'NorseStar X']);
		expect(byGroup.unmatched).toEqual([]);
		expect(selectCuePipelines(all, { agentId: 'pedsidian' }).selected.map((p) => p.name)).toEqual([
			'Tasks',
		]);
	});

	it('selects nothing for an empty selector', () => {
		expect(selectCuePipelines(all, {})).toEqual({ selected: [], unmatched: [] });
	});
});
