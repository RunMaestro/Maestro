/**
 * "What triggers what": the Cue subscriptions that start other subscriptions.
 *
 * An edge is DECLARED when a subscription's `agent.completed` trigger matches
 * another subscription's runs, by the same rule the engine applies
 * (`cue-completion-service.ts`): the upstream runs on one of the
 * `source_session` agents (each entry an agent name or id; the
 * `source_session_ids` mirror is not consulted there, so it is not here
 * either) and, when `source_sub` is set, has one of those
 * names. Without `source_sub` every run on that agent counts, including the
 * listener's own runs, which is exactly the self-loop `source_sub` exists to
 * prevent. Such a loop is drawn as one.
 *
 * Declared edges are confirmed against recorded runs: a run whose
 * `parent_event_id` names another run is an OBSERVED edge. An observed edge
 * with no declaration behind it (a cue.yaml that changed since) is kept and
 * marked, so a loop that really ran still shows.
 *
 * Users' scripts and prompts are never read to infer an edge: a file watcher
 * whose agent rewrites the watched file is a loop this module cannot see.
 */

import {
	resolveAgentIds,
	type CueFleetAgent,
	type CueFleetObservedEdge,
	type CueFleetSubscription,
} from './fleet-summary';

export interface CueFleetChainNode {
	/** A subscription's fleet key, or `agent \0 <id>` for an agent outside Cue. */
	id: string;
	kind: 'subscription' | 'agent';
	label: string;
	/** Set on an `agent` node: the agent whose own finished turns start the chain. */
	agentId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	/** Names of the agents a fire runs on (one, or every fan-out target). */
	agentNames: string[];
	enabled: boolean;
	/** Column in a left-to-right drawing: longest path from a start node. */
	rank: number;
	inCycle: boolean;
}

export interface CueFleetChainEdge {
	from: string;
	to: string;
	declared: boolean;
	/** Recorded parent-to-child runs in the window `CUE_FLEET_OBSERVED_EDGE_DAYS` sets. */
	observedRuns: number;
	inCycle: boolean;
}

/** One connected set of subscriptions that trigger each other. */
export interface CueFleetChain {
	id: string;
	pipelineNames: string[];
	nodes: CueFleetChainNode[];
	edges: CueFleetChainEdge[];
	hasCycle: boolean;
}

export interface CueFleetChains {
	chains: CueFleetChain[];
	/** Pipelines with at least one node in a chain. */
	chainingPipelines: number;
	totalPipelines: number;
}

