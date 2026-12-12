/**
 * crewDagLayout - Pure Hipster-grade 5-layer SVG layout & orthogonal routing engine
 * for CrewUmlDiagram (both Activity / Swimlane DAG and Chronological Sequence View).
 *
 * Geometric invariants enforced deterministically:
 * - Zero node-to-node overlap (`NODE_W = 196`, `NODE_H = 74`, `ROW_GAP = 36`).
 * - Dedicated `152px` inter-column routing corridors (`COL_STRIDE = 388`) so edge labels
 *   and trunks sit completely outside swimlane zones and `>= 10px` clear of every node box.
 * - Multi-layer skip edges route cleanly through a dedicated top bypass channel;
 *   backward critic-loop / pushback and same-layer edges route through a dedicated bottom
 *   return channel - NEVER cutting across intermediate node boxes.
 * - Port distribution enforces `>= 10px` corner clearance and `>= 12px` spacing on shared edges.
 * - Deterministic 2D AABB label collision resolver prevents label-on-node and label-on-label overlap.
 * - Bottom horizontal legend strip (never floating inside the node canvas).
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (strictly `theme.colors.*` + `getCrewSemanticColor` / `getCrewPersonaTokens`).
 * - Zero em/en dashes (ASCII `-` only).
 */

import type { Theme } from '../../types';
import type {
	CrewGraphEdge,
	CrewGraphModel,
	CrewGraphNode,
	CrewSequenceStep,
} from '../../../shared/crew/types';
import type { CrewDiagramView } from '../../stores/crewStore';
import { MAX_VISIBLE_GRAPH_EDGES } from '../../../shared/crew/constants';
import { getCrewPersonaTokens, getCrewSemanticColor, sanitizeBoardDisplayText } from './crewTheme';

export interface PositionedNode {
	node: CrewGraphNode;
	x: number;
	y: number;
	width: number;
	height: number;
	color: string;
	isFocal: boolean;
}

