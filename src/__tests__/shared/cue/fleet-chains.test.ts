import { describe, expect, it } from 'vitest';
import type { CueSubscription } from '../../../shared/cue/contracts';
import { buildCueFleetChains, type CueFleetChain } from '../../../shared/cue/fleet-chains';
import {
	cueFleetSubscriptionKey,
	type CueFleetAgent,
	type CueFleetObservedEdge,
	type CueFleetSubscription,
} from '../../../shared/cue/fleet-summary';

const AGENTS: CueFleetAgent[] = [
	{ id: 'a', name: 'Alpha' },
	{ id: 'b', name: 'Bravo' },
	{ id: 'c', name: 'Charlie' },
	{ id: 'd', name: 'Delta' },
];

function sub(name: string, extra: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name,
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'p',
		interval_minutes: 30,
		...extra,
	} as CueSubscription;
}

/** A fleet subscription in `pipeline`, owned by and running on `ownerId` unless `runsOn` says otherwise. */
function fs(
	name: string,
	pipeline: string,
	ownerId: string,
	extra: Partial<CueSubscription> = {},
	runsOn: string[] = [ownerId]
): CueFleetSubscription {
	const s = sub(name, { pipeline_name: pipeline, ...extra });
	return {
		key: cueFleetSubscriptionKey(ownerId, s),
		// One shared cue.yaml unless a test says otherwise.
		scope: '/p/shared',
		pipelineName: pipeline,
		ownerId,
		ownerName: AGENTS.find((a) => a.id === ownerId)?.name ?? ownerId,
		runsOn,
		sub: s,
	};
}

function listener(
	name: string,
	pipeline: string,
	ownerId: string,
	sourceSession: string | string[],
	sourceSub?: string | string[]
): CueFleetSubscription {
	return fs(name, pipeline, ownerId, {
		event: 'agent.completed',
		interval_minutes: undefined,
		source_session: sourceSession,
		...(sourceSub !== undefined ? { source_sub: sourceSub } : {}),
	});
}

const edgePairs = (chain: CueFleetChain) =>
	chain.edges.map((e) => [e.from, e.to]).sort((x, y) => x.join().localeCompare(y.join()));

