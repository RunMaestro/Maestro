import { describe, expect, it } from 'vitest';
import {
	CHAIN_COLUMN_GAP,
	CHAIN_LOOP_DEPTH,
	CHAIN_NODE_HEIGHT,
	CHAIN_NODE_WIDTH,
	CHAIN_ROW_GAP,
	layoutChain,
} from '../../../../../renderer/components/CueModal/fleet/chainLayout';
import type { CueFleetChainEdge, CueFleetChainNode } from '../../../../../shared/cue/fleet-chains';

function node(id: string, rank: number, extra: Partial<CueFleetChainNode> = {}): CueFleetChainNode {
	return {
		id,
		kind: 'subscription',
		label: id,
		subscriptionName: id,
		pipelineName: 'Nightly Digest',
		agentNames: ['Alpha'],
		enabled: true,
		rank,
		inCycle: false,
		...extra,
	};
}

function edge(from: string, to: string, extra: Partial<CueFleetChainEdge> = {}): CueFleetChainEdge {
	return { from, to, declared: true, observedRuns: 0, inCycle: false, ...extra };
}

const COL = CHAIN_NODE_WIDTH + CHAIN_COLUMN_GAP;
const ROW = CHAIN_NODE_HEIGHT + CHAIN_ROW_GAP;

describe('layoutChain', () => {
	it('places one column per rank and stacks nodes inside a column', () => {
		const layout = layoutChain({
			nodes: [node('src', 0), node('left', 1), node('right', 1)],
			edges: [],
		});
		const pos = Object.fromEntries(layout.nodes.map((n) => [n.id, [n.x, n.y]]));
		expect(pos).toEqual({ src: [0, 0], left: [COL, 0], right: [COL, ROW] });
		expect(layout.width).toBe(2 * CHAIN_NODE_WIDTH + CHAIN_COLUMN_GAP);
		expect(layout.height).toBe(2 * CHAIN_NODE_HEIGHT + CHAIN_ROW_GAP);
	});

	it('keeps the node fields on placed nodes', () => {
		const layout = layoutChain({
			nodes: [node('src', 0, { inCycle: true, label: 'Source' })],
			edges: [],
		});
		expect(layout.nodes[0]).toMatchObject({
			id: 'src',
			label: 'Source',
			inCycle: true,
			x: 0,
			y: 0,
		});
	});

	it('closes gaps between ranks', () => {
		const layout = layoutChain({ nodes: [node('a', 0), node('c', 4)], edges: [] });
		expect(layout.nodes.find((n) => n.id === 'c')!.x).toBe(COL);
		expect(layout.width).toBe(2 * CHAIN_NODE_WIDTH + CHAIN_COLUMN_GAP);
	});

	it('sizes a single node exactly', () => {
		const layout = layoutChain({ nodes: [node('only', 0)], edges: [] });
		expect(layout.width).toBe(CHAIN_NODE_WIDTH);
		expect(layout.height).toBe(CHAIN_NODE_HEIGHT);
	});

	it('draws a forward edge as a curve from right side to left side', () => {
		const layout = layoutChain({
			nodes: [node('a', 0), node('b', 1), node('c', 1)],
			edges: [edge('a', 'c')],
		});
		const x1 = CHAIN_NODE_WIDTH;
		const y1 = CHAIN_NODE_HEIGHT / 2;
		const x2 = COL;
		const y2 = ROW + CHAIN_NODE_HEIGHT / 2;
		const mid = (x1 + x2) / 2;
		expect(layout.edges[0].path).toBe(`M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`);
		// Forward edges add no room under the boxes.
		expect(layout.height).toBe(2 * CHAIN_NODE_HEIGHT + CHAIN_ROW_GAP);
	});

	it('keeps the edge fields on placed edges', () => {
		const layout = layoutChain({
			nodes: [node('a', 0), node('b', 1)],
			edges: [edge('a', 'b', { declared: false, observedRuns: 7 })],
		});
		expect(layout.edges[0]).toMatchObject({ from: 'a', to: 'b', declared: false, observedRuns: 7 });
	});

	it('draws a backward edge as an arc under the boxes and adds the loop depth', () => {
		const layout = layoutChain({
			nodes: [node('a', 0, { inCycle: true }), node('b', 1, { inCycle: true })],
			edges: [edge('a', 'b', { inCycle: true }), edge('b', 'a', { inCycle: true })],
		});
		const boxes = CHAIN_NODE_HEIGHT;
		const bottom = boxes + CHAIN_LOOP_DEPTH - 2;
		const back = layout.edges.find((e) => e.from === 'b')!;
		const x1 = COL + CHAIN_NODE_WIDTH / 2;
		const x2 = CHAIN_NODE_WIDTH / 2;
		expect(back.path).toBe(
			`M${x1} ${CHAIN_NODE_HEIGHT} C${x1} ${bottom} ${x2} ${bottom} ${x2} ${CHAIN_NODE_HEIGHT}`
		);
		expect(layout.edges.find((e) => e.from === 'a')!.path.startsWith(`M${CHAIN_NODE_WIDTH} `)).toBe(
			true
		);
		expect(layout.height).toBe(boxes + CHAIN_LOOP_DEPTH);
	});

	it('draws a same-column edge as an arc', () => {
		const layout = layoutChain({
			nodes: [node('a', 0), node('b', 0)],
			edges: [edge('a', 'b')],
		});
		expect(layout.edges[0].path).toMatch(/^M66 26 C66 /);
		expect(layout.height).toBe(2 * CHAIN_NODE_HEIGHT + CHAIN_ROW_GAP + CHAIN_LOOP_DEPTH);
	});

	it('draws a self edge as a small loop under its own box', () => {
		const layout = layoutChain({
			nodes: [node('src', 0), node('loop', 1, { inCycle: true })],
			edges: [edge('src', 'loop'), edge('loop', 'loop', { inCycle: true })],
		});
		const self = layout.edges.find((e) => e.from === 'loop' && e.to === 'loop')!;
		const left = COL + CHAIN_NODE_WIDTH * 0.3;
		const right = COL + CHAIN_NODE_WIDTH * 0.7;
		const y = CHAIN_NODE_HEIGHT;
		const bottom = CHAIN_NODE_HEIGHT + CHAIN_LOOP_DEPTH - 2;
		expect(self.path).toBe(`M${right} ${y} C${right} ${bottom} ${left} ${bottom} ${left} ${y}`);
		expect(layout.height).toBe(CHAIN_NODE_HEIGHT + CHAIN_LOOP_DEPTH);
	});

	it('skips an edge whose end is not in the chain', () => {
		const layout = layoutChain({
			nodes: [node('a', 0)],
			edges: [edge('a', 'ghost'), edge('ghost', 'a')],
		});
		expect(layout.edges).toEqual([]);
		expect(layout.height).toBe(CHAIN_NODE_HEIGHT);
	});

	it('is empty for an empty chain', () => {
		expect(layoutChain({ nodes: [], edges: [] })).toEqual({
			nodes: [],
			edges: [],
			width: 0,
			height: 0,
		});
	});
});