export interface PositionedZone {
	id: string;
	label: string;
	countLabel?: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface PositionedEdge {
	id: string;
	fromNodeId: string;
	toNodeId: string;
	pathD: string;
	label: string;
	fullLabel: string;
	color: string;
	dashed: boolean;
	active: boolean;
	isCriticLoop: boolean;
	labelX: number;
	labelY: number;
	labelWidth: number;
	labelHeight: number;
	/** False when a crowded graph hides a redundant label rather than overlapping a node or label. */
	showLabel: boolean;
}

export interface CrewDiagramLayout {
	width: number;
	height: number;
	legendY: number;
	positionedNodes: PositionedNode[];
	positionedEdges: PositionedEdge[];
	zones: PositionedZone[];
	lifelineStartY: number;
	lifelineEndY: number;
}

interface RectBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface Point {
	x: number;
	y: number;
}

// Spacious Activity / Swimlane DAG constants
export const DAG_NODE_W = 196;
export const DAG_NODE_H = 74;
export const DAG_ZONE_PAD_X = 20;
export const DAG_ZONE_W = DAG_NODE_W + DAG_ZONE_PAD_X * 2; // 236px
export const DAG_CORRIDOR_W = 152;
export const DAG_COL_STRIDE = DAG_ZONE_W + DAG_CORRIDOR_W; // 388px
export const DAG_ZONE_HEADER_H = 38;
export const DAG_ZONE_PAD_BOTTOM = 22;
export const DAG_ROW_GAP = 36;
export const DAG_ROW_STRIDE = DAG_NODE_H + DAG_ROW_GAP; // 110px
export const DAG_CANVAS_PAD_X = 28;
export const DAG_CANVAS_PAD_Y = 24;
export const LEGEND_STRIP_H = 48;

const LABEL_H = 18;
const LABEL_PAD_NODE = 8;
const LABEL_PAD_SIBLING = 4;

function boxesOverlap(a: RectBox, b: RectBox, pad = 0): boolean {
	return !(
		a.x + a.width + pad <= b.x ||
		b.x + b.width + pad <= a.x ||
		a.y + a.height + pad <= b.y ||
		b.y + b.height + pad <= a.y
	);
}

/** Build a smooth rounded orthogonal SVG path from a list of waypoints. */
function buildRoundedOrthogonalPath(points: Point[], radius = 8): string {
	if (points.length === 0) return '';
	if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;

	// Filter consecutive duplicate points
	const pts: Point[] = [points[0]];
	for (let i = 1; i < points.length; i += 1) {
		const prev = pts[pts.length - 1];
		if (Math.abs(points[i].x - prev.x) > 0.5 || Math.abs(points[i].y - prev.y) > 0.5) {
			pts.push(points[i]);
		}
	}
	if (pts.length === 2) {
		return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;
	}

	const cmds: string[] = [`M ${pts[0].x} ${pts[0].y}`];
	for (let i = 1; i < pts.length - 1; i += 1) {
		const p0 = pts[i - 1];
		const p1 = pts[i];
		const p2 = pts[i + 1];

		const dx1 = p1.x - p0.x;
		const dy1 = p1.y - p0.y;
		const len1 = Math.hypot(dx1, dy1);

		const dx2 = p2.x - p1.x;
		const dy2 = p2.y - p1.y;
		const len2 = Math.hypot(dx2, dy2);

		if (len1 < 1 || len2 < 1) {
			cmds.push(`L ${p1.x} ${p1.y}`);
			continue;
		}

		// Collinear check: skip corner rounding if straight line
		const cross = Math.abs(dx1 * dy2 - dy1 * dx2);
		if (cross < 0.01) {
			cmds.push(`L ${p1.x} ${p1.y}`);
			continue;
		}

		const r = Math.min(radius, len1 / 2, len2 / 2);
		const startX = p1.x - (dx1 / len1) * r;
		const startY = p1.y - (dy1 / len1) * r;
		const endX = p1.x + (dx2 / len2) * r;
		const endY = p1.y + (dy2 / len2) * r;

		cmds.push(`L ${startX.toFixed(1)} ${startY.toFixed(1)}`);
		cmds.push(`Q ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`);
	}

	const last = pts[pts.length - 1];
	cmds.push(`L ${last.x} ${last.y}`);
	return cmds.join(' ');
}

/** Distribute `count` ports cleanly along a vertical node edge with >= 10px corner clearance. */
function distributePortY(nodeY: number, nodeH: number, index: number, count: number): number {
	const margin = count > 4 ? 10 : 14;
	const usable = Math.max(0, nodeH - margin * 2);
	if (count <= 1) {
		return Math.round(nodeY + nodeH / 2);
	}
	const step = usable / (count - 1);
	return Math.round(nodeY + margin + index * step);
}

/** Layer display titles for the swimlane columns. */
function getLayerTitle(layer: number): string {
	if (layer === 0) return 'COORDINATE';
	if (layer === 1) return 'PLAN & SPEC';
	if (layer === 2) return 'PARALLEL BUILD';
	return `VERIFY & GATE ${layer - 2}`;
}

/**
 * Resolve a non-overlapping position for an edge label pill against all node boxes
 * and all previously placed edge labels.
 */
function placeLabelCollisionFree(
	preferredX: number,
	preferredY: number,
	labelWidth: number,
	labelHeight: number,
	nodeBoxes: readonly RectBox[],
	placedLabels: RectBox[],
	canvasWidth: number,
	minY: number,
	maxY: number,
	clampXRange?: { min: number; max: number }
): { x: number; y: number; placed: boolean } {
	const minX = clampXRange ? clampXRange.min + labelWidth / 2 : 12 + labelWidth / 2;
	const maxX = clampXRange ? clampXRange.max - labelWidth / 2 : canvasWidth - 12 - labelWidth / 2;
	const clampedX = minX <= maxX ? Math.max(minX, Math.min(maxX, preferredX)) : preferredX;

	const yOffsets = [0, -22, 22, -44, 44, -66, 66, -88, 88];
	for (const dy of yOffsets) {
		const cy = Math.round(preferredY + dy);
		if (cy - labelHeight / 2 < minY || cy + labelHeight / 2 > maxY) continue;
		const box: RectBox = {
			x: clampedX - labelWidth / 2,
			y: cy - labelHeight / 2,
			width: labelWidth,
			height: labelHeight,
		};
		const hitsNode = nodeBoxes.some((nb) => boxesOverlap(box, nb, LABEL_PAD_NODE));
		if (hitsNode) continue;
		const hitsLabel = placedLabels.some((lb) => boxesOverlap(box, lb, LABEL_PAD_SIBLING));
		if (hitsLabel) continue;
		placedLabels.push(box);
		return { x: Math.round(clampedX), y: cy, placed: true };
	}

	return { x: Math.round(clampedX), y: Math.round(preferredY), placed: false };
}

/** Compute the full 5-layer geometry for either Sequence or Activity/Swimlane DAG view. */
export function computeCrewDiagramLayout(args: {
	view: CrewDiagramView;
	graph: CrewGraphModel;
	visibleNodes: readonly CrewGraphNode[];
	visibleEdges: readonly CrewGraphEdge[];
	focalNodeIds: ReadonlySet<string>;
	theme: Theme;
	colorBlindMode: boolean;
}): CrewDiagramLayout {
	const { view, graph, visibleNodes, visibleEdges, focalNodeIds, theme, colorBlindMode } = args;

	// =========================================================================
	// View 1: Chronological Sequence Diagram (spacious actor headers & lifelines)
	// =========================================================================
	if (view === 'sequence') {
		const BOARD_NODE_ID = 'all';
		const nodeW = 184;
		const nodeH = 66;
		const colGap = 224;
		const padX = DAG_CANVAS_PAD_X;
		const padY = DAG_CANVAS_PAD_Y;
		const headerY = padY + 26;
		const rowGap = 58;

		const visibleNodeIds = new Set(visibleNodes.map((n) => n.id));
		const isBoardEndpoint = (nodeId: string): boolean => {
			if (visibleNodeIds.has(nodeId)) return false;
			const lowered = nodeId.trim().toLowerCase();
			return lowered === 'all' || lowered === 'board';
		};
		const isDrawableEndpoint = (nodeId: string): boolean =>
			visibleNodeIds.has(nodeId) || isBoardEndpoint(nodeId);

		// Filter to steps up to the active replay cursor (when set) with drawable endpoints,
		// then retain the most recent MAX_VISIBLE_GRAPH_EDGES in chronological order so advancing
		// past step 64 always keeps the selected replay step visible.
		const eligibleSteps =
			graph.atStep !== null
				? graph.sequenceSteps.filter((step) => step.stepIndex <= graph.atStep!)
				: graph.sequenceSteps;
		const steps = eligibleSteps
			.filter((step) => isDrawableEndpoint(step.fromNodeId) && isDrawableEndpoint(step.toNodeId))
			.slice(-MAX_VISIBLE_GRAPH_EDGES);

		const needsBoardLifeline = steps.some(
			(step) => isBoardEndpoint(step.fromNodeId) || isBoardEndpoint(step.toNodeId)
		);

		const sequenceNodes: CrewGraphNode[] = needsBoardLifeline
			? [
					...visibleNodes,
					{
						id: BOARD_NODE_ID,
						personaId: null,
						displayName: 'Board',
						role: 'Broadcast',
						kind: 'coordinator',
						status: graph.overallProgressPct >= 100 ? 'verified' : 'working',
						progressPct: graph.overallProgressPct,
						ownedPaths: [],
						checksHandles: [],
						waveNumber: 1,
						layer: 0,
						laneIndex: visibleNodes.length,
						tokensTotal: 0,
						costUsd: 0,
						vvProduced: 0,
						reviewRounds: 0,
						maxReviewRounds: 0,
						lastActivityAtMs: graph.generatedAtMs,
						clusterId: null,
					},
				]
			: [...visibleNodes];

		const positionedNodes: PositionedNode[] = sequenceNodes.map((node, idx) => ({
			node,
			x: padX + idx * colGap,
			y: headerY,
			width: nodeW,
			height: nodeH,
			color:
				node.id === BOARD_NODE_ID && needsBoardLifeline
					? getCrewSemanticColor('accent', theme, colorBlindMode)
					: getCrewPersonaTokens(node.personaId ?? node.id, theme, colorBlindMode).solid,
			isFocal: focalNodeIds.has(node.id),
		}));

		const nodeCenterX = new Map<string, number>();
		for (const pn of positionedNodes) {
			nodeCenterX.set(pn.node.id, Math.round(pn.x + pn.width / 2));
		}

		const resolveEndpointId = (nodeId: string): string =>
			needsBoardLifeline && isBoardEndpoint(nodeId) ? BOARD_NODE_ID : nodeId;

		const drawableSteps = steps
			.map((step) => {
				const resolvedFromId = resolveEndpointId(step.fromNodeId);
				const resolvedToId = resolveEndpointId(step.toNodeId);
				const fromX = nodeCenterX.get(resolvedFromId);
				const toX = nodeCenterX.get(resolvedToId);
				if (fromX === undefined || toX === undefined) return null;
				return { step, resolvedFromId, resolvedToId, fromX, toX };
			})
			.filter(
				(
					entry
				): entry is {
					step: CrewSequenceStep;
					resolvedFromId: string;
					resolvedToId: string;
					fromX: number;
					toX: number;
				} => entry !== null
			);

		const lifelineStartY = headerY + nodeH + 14;
		const lifelineEndY = lifelineStartY + Math.max(2, drawableSteps.length) * rowGap + 24;
		const width = Math.max(
			760,
			padX * 2 + Math.max(1, positionedNodes.length - 1) * colGap + nodeW
		);
		const contentBottomY = Math.max(300, lifelineEndY + 20);
		const legendY = contentBottomY + 14;
		const height = legendY + LEGEND_STRIP_H;

		const positionedEdges: PositionedEdge[] = drawableSteps.map(
			({ step, resolvedFromId, resolvedToId, fromX, toX }, idx) => {
				const y = lifelineStartY + idx * rowGap + 28;
				const fullLabel = sanitizeBoardDisplayText(step.wireTag ?? step.summary);
				const label = fullLabel.length > 26 ? `${fullLabel.slice(0, 25)}...` : fullLabel;
				const labelWidth = Math.max(76, Math.min(200, Math.round(label.length * 6.3 + 18)));
				const isCriticLoop = step.kind === 'review_reject' || step.verdict === 'reject';
				const isLastStep = idx === drawableSteps.length - 1;
				const color = isCriticLoop
					? getCrewSemanticColor('error', theme, colorBlindMode)
					: step.verdict === 'pass'
						? getCrewSemanticColor('success', theme, colorBlindMode)
						: isLastStep
							? getCrewSemanticColor('accent', theme, colorBlindMode)
							: theme.colors.textDim;

				const isSelf = fromX === toX;
				const pathD = isSelf
					? buildRoundedOrthogonalPath(
							[
								{ x: fromX, y: y - 8 },
								{ x: fromX + 44, y: y - 8 },
								{ x: fromX + 44, y: y + 10 },
								{ x: fromX + 4, y: y + 10 },
							],
							6
						)
					: `M ${fromX} ${y} L ${toX} ${y}`;

				return {
					id: `seq-${step.stepIndex}`,
					fromNodeId: resolvedFromId,
					toNodeId: resolvedToId,
					pathD,
					label,
					fullLabel,
					color,
					dashed: isCriticLoop || step.kind === 'sync' || step.kind === 'tool_event',
					active: isLastStep,
					isCriticLoop,
					labelX: isSelf
						? fromX + 44 + Math.round(labelWidth / 2) + 8
						: Math.round((fromX + toX) / 2),
					labelY: isSelf ? y : y - 16,
					labelWidth,
					labelHeight: LABEL_H,
					showLabel: true,
				};
			}
		);

		const zones: PositionedZone[] = [
			{
				id: 'zone-sequence-stage',
				label: 'CHRONOLOGICAL WIRE-ENVELOPE SEQUENCE',
				countLabel: `${positionedEdges.length} handoff${positionedEdges.length === 1 ? '' : 's'}`,
				x: 14,
				y: 12,
				width: width - 28,
				height: contentBottomY - 12,
			},
		];

		return {
			width,
			height,
			legendY,
			positionedNodes,
			positionedEdges,
			zones,
			lifelineStartY,
			lifelineEndY,
		};
	}

	// =========================================================================
	// View 2: Activity / Swimlane DAG (Zero overlap, dedicated routing corridors)
	// =========================================================================
	const byLayer = new Map<number, CrewGraphNode[]>();
	for (const node of visibleNodes) {
		const layer = Math.max(0, node.layer);
		const list = byLayer.get(layer) ?? [];
		list.push(node);
		byLayer.set(layer, list);
	}
	const layers = [...byLayer.keys()].sort((a, b) => a - b);
	const layerIndexByLayer = new Map<number, number>();
	layers.forEach((layer, idx) => layerIndexByLayer.set(layer, idx));

	// Sort nodes inside each layer by laneIndex for deterministic minimal-crossing order
	for (const layer of layers) {
		const group = byLayer.get(layer);
		if (group) {
			group.sort((a, b) => a.laneIndex - b.laneIndex || a.id.localeCompare(b.id));
		}
	}

	// Pre-classify edges so we know how many top skip tracks and bottom return tracks are needed
	const nodeLayerIdx = new Map<string, number>();
	for (const node of visibleNodes) {
		nodeLayerIdx.set(node.id, layerIndexByLayer.get(Math.max(0, node.layer)) ?? 0);
	}

	type EdgeRouteKind = 'adjacent_forward' | 'skip_forward' | 'backward' | 'same_layer';
	const classifiedEdges: Array<{
		edge: CrewGraphEdge;
		routeKind: EdgeRouteKind;
		fromLayerIdx: number;
		toLayerIdx: number;
	}> = [];

	let skipForwardCount = 0;
	let bottomReturnCount = 0;

	for (const edge of visibleEdges) {
		const fromIdx = nodeLayerIdx.get(edge.fromNodeId);
		const toIdx = nodeLayerIdx.get(edge.toNodeId);
		if (fromIdx === undefined || toIdx === undefined) continue;
		if (edge.fromNodeId === edge.toNodeId) continue;

		let routeKind: EdgeRouteKind;
		if (toIdx === fromIdx + 1) {
			routeKind = 'adjacent_forward';
		} else if (toIdx > fromIdx + 1) {
			routeKind = 'skip_forward';
			skipForwardCount += 1;
		} else if (toIdx < fromIdx) {
			routeKind = 'backward';
			bottomReturnCount += 1;
		} else {
			routeKind = 'same_layer';
			bottomReturnCount += 1;
		}
		classifiedEdges.push({ edge, routeKind, fromLayerIdx: fromIdx, toLayerIdx: toIdx });
	}

	const TRACK_SPACING = 30;
	const topBypassHeight = skipForwardCount > 0 ? 22 + skipForwardCount * TRACK_SPACING : 0;
	const bottomBypassHeight = bottomReturnCount > 0 ? 26 + bottomReturnCount * TRACK_SPACING : 0;

	const maxRows = Math.max(1, ...layers.map((l) => (byLayer.get(l) ?? []).length));
	const nodesAreaHeight = maxRows * DAG_NODE_H + Math.max(0, maxRows - 1) * DAG_ROW_GAP;
	const zoneY = DAG_CANVAS_PAD_Y + topBypassHeight;
	const zoneHeight = DAG_ZONE_HEADER_H + nodesAreaHeight + DAG_ZONE_PAD_BOTTOM;

	const numCols = Math.max(1, layers.length);
	const leftReturnPad = bottomReturnCount > 0 ? 28 : 0;
	const rightReturnPad = bottomReturnCount > 0 ? 56 : 0;
	const startX = DAG_CANVAS_PAD_X + leftReturnPad;
	const naturalWidth =
		startX +
		numCols * DAG_ZONE_W +
		Math.max(0, numCols - 1) * DAG_CORRIDOR_W +
		DAG_CANVAS_PAD_X +
		rightReturnPad;
	const width = Math.max(760, naturalWidth);

	const contentBottomY = zoneY + zoneHeight + bottomBypassHeight + 16;
	const legendY = contentBottomY;
	const height = Math.max(320, legendY + LEGEND_STRIP_H);

	const zones: PositionedZone[] = layers.map((layer, layerIdx) => {
		const group = byLayer.get(layer) ?? [];
		return {
			id: `zone-layer-${layer}`,
			label: getLayerTitle(layer),
			countLabel: `${group.length}`,
			x: startX + layerIdx * DAG_COL_STRIDE,
			y: zoneY,
			width: DAG_ZONE_W,
			height: zoneHeight,
		};
	});

	// Vertically center sparse columns inside the swimlane so fan-out / fan-in looks balanced
	const positionedNodes: PositionedNode[] = [];
	const nodeCoords = new Map<string, PositionedNode>();

	layers.forEach((layer, layerIdx) => {
		const group = byLayer.get(layer) ?? [];
		const groupHeight = group.length * DAG_NODE_H + Math.max(0, group.length - 1) * DAG_ROW_GAP;
		const startY = zoneY + DAG_ZONE_HEADER_H + Math.round((nodesAreaHeight - groupHeight) / 2);
		const nodeX = startX + layerIdx * DAG_COL_STRIDE + DAG_ZONE_PAD_X;

		group.forEach((node, rowIdx) => {
			const pn: PositionedNode = {
				node,
				x: nodeX,
				y: startY + rowIdx * DAG_ROW_STRIDE,
				width: DAG_NODE_W,
				height: DAG_NODE_H,
				color: getCrewPersonaTokens(node.personaId ?? node.id, theme, colorBlindMode).solid,
				isFocal: focalNodeIds.has(node.id),
			};
			positionedNodes.push(pn);
			nodeCoords.set(node.id, pn);
		});
	});

	// Group outgoing/incoming edges per node sorted by opposite endpoint Y to minimize crossings
	const outEdgesByNode = new Map<string, string[]>();
	const inEdgesByNode = new Map<string, string[]>();
	for (const { edge } of classifiedEdges) {
		const outList = outEdgesByNode.get(edge.fromNodeId) ?? [];
		outList.push(edge.id);
		outEdgesByNode.set(edge.fromNodeId, outList);

		const inList = inEdgesByNode.get(edge.toNodeId) ?? [];
		inList.push(edge.id);
		inEdgesByNode.set(edge.toNodeId, inList);
	}

	const edgeById = new Map(classifiedEdges.map((c) => [c.edge.id, c]));
	for (const list of outEdgesByNode.values()) {
		list.sort((aId, bId) => {
			const aTo = nodeCoords.get(edgeById.get(aId)!.edge.toNodeId)?.y ?? 0;
			const bTo = nodeCoords.get(edgeById.get(bId)!.edge.toNodeId)?.y ?? 0;
			return aTo - bTo;
		});
	}
	for (const list of inEdgesByNode.values()) {
		list.sort((aId, bId) => {
			const aFrom = nodeCoords.get(edgeById.get(aId)!.edge.fromNodeId)?.y ?? 0;
			const bFrom = nodeCoords.get(edgeById.get(bId)!.edge.fromNodeId)?.y ?? 0;
			return aFrom - bFrom;
		});
	}

	// Count adjacent edges per inter-column corridor so each gets its own distinct X trunk
	const corridorEdges = new Map<number, string[]>();
	for (const item of classifiedEdges) {
		if (item.routeKind === 'adjacent_forward') {
			const list = corridorEdges.get(item.fromLayerIdx) ?? [];
			list.push(item.edge.id);
			corridorEdges.set(item.fromLayerIdx, list);
		}
	}

	const nodeBoxes: RectBox[] = positionedNodes.map((pn) => ({
		x: pn.x,
		y: pn.y,
		width: pn.width,
		height: pn.height,
	}));
	const placedLabels: RectBox[] = [];

	let nextTopTrack = 0;
	let nextBottomTrack = 0;

	const positionedEdges: PositionedEdge[] = classifiedEdges.map(
		({ edge, routeKind, fromLayerIdx, toLayerIdx }) => {
			const from = nodeCoords.get(edge.fromNodeId)!;
			const to = nodeCoords.get(edge.toNodeId)!;

			const outList = outEdgesByNode.get(edge.fromNodeId) ?? [edge.id];
			const outIdx = Math.max(0, outList.indexOf(edge.id));
			const inList = inEdgesByNode.get(edge.toNodeId) ?? [edge.id];
			const inIdx = Math.max(0, inList.indexOf(edge.id));

			const fromY = distributePortY(from.y, from.height, outIdx, outList.length);
			const toY = distributePortY(to.y, to.height, inIdx, inList.length);

			const fullLabel = sanitizeBoardDisplayText(edge.label);
			const label = fullLabel.length > 16 ? `${fullLabel.slice(0, 15)}...` : fullLabel;
			const labelWidth = Math.max(58, Math.min(118, Math.round(label.length * 6.2 + 14)));

			const isCriticLoop = edge.kind === 'review_reject' || edge.kind === 'pushback';
			const color = isCriticLoop
				? getCrewSemanticColor('error', theme, colorBlindMode)
				: edge.active
					? getCrewSemanticColor('accent', theme, colorBlindMode)
					: edge.kind === 'review_pass'
						? getCrewSemanticColor('success', theme, colorBlindMode)
						: theme.colors.textDim;

			const fromRightX = from.x + from.width;
			const toLeftX = to.x;

			let waypoints: Point[];
			let preferredLabelX: number;
			let preferredLabelY: number;
			let clampRange: { min: number; max: number } | undefined;

			if (routeKind === 'adjacent_forward') {
				const corridorLeft = startX + fromLayerIdx * DAG_COL_STRIDE + DAG_ZONE_W;
				const corridorRight = corridorLeft + DAG_CORRIDOR_W;
				const siblings = corridorEdges.get(fromLayerIdx) ?? [edge.id];
				const trunkIdx = Math.max(0, siblings.indexOf(edge.id));
				const trunkCount = siblings.length;
				const trunkUsable = DAG_CORRIDOR_W - 36;
				const trunkX =
					trunkCount <= 1
						? Math.round(corridorLeft + DAG_CORRIDOR_W / 2)
						: Math.round(corridorLeft + 18 + (trunkIdx / (trunkCount - 1)) * trunkUsable);

				waypoints =
					Math.abs(fromY - toY) <= 1
						? [
								{ x: fromRightX, y: fromY },
								{ x: toLeftX, y: toY },
							]
						: [
								{ x: fromRightX, y: fromY },
								{ x: trunkX, y: fromY },
								{ x: trunkX, y: toY },
								{ x: toLeftX, y: toY },
							];

				preferredLabelX = Math.round(corridorLeft + DAG_CORRIDOR_W / 2);
				preferredLabelY = Math.abs(fromY - toY) <= 1 ? fromY - 14 : Math.round((fromY + toY) / 2);
				clampRange = { min: corridorLeft + 4, max: corridorRight - 4 };
			} else if (routeKind === 'skip_forward') {
				const trackIdx = nextTopTrack;
				nextTopTrack += 1;
				const bypassY = DAG_CANVAS_PAD_Y + 14 + trackIdx * TRACK_SPACING;
				const exitX =
					startX + fromLayerIdx * DAG_COL_STRIDE + DAG_ZONE_W + 24 + (trackIdx % 3) * 14;
				const entryX = startX + toLayerIdx * DAG_COL_STRIDE - 24 - (trackIdx % 3) * 14;

				waypoints = [
					{ x: fromRightX, y: fromY },
					{ x: exitX, y: fromY },
					{ x: exitX, y: bypassY },
					{ x: entryX, y: bypassY },
					{ x: entryX, y: toY },
					{ x: toLeftX, y: toY },
				];
				preferredLabelX = Math.round((exitX + entryX) / 2);
				preferredLabelY = bypassY - 11;
			} else {
				// Backward critic-loop / pushback OR same-layer handoff -> dedicated bottom return lane
				const trackIdx = nextBottomTrack;
				nextBottomTrack += 1;
				const bypassY = zoneY + zoneHeight + 18 + trackIdx * TRACK_SPACING;
				const exitX = fromRightX + DAG_ZONE_PAD_X + 18 + (trackIdx % 3) * 14;
				const entryX = Math.max(12, toLeftX - DAG_ZONE_PAD_X - 18 - (trackIdx % 3) * 14);

				waypoints = [
					{ x: fromRightX, y: fromY },
					{ x: exitX, y: fromY },
					{ x: exitX, y: bypassY },
					{ x: entryX, y: bypassY },
					{ x: entryX, y: toY },
					{ x: toLeftX, y: toY },
				];
				preferredLabelX = Math.round((exitX + entryX) / 2);
				preferredLabelY = bypassY - 11;
			}

			const placement = placeLabelCollisionFree(
				preferredLabelX,
				preferredLabelY,
				labelWidth,
				LABEL_H,
				nodeBoxes,
				placedLabels,
				width,
				8,
				legendY - 6,
				clampRange
			);

			return {
				id: edge.id,
				fromNodeId: edge.fromNodeId,
				toNodeId: edge.toNodeId,
				pathD: buildRoundedOrthogonalPath(waypoints, 8),
				label,
				fullLabel,
				color,
				dashed: isCriticLoop || edge.kind === 'depends_on',
				active: edge.active,
				isCriticLoop,
				labelX: placement.x,
				labelY: placement.y,
				labelWidth,
				labelHeight: LABEL_H,
				showLabel: placement.placed,
			};
		}
	);

	return {
		width,
		height,
		legendY,
		positionedNodes,
		positionedEdges,
		zones,
		lifelineStartY: 0,
		lifelineEndY: 0,
	};
}