describe('buildCueFleetChains', () => {
	it('returns no chains when nothing triggers anything', () => {
		const result = buildCueFleetChains(
			[fs('digest', 'Nightly Digest', 'a'), fs('sweep', 'Inbox Sweep', 'b')],
			AGENTS
		);
		expect(result).toEqual({ chains: [], chainingPipelines: 0, totalPipelines: 2 });
	});

	it('draws a declared agent.completed edge to the named source_sub', () => {
		const digest = fs('digest', 'Nightly Digest', 'a');
		const other = fs('other', 'Nightly Digest', 'a');
		const follow = listener('follow', 'Inbox Sweep', 'b', 'Alpha', 'digest');
		const { chains } = buildCueFleetChains([digest, other, follow], AGENTS);
		expect(chains).toHaveLength(1);
		const [chain] = chains;
		expect(chain.edges).toEqual([
			{ from: digest.key, to: follow.key, declared: true, observedRuns: 0, inCycle: false },
		]);
		expect(chain.nodes.map((n) => [n.subscriptionName, n.rank])).toEqual([
			['digest', 0],
			['follow', 1],
		]);
		expect(chain.nodes[0]).toMatchObject({
			kind: 'subscription',
			label: 'digest',
			pipelineName: 'Nightly Digest',
			agentNames: ['Alpha'],
			enabled: true,
			inCycle: false,
		});
		expect(chain.hasCycle).toBe(false);
		expect(chain.id).toBe(digest.key);
		expect(chain.pipelineNames).toEqual(['Inbox Sweep', 'Nightly Digest']);
	});

	it('filters upstream by a list of source_sub names', () => {
		const one = fs('one', 'Nightly Digest', 'a');
		const two = fs('two', 'Nightly Digest', 'a');
		const three = fs('three', 'Nightly Digest', 'a');
		const follow = listener('follow', 'Inbox Sweep', 'b', 'Alpha', ['one', 'three']);
		const { chains } = buildCueFleetChains([one, two, three, follow], AGENTS);
		expect(edgePairs(chains[0])).toEqual(
			[
				[one.key, follow.key],
				[three.key, follow.key],
			].sort((x, y) => x.join().localeCompare(y.join()))
		);
	});

	it('legacy rule: without source_sub every subscription on the source agent counts', () => {
		const one = fs('one', 'Nightly Digest', 'a');
		const two = fs('two', 'Inbox Sweep', 'a');
		const follow = listener('follow', 'Report Roundup', 'b', 'Alpha');
		const { chains } = buildCueFleetChains([one, two, follow], AGENTS);
		expect(chains).toHaveLength(1);
		expect(chains[0].edges.map((e) => e.from).sort()).toEqual([one.key, two.key].sort());
		expect(chains[0].hasCycle).toBe(false);
	});

	it('legacy rule: a listener on its own source agent matches its own runs, a self-loop', () => {
		const work = fs('work', 'Nightly Digest', 'a');
		const loop = listener('loop', 'Nightly Digest', 'a', 'Alpha');
		const { chains } = buildCueFleetChains([work, loop], AGENTS);
		expect(chains).toHaveLength(1);
		const self = chains[0].edges.find((e) => e.from === loop.key && e.to === loop.key)!;
		expect(self).toMatchObject({ declared: true, inCycle: true });
		const fromWork = chains[0].edges.find((e) => e.from === work.key)!;
		expect(fromWork.inCycle).toBe(false);
		expect(chains[0].hasCycle).toBe(true);
		expect(chains[0].nodes.find((n) => n.id === loop.key)!.inCycle).toBe(true);
		expect(chains[0].nodes.find((n) => n.id === work.key)!.inCycle).toBe(false);
		// The self-edge is ignored for ranking, so the loop still sits right of its source.
		expect(chains[0].nodes.find((n) => n.id === loop.key)!.rank).toBe(1);
	});

	it('source_sub on the listener itself prevents the self-loop', () => {
		const work = fs('work', 'Nightly Digest', 'a');
		const follow = listener('follow', 'Nightly Digest', 'a', 'Alpha', 'work');
		const { chains } = buildCueFleetChains([work, follow], AGENTS);
		expect(chains[0].hasCycle).toBe(false);
		expect(chains[0].edges).toHaveLength(1);
	});

	it('adds an external agent node when nothing in Cue runs on the source agent', () => {
		const follow = listener('follow', 'Inbox Sweep', 'b', 'Delta');
		const { chains } = buildCueFleetChains([follow], AGENTS);
		expect(chains).toHaveLength(1);
		const agentNode = chains[0].nodes.find((n) => n.kind === 'agent')!;
		expect(agentNode).toEqual({
			id: 'agent\u0000d',
			kind: 'agent',
			label: 'Delta',
			agentNames: ['Delta'],
			enabled: true,
			rank: 0,
			inCycle: false,
		});
		expect(chains[0].edges).toEqual([
			{ from: 'agent\u0000d', to: follow.key, declared: true, observedRuns: 0, inCycle: false },
		]);
		expect(chains[0].pipelineNames).toEqual(['Inbox Sweep']);
	});

	it('draws nothing for a source_sub that matches no subscription', () => {
		const follow = listener('follow', 'Inbox Sweep', 'b', 'Delta', 'missing');
		expect(buildCueFleetChains([follow], AGENTS).chains).toEqual([]);
	});

	it('drops a source agent that does not resolve', () => {
		const follow = listener('follow', 'Inbox Sweep', 'b', 'Nobody');
		expect(buildCueFleetChains([follow], AGENTS).chains).toEqual([]);
	});

	it('matches source_session by id as well as name, as the completion service does', () => {
		const digest = fs('digest', 'Nightly Digest', 'c');
		const follow = fs('follow', 'Inbox Sweep', 'b', {
			event: 'agent.completed',
			source_session: 'c',
			source_sub: 'digest',
		});
		const { chains } = buildCueFleetChains([digest, follow], AGENTS);
		expect(edgePairs(chains[0])).toEqual([[digest.key, follow.key]]);
	});

	it('ignores source_session_ids, which the completion service never matches on', () => {
		// The ids mirror is only read by the fan-in health check; a completion
		// whose agent is not in source_session does not start the listener.
		const digest = fs('digest', 'Nightly Digest', 'c');
		const follow = fs('follow', 'Inbox Sweep', 'b', {
			event: 'agent.completed',
			source_session: 'Alpha',
			source_session_ids: ['c'],
			source_sub: 'digest',
		});
		const { chains } = buildCueFleetChains([digest, follow], AGENTS);
		expect(chains.flatMap((c) => c.edges)).toEqual([]);
	});

	it('counts same-named pipelines in two cue.yaml files as two', () => {
		const here = { ...fs('beat', 'Pipeline 1', 'a'), scope: '/p/one' };
		const there = { ...fs('beat', 'Pipeline 1', 'b'), scope: '/p/two' };
		here.key = `/p/one\u0000Pipeline 1\u0000beat`;
		there.key = `/p/two\u0000Pipeline 1\u0000beat`;
		const fan = { ...fs('fan', 'Pipeline 1', 'a', {}, ['b', 'c']), scope: '/p/one' };
		fan.key = `/p/one\u0000Pipeline 1\u0000fan`;
		const { totalPipelines, chainingPipelines } = buildCueFleetChains([here, there, fan], AGENTS);
		expect(totalPipelines).toBe(2);
		// Only the first project's Pipeline 1 has a chain (the fan-out).
		expect(chainingPipelines).toBe(1);
	});

	it('shows a fan-out on its own as a one-node chain naming every target', () => {
		const fan = fs('fan', 'Inbox Sweep', 'a', {}, ['b', 'c']);
		const { chains, chainingPipelines } = buildCueFleetChains([fan], AGENTS);
		expect(chains).toHaveLength(1);
		expect(chains[0].nodes).toHaveLength(1);
		expect(chains[0].nodes[0].agentNames).toEqual(['Bravo', 'Charlie']);
		expect(chains[0].edges).toEqual([]);
		expect(chainingPipelines).toBe(1);
	});

	it('matches a fan-out upstream through any agent it runs on', () => {
		const fan = fs('fan', 'Inbox Sweep', 'a', {}, ['b', 'c']);
		const follow = listener('follow', 'Report Roundup', 'd', 'Charlie', 'fan');
		const { chains } = buildCueFleetChains([fan, follow], AGENTS);
		expect(chains).toHaveLength(1);
		expect(edgePairs(chains[0])).toEqual([[fan.key, follow.key]]);
	});

	it('fan-in: one listener fed by several agents', () => {
		const x = fs('x', 'Nightly Digest', 'a');
		const y = fs('y', 'Inbox Sweep', 'b');
		const join = listener('join', 'Report Roundup', 'c', ['Alpha', 'Bravo'], ['x', 'y']);
		const { chains } = buildCueFleetChains([x, y, join], AGENTS);
		expect(chains).toHaveLength(1);
		expect(chains[0].edges.map((e) => e.to)).toEqual([join.key, join.key]);
		expect(chains[0].nodes.map((n) => [n.subscriptionName, n.rank])).toEqual([
			['x', 0],
			['y', 0],
			['join', 1],
		]);
		expect(chains[0].pipelineNames).toEqual(['Inbox Sweep', 'Nightly Digest', 'Report Roundup']);
	});

	it('ranks by the longest path from a start node', () => {
		const a = fs('a1', 'Nightly Digest', 'a');
		const b = listener('b1', 'Nightly Digest', 'b', 'Alpha', 'a1');
		const c = listener('c1', 'Nightly Digest', 'c', ['Alpha', 'Bravo'], ['a1', 'b1']);
		const { chains } = buildCueFleetChains([a, b, c], AGENTS);
		expect(Object.fromEntries(chains[0].nodes.map((n) => [n.subscriptionName, n.rank]))).toEqual({
			a1: 0,
			b1: 1,
			c1: 2,
		});
	});

	it('uses the label for a node when one is set', () => {
		const digest = fs('digest', 'Nightly Digest', 'a', { label: '  Morning digest  ' });
		const follow = listener('follow', 'Nightly Digest', 'b', 'Alpha', 'digest');
		const { chains } = buildCueFleetChains([digest, follow], AGENTS);
		expect(chains[0].nodes[0].label).toBe('Morning digest');
	});

	it('marks a disabled subscription node as not enabled', () => {
		const digest = fs('digest', 'Nightly Digest', 'a', { enabled: false });
		const follow = listener('follow', 'Nightly Digest', 'b', 'Alpha', 'digest');
		const { chains } = buildCueFleetChains([digest, follow], AGENTS);
		expect(chains[0].nodes.find((n) => n.id === digest.key)!.enabled).toBe(false);
	});

	describe('observed edges', () => {
		const observed = (
			parentSessionId: string,
			parentSubscription: string,
			childSessionId: string,
			childSubscription: string,
			runs: number
		): CueFleetObservedEdge => ({
			parentSessionId,
			parentSubscription,
			childSessionId,
			childSubscription,
			runs,
			lastAtMs: 1_780_000_000_000,
		});

		it('confirm a declared edge and add their run count', () => {
			const digest = fs('digest', 'Nightly Digest', 'a');
			const follow = listener('follow', 'Inbox Sweep', 'b', 'Alpha', 'digest');
			const { chains } = buildCueFleetChains([digest, follow], AGENTS, [
				observed('a', 'digest', 'b', 'follow', 4),
				observed('a', 'digest', 'b', 'follow', 2),
			]);
			expect(chains[0].edges).toEqual([
				{ from: digest.key, to: follow.key, declared: true, observedRuns: 6, inCycle: false },
			]);
		});

		it('add an observed-only edge when no declaration is behind it', () => {
			const digest = fs('digest', 'Nightly Digest', 'a');
			const sweep = fs('sweep', 'Inbox Sweep', 'b');
			const { chains } = buildCueFleetChains([digest, sweep], AGENTS, [
				observed('a', 'digest', 'b', 'sweep', 3),
			]);
			expect(chains).toHaveLength(1);
			expect(chains[0].edges).toEqual([
				{ from: digest.key, to: sweep.key, declared: false, observedRuns: 3, inCycle: false },
			]);
		});

		it('find a run by owner as well as by the agents it runs on', () => {
			const fan = fs('fan', 'Inbox Sweep', 'a', {}, ['b', 'c']);
			const sweep = fs('sweep', 'Nightly Digest', 'd');
			const { chains } = buildCueFleetChains([fan, sweep], AGENTS, [
				observed('a', 'fan', 'd', 'sweep', 1),
			]);
			expect(chains).toHaveLength(1);
			expect(edgePairs(chains[0])).toEqual([[fan.key, sweep.key]]);
		});

		it('show a loop that really ran even when nothing declares it', () => {
			const ping = fs('ping', 'Nightly Digest', 'a');
			const pong = fs('pong', 'Nightly Digest', 'b');
			const { chains } = buildCueFleetChains([ping, pong], AGENTS, [
				observed('a', 'ping', 'b', 'pong', 1),
				observed('b', 'pong', 'a', 'ping', 1),
			]);
			expect(chains[0].hasCycle).toBe(true);
			expect(chains[0].edges.every((e) => e.inCycle && !e.declared)).toBe(true);
		});

		it('skip runs that match no current subscription', () => {
			const digest = fs('digest', 'Nightly Digest', 'a');
			const { chains } = buildCueFleetChains([digest], AGENTS, [
				observed('a', 'digest', 'b', 'gone', 5),
				observed('z', 'digest', 'a', 'digest', 5),
			]);
			expect(chains).toEqual([]);
		});
	});

	describe('cycles', () => {
		it('marks a two-node cycle and leaves the tail downstream of it unmarked', () => {
			const ping = listener('ping', 'Nightly Digest', 'a', 'Bravo', 'pong');
			const pong = listener('pong', 'Nightly Digest', 'b', 'Alpha', 'ping');
			const tail = listener('tail', 'Inbox Sweep', 'c', 'Bravo', 'pong');
			const { chains } = buildCueFleetChains([ping, pong, tail], AGENTS);
			expect(chains).toHaveLength(1);
			const [chain] = chains;
			expect(chain.hasCycle).toBe(true);
			const byName = Object.fromEntries(chain.nodes.map((n) => [n.subscriptionName, n]));
			expect(byName.ping.inCycle).toBe(true);
			expect(byName.pong.inCycle).toBe(true);
			expect(byName.tail.inCycle).toBe(false);
			// The loop is broken at one back edge only, so it reads left to right:
			// one step, then the other, then the tail after the step that feeds it.
			expect([byName.ping.rank, byName.pong.rank].sort()).toEqual([0, 1]);
			expect(byName.tail.rank).toBe(byName.pong.rank + 1);
			const tailEdge = chain.edges.find((e) => e.to === tail.key)!;
			expect(tailEdge.inCycle).toBe(false);
			expect(chain.edges.filter((e) => e.inCycle)).toHaveLength(2);
		});

		it('finds a three-node cycle', () => {
			const x = listener('x', 'Nightly Digest', 'a', 'Charlie', 'z');
			const y = listener('y', 'Nightly Digest', 'b', 'Alpha', 'x');
			const z = listener('z', 'Nightly Digest', 'c', 'Bravo', 'y');
			const { chains } = buildCueFleetChains([x, y, z], AGENTS);
			expect(chains[0].hasCycle).toBe(true);
			expect(chains[0].nodes.every((n) => n.inCycle)).toBe(true);
			expect(chains[0].edges.every((e) => e.inCycle)).toBe(true);
			// Broken at one back edge: the three steps take three columns.
			expect(chains[0].nodes.map((n) => n.rank).sort()).toEqual([0, 1, 2]);
		});

		it('starts a loop at the step something outside it feeds', () => {
			const seed = fs('seed', 'Nightly Digest', 'a');
			const x = listener('x', 'Nightly Digest', 'b', ['Alpha', 'Charlie'], ['seed', 'y']);
			const y = listener('y', 'Nightly Digest', 'c', 'Bravo', 'x');
			const { chains } = buildCueFleetChains([seed, x, y], AGENTS);
			const byName = Object.fromEntries(chains[0].nodes.map((n) => [n.subscriptionName, n]));
			expect(byName.seed.rank).toBe(0);
			expect(byName.x.rank).toBe(1);
			expect(byName.y.rank).toBe(2);
		});

		it('does not mark a diamond (two paths to one node) as a cycle', () => {
			const top = fs('top', 'Nightly Digest', 'a');
			const left = listener('left', 'Nightly Digest', 'b', 'Alpha', 'top');
			const right = listener('right', 'Nightly Digest', 'c', 'Alpha', 'top');
			const bottom = listener(
				'bottom',
				'Nightly Digest',
				'd',
				['Bravo', 'Charlie'],
				['left', 'right']
			);
			const { chains } = buildCueFleetChains([top, left, right, bottom], AGENTS);
			expect(chains[0].hasCycle).toBe(false);
			expect(chains[0].nodes.some((n) => n.inCycle)).toBe(false);
		});
	});

	describe('chain grouping and order', () => {
		it('splits unconnected chains, puts cyclic ones first, then sorts by pipeline', () => {
			const a1 = fs('a1', 'Bravo Batch', 'a');
			const a2 = listener('a2', 'Bravo Batch', 'b', 'Alpha', 'a1');
			const c1 = fs('c1', 'Alpha Audit', 'c');
			const c2 = listener('c2', 'Alpha Audit', 'd', 'Charlie', 'c1');
			const loop = listener('loop', 'Zulu Loop', 'a', 'Alpha', 'loop');
			const { chains } = buildCueFleetChains([a1, a2, c1, c2, loop], AGENTS);
			expect(chains.map((c) => c.pipelineNames)).toEqual([
				['Zulu Loop'],
				['Alpha Audit'],
				['Bravo Batch'],
			]);
			expect(chains.map((c) => c.hasCycle)).toEqual([true, false, false]);
		});

		it('only keeps edges that belong to each chain', () => {
			const a1 = fs('a1', 'Nightly Digest', 'a');
			const a2 = listener('a2', 'Nightly Digest', 'b', 'Alpha', 'a1');
			const c1 = fs('c1', 'Inbox Sweep', 'c');
			const c2 = listener('c2', 'Inbox Sweep', 'd', 'Charlie', 'c1');
			const { chains } = buildCueFleetChains([a1, a2, c1, c2], AGENTS);
			for (const chain of chains) {
				const ids = new Set(chain.nodes.map((n) => n.id));
				expect(chain.edges.every((e) => ids.has(e.from) && ids.has(e.to))).toBe(true);
			}
		});

		it('orders nodes inside a chain by rank, then label', () => {
			const src = fs('src', 'Nightly Digest', 'a');
			const zeta = listener('zeta', 'Nightly Digest', 'b', 'Alpha', 'src');
			const beta = listener('beta', 'Nightly Digest', 'c', 'Alpha', 'src');
			const { chains } = buildCueFleetChains([zeta, beta, src], AGENTS);
			expect(chains[0].nodes.map((n) => n.subscriptionName)).toEqual(['src', 'beta', 'zeta']);
		});

		it('counts the pipelines that chain against every pipeline', () => {
			const digest = fs('digest', 'Nightly Digest', 'a');
			const follow = listener('follow', 'Inbox Sweep', 'b', 'Alpha', 'digest');
			const alone = fs('alone', 'Report Roundup', 'c');
			const alsoAlone = fs('also', 'Report Roundup', 'c');
			const result = buildCueFleetChains([digest, follow, alone, alsoAlone], AGENTS);
			expect(result.chainingPipelines).toBe(2);
			expect(result.totalPipelines).toBe(3);
		});
	});
});