function asList(value: string | string[] | undefined): string[] {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

const agentNodeId = (agentId: string) => `agent\u0000${agentId}`;
const edgeId = (from: string, to: string) => `${from}\u0001${to}`;

/**
 * Strongly connected components (Tarjan). Returns, per node, the id of its
 * component; a component is cyclic when it has more than one node or a node
 * with an edge to itself.
 */
function componentsOf(nodeIds: readonly string[], next: ReadonlyMap<string, string[]>) {
	let index = 0;
	const indexOf = new Map<string, number>();
	const low = new Map<string, number>();
	const onStack = new Set<string>();
	const stack: string[] = [];
	const componentOf = new Map<string, number>();
	let component = 0;

	const visit = (start: string) => {
		// Iterative so a long chain cannot overflow the call stack.
		const work: Array<{ node: string; child: number }> = [{ node: start, child: 0 }];
		indexOf.set(start, index);
		low.set(start, index++);
		stack.push(start);
		onStack.add(start);
		while (work.length > 0) {
			const frame = work[work.length - 1];
			const children = next.get(frame.node) ?? [];
			if (frame.child < children.length) {
				const child = children[frame.child++];
				if (!indexOf.has(child)) {
					indexOf.set(child, index);
					low.set(child, index++);
					stack.push(child);
					onStack.add(child);
					work.push({ node: child, child: 0 });
				} else if (onStack.has(child)) {
					low.set(frame.node, Math.min(low.get(frame.node)!, indexOf.get(child)!));
				}
				continue;
			}
			work.pop();
			if (work.length > 0) {
				const parent = work[work.length - 1].node;
				low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
			}
			if (low.get(frame.node) === indexOf.get(frame.node)) {
				let member: string;
				do {
					member = stack.pop()!;
					onStack.delete(member);
					componentOf.set(member, component);
				} while (member !== frame.node);
				component++;
			}
		}
	};

	for (const id of nodeIds) if (!indexOf.has(id)) visit(id);
	return componentOf;
}

/**
 * Longest-path rank of every node, so the drawing reads left to right. A cycle
 * is broken at its DFS back edges only (self-loops included): the rest of the
 * loop keeps its order, so A -> B -> A draws as A, then B, with one edge
 * curving back. Ignoring every edge in the cycle instead stacks all its steps
 * in one column. The DFS starts from nodes nothing feeds, then the rest in
 * `nodeIds` order, so the break point is stable between refreshes.
 */
function ranksOf(
	nodeIds: readonly string[],
	edges: readonly CueFleetChainEdge[]
): Map<string, number> {
	const out = new Map<string, CueFleetChainEdge[]>(nodeIds.map((id) => [id, []]));
	const fed = new Set<string>();
	for (const e of edges) {
		out.get(e.from)?.push(e);
		if (e.from !== e.to) fed.add(e.to);
	}
	const backEdges = new Set<CueFleetChainEdge>();
	const state = new Map<string, 'open' | 'done'>();
	const visit = (id: string) => {
		state.set(id, 'open');
		for (const e of out.get(id) ?? []) {
			const s = state.get(e.to);
			if (s === 'open') backEdges.add(e);
			else if (s === undefined) visit(e.to);
		}
		state.set(id, 'done');
	};
	for (const id of [...nodeIds.filter((n) => !fed.has(n)), ...nodeIds]) {
		if (!state.has(id)) visit(id);
	}

	const forward = edges.filter((e) => !backEdges.has(e));
	const incoming = new Map<string, number>(nodeIds.map((id) => [id, 0]));
	for (const e of forward) incoming.set(e.to, (incoming.get(e.to) ?? 0) + 1);
	const rank = new Map<string, number>(nodeIds.map((id) => [id, 0]));
	const queue = nodeIds.filter((id) => incoming.get(id) === 0);
	while (queue.length > 0) {
		const id = queue.shift()!;
		for (const e of forward) {
			if (e.from !== id) continue;
			rank.set(e.to, Math.max(rank.get(e.to)!, rank.get(id)! + 1));
			const left = incoming.get(e.to)! - 1;
			incoming.set(e.to, left);
			if (left === 0) queue.push(e.to);
		}
	}
	return rank;
}

export function buildCueFleetChains(
	fleetSubs: readonly CueFleetSubscription[],
	agents: readonly CueFleetAgent[],
	observed: readonly CueFleetObservedEdge[] = []
): CueFleetChains {
	const agentName = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
	const nodes = new Map<string, CueFleetChainNode>();
	const edges = new Map<string, CueFleetChainEdge>();

	const subNode = (fleetSub: CueFleetSubscription): string => {
		if (!nodes.has(fleetSub.key)) {
			nodes.set(fleetSub.key, {
				id: fleetSub.key,
				kind: 'subscription',
				label: fleetSub.sub.label?.trim() || fleetSub.sub.name,
				subscriptionName: fleetSub.sub.name,
				pipelineName: fleetSub.pipelineName,
				agentNames: fleetSub.runsOn.map(agentName),
				enabled: fleetSub.sub.enabled !== false,
				rank: 0,
				inCycle: false,
			});
		}
		return fleetSub.key;
	};
	const addEdge = (from: string, to: string, declared: boolean, observedRuns: number) => {
		const id = edgeId(from, to);
		const existing = edges.get(id);
		if (existing) {
			existing.declared ||= declared;
			existing.observedRuns += observedRuns;
		} else {
			edges.set(id, { from, to, declared, observedRuns, inCycle: false });
		}
	};

	// Declared edges, matched the way the engine matches a completion.
	for (const listener of fleetSubs) {
		const { sub } = listener;
		if (sub.event === 'agent.completed') {
			const sources = resolveAgentIds(asList(sub.source_session), agents);
			const sourceSubs = asList(sub.source_sub);
			for (const sourceId of sources) {
				const upstream = fleetSubs.filter(
					(candidate) =>
						candidate.runsOn.includes(sourceId) &&
						(sourceSubs.length === 0 || sourceSubs.includes(candidate.sub.name))
				);
				if (upstream.length > 0) {
					for (const u of upstream) addEdge(subNode(u), subNode(listener), true, 0);
				} else if (sourceSubs.length === 0) {
					// Nothing in Cue runs there: the agent's own turns start it.
					const id = agentNodeId(sourceId);
					if (!nodes.has(id)) {
						nodes.set(id, {
							id,
							kind: 'agent',
							label: agentName(sourceId),
							agentId: sourceId,
							agentNames: [agentName(sourceId)],
							enabled: true,
							rank: 0,
							inCycle: false,
						});
					}
					addEdge(id, subNode(listener), true, 0);
				}
			}
		}
		// A fan-out is a chain on its own: one trigger, several agents.
		if (listener.runsOn.length > 1) subNode(listener);
	}

	// Observed edges confirm declared ones, or stand on their own.
	const findRun = (sessionId: string, subscriptionName: string) =>
		fleetSubs.find(
			(candidate) =>
				candidate.sub.name === subscriptionName &&
				(candidate.runsOn.includes(sessionId) || candidate.ownerId === sessionId)
		);
	for (const o of observed) {
		const parent = findRun(o.parentSessionId, o.parentSubscription);
		const child = findRun(o.childSessionId, o.childSubscription);
		if (!parent || !child) continue;
		addEdge(subNode(parent), subNode(child), false, o.runs);
	}

	// Cycles.
	const nodeIds = Array.from(nodes.keys());
	const next = new Map<string, string[]>();
	for (const e of edges.values()) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
	const scc = componentsOf(nodeIds, next);
	const sccSize = new Map<number, number>();
	for (const c of scc.values()) sccSize.set(c, (sccSize.get(c) ?? 0) + 1);
	for (const e of edges.values()) {
		const c = scc.get(e.from)!;
		if (c === scc.get(e.to) && (sccSize.get(c)! > 1 || e.from === e.to)) {
			e.inCycle = true;
			nodes.get(e.from)!.inCycle = true;
			nodes.get(e.to)!.inCycle = true;
		}
	}

	// Connected components (edge direction ignored) become the drawn chains.
	const parent = new Map<string, string>(nodeIds.map((id) => [id, id]));
	const root = (id: string): string => {
		let r = id;
		while (parent.get(r) !== r) r = parent.get(r)!;
		parent.set(id, r);
		return r;
	};
	for (const e of edges.values()) parent.set(root(e.from), root(e.to));
	const members = new Map<string, string[]>();
	for (const id of nodeIds) members.set(root(id), [...(members.get(root(id)) ?? []), id]);

	const chains: CueFleetChain[] = [];
	for (const ids of members.values()) {
		const idSet = new Set(ids);
		const chainEdges = Array.from(edges.values()).filter((e) => idSet.has(e.from));
		const rank = ranksOf(ids, chainEdges);
		const chainNodes = ids
			.map((id) => ({ ...nodes.get(id)!, rank: rank.get(id) ?? 0 }))
			.sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
		const pipelineNames = Array.from(
			new Set(chainNodes.map((n) => n.pipelineName).filter((n): n is string => !!n))
		).sort((a, b) => a.localeCompare(b));
		chains.push({
			id: chainNodes[0].id,
			pipelineNames,
			nodes: chainNodes,
			edges: chainEdges,
			hasCycle: chainEdges.some((e) => e.inCycle),
		});
	}
	chains.sort(
		(a, b) =>
			Number(b.hasCycle) - Number(a.hasCycle) ||
			(a.pipelineNames[0] ?? '').localeCompare(b.pipelineNames[0] ?? '') ||
			a.id.localeCompare(b.id)
	);

	// Counted by pipeline name, as the Pipeline Graph and List draw them: one
	// pipeline may span several agents' cue.yaml files (a chain from one agent
	// to the next), and it is still one pipeline.
	const chaining = new Set(chains.flatMap((c) => c.pipelineNames));
	const total = new Set(fleetSubs.map((s) => s.pipelineName));
	return { chains, chainingPipelines: chaining.size, totalPipelines: total.size };
}
