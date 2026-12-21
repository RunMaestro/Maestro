/**
 * Left-to-right layout of one "What triggers what" chain: a column per rank,
 * nodes stacked inside a column, edges as SVG paths. A forward edge is a curve
 * from the right side of one box to the left side of the next; an edge that
 * runs backwards or onto itself (a cycle) is an arc under the boxes, so a loop
 * reads as a loop.
 */

import type {
	CueFleetChain,
	CueFleetChainEdge,
	CueFleetChainNode,
} from '../../../../shared/cue/fleet-chains';

export const CHAIN_NODE_WIDTH = 132;
export const CHAIN_NODE_HEIGHT = 26;
export const CHAIN_COLUMN_GAP = 26;
export const CHAIN_ROW_GAP = 8;
/** Room under the boxes for the arcs of backward edges. */
export const CHAIN_LOOP_DEPTH = 16;

export interface PlacedChainNode extends CueFleetChainNode {
	x: number;
	y: number;
}

export interface PlacedChainEdge extends CueFleetChainEdge {
	path: string;
}

export interface ChainLayout {
	nodes: PlacedChainNode[];
	edges: PlacedChainEdge[];
	width: number;
	height: number;
}

export function layoutChain(chain: Pick<CueFleetChain, 'nodes' | 'edges'>): ChainLayout {
	const columns = new Map<number, CueFleetChainNode[]>();
	for (const node of chain.nodes) {
		columns.set(node.rank, [...(columns.get(node.rank) ?? []), node]);
	}
	const ranks = Array.from(columns.keys()).sort((a, b) => a - b);
	const placed = new Map<string, PlacedChainNode>();
	let rows = 0;
	ranks.forEach((rank, col) => {
		const column = columns.get(rank)!;
		rows = Math.max(rows, column.length);
		column.forEach((node, row) => {
			placed.set(node.id, {
				...node,
				x: col * (CHAIN_NODE_WIDTH + CHAIN_COLUMN_GAP),
				y: row * (CHAIN_NODE_HEIGHT + CHAIN_ROW_GAP),
			});
		});
	});

	const boxesHeight = rows * CHAIN_NODE_HEIGHT + Math.max(0, rows - 1) * CHAIN_ROW_GAP;
	let hasArc = false;
	const edges: PlacedChainEdge[] = [];
	for (const edge of chain.edges) {
		const from = placed.get(edge.from);
		const to = placed.get(edge.to);
		if (!from || !to) continue;
		let path: string;
		if (to.x > from.x) {
			const x1 = from.x + CHAIN_NODE_WIDTH;
			const y1 = from.y + CHAIN_NODE_HEIGHT / 2;
			const x2 = to.x;
			const y2 = to.y + CHAIN_NODE_HEIGHT / 2;
			const mid = (x1 + x2) / 2;
			path = `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`;
		} else {
			hasArc = true;
			const bottom = boxesHeight + CHAIN_LOOP_DEPTH - 2;
			if (from.id === to.id) {
				const left = from.x + CHAIN_NODE_WIDTH * 0.3;
				const right = from.x + CHAIN_NODE_WIDTH * 0.7;
				const y = from.y + CHAIN_NODE_HEIGHT;
				path = `M${right} ${y} C${right} ${bottom} ${left} ${bottom} ${left} ${y}`;
			} else {
				const x1 = from.x + CHAIN_NODE_WIDTH / 2;
				const x2 = to.x + CHAIN_NODE_WIDTH / 2;
				path = `M${x1} ${from.y + CHAIN_NODE_HEIGHT} C${x1} ${bottom} ${x2} ${bottom} ${x2} ${
					to.y + CHAIN_NODE_HEIGHT
				}`;
			}
		}
		edges.push({ ...edge, path });
	}

	return {
		nodes: Array.from(placed.values()),
		edges,
		width: ranks.length * CHAIN_NODE_WIDTH + Math.max(0, ranks.length - 1) * CHAIN_COLUMN_GAP,
		height: boxesHeight + (hasArc ? CHAIN_LOOP_DEPTH : 0),
	};
}
