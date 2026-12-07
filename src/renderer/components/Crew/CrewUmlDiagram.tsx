/**
 * CrewUmlDiagram - Declarative 5-layer React JSX `<svg>` UML interaction & DAG diagram.
 *
 * Security & Design Invariants:
 * - Strictly declarative React JSX `<svg>` primitives (zero raw HTML injection or loose Mermaid DOM rendering).
 * - Zero hardcoded hex colors: strictly `theme.colors.*` + `COLORBLIND_AGENT_PALETTE` /
 *   `COLORBLIND_STATUS_COLORS`.
 * - Switchable between Sequence View (chronological wire-envelope handoffs) and
 *   Activity/Swimlane DAG (parallel disjoint slices + verifier gates + critic-loop warnings).
 * - Overview auto-clustering (`<= 9` nodes / `<= 12` connectors) and expanded hard cap
 *   (`32` nodes / `64` edges with `+N omitted` overflow cluster pill).
 * - Interactive Time-Travel Replay Scrubber (`atStep`), fullscreen `ZOOM_VIEWER`,
 *   `.svg` / `.mmd` exports (honoring `sanitizedShareMode`), keyboard navigation,
 *   `prefers-reduced-motion` support, and all 5 UI states (`empty`, `loading`, `partial`,
 *   `populated`, `error`).
 */

import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
	AlertTriangle,
	Download,
	Expand,
	GitBranch,
	History,
	Layers,
	ListTree,
	Maximize2,
	Play,
	RefreshCw,
	SkipBack,
	SkipForward,
	Sparkles,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewGraphEdge,
	CrewGraphModel,
	CrewGraphNode,
	CrewSequenceStep,
} from '../../../shared/crew/types';
import {
	MAX_VISIBLE_GRAPH_EDGES,
	MAX_VISIBLE_GRAPH_NODES,
	OVERVIEW_CLUSTER_MAX_EDGES,
	OVERVIEW_CLUSTER_MAX_NODES,
} from '../../../shared/crew/constants';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SkeletonBox } from '../ui/SkeletonBox';
import { ChartErrorBoundary } from '../widgets';
import { openZoomViewer } from '../ZoomViewer';
import type { CrewDiagramView } from '../../stores/crewStore';
import {
	CrewPausedIcon,
	getCrewNodeStatusVisual,
	getCrewPersonaColor,
	getCrewSemanticColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewUmlDiagramProps {
	theme: Theme;
	colorBlindMode: boolean;
	graph: CrewGraphModel | null;
	view: CrewDiagramView;
	onViewChange: (view: CrewDiagramView) => void;
	selectedNodeId: string | null;
	onSelectNode: (nodeId: string) => void;
	atStep: number | null;
	onAtStepChange: (step: number | null) => void;
	onExport?: (format: 'svg' | 'mermaid') => void;
	onJumpToTab?: (node: CrewGraphNode) => void;
	onOpenDossier?: (personaId: string) => void;
	onStartSampleRun?: () => void;
	onRetry?: () => void;
	loading?: boolean;
	error?: string | null;
	partialNotice?: string | null;
	sanitizedShareMode?: boolean;
	isSampleRun?: boolean;
	paused?: boolean;
}

interface PositionedNode {
	node: CrewGraphNode;
	x: number;
	y: number;
	width: number;
	height: number;
	color: string;
	isFocal: boolean;
	isCluster?: boolean;
	omittedCount?: number;
}

interface PositionedEdge {
	id: string;
	fromX: number;
	fromY: number;
	toX: number;
	toY: number;
	label: string;
	color: string;
	dashed: boolean;
	active: boolean;
	isCriticLoop: boolean;
	labelX: number;
	labelY: number;
	labelWidth: number;
}

function usePrefersReducedMotion(): boolean {
	const [reduced, setReduced] = useState(false);

	useEffect(() => {
		if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
		const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
		setReduced(mq.matches);
		const listener = (event: MediaQueryListEvent) => setReduced(event.matches);
		if (typeof mq.addEventListener === 'function') {
			mq.addEventListener('change', listener);
			return () => mq.removeEventListener('change', listener);
		}
		return undefined;
	}, []);

	return reduced;
}

/** Build a capped/clustered node & edge slice respecting Overview (9/12) and Expanded (32/64) caps. */
function applyDensityGuardrails(
	graph: CrewGraphModel,
	expandedMode: boolean
): {
	visibleNodes: CrewGraphNode[];
	visibleEdges: CrewGraphEdge[];
	clusteredCount: number;
	omittedNodeCount: number;
	omittedEdgeCount: number;
	autoClustered: boolean;
} {
	const exceedsOverview =
		graph.nodes.length > OVERVIEW_CLUSTER_MAX_NODES ||
		graph.edges.length > OVERVIEW_CLUSTER_MAX_EDGES;
	const autoClustered = !expandedMode && exceedsOverview;

	const nodeCap = autoClustered ? OVERVIEW_CLUSTER_MAX_NODES : MAX_VISIBLE_GRAPH_NODES;
	const edgeCap = autoClustered ? OVERVIEW_CLUSTER_MAX_EDGES : MAX_VISIBLE_GRAPH_EDGES;

	// Prioritize active/working/blocked nodes first, preserving deterministic order.
	const sortedNodes = [...graph.nodes].sort((a, b) => {
		const score = (n: CrewGraphNode) => {
			if (n.status === 'blocked' || n.status === 'failed' || n.status === 'changes_requested') {
				return 0;
			}
			if (n.status === 'working' || n.status === 'in_review' || n.status === 'dispatched') {
				return 1;
			}
			if (n.kind === 'coordinator') return 2;
			return 3;
		};
		const diff = score(a) - score(b);
		if (diff !== 0) return diff;
		return a.laneIndex - b.laneIndex;
	});

	const keptNodes = sortedNodes.slice(0, nodeCap);
	const keptIds = new Set(keptNodes.map((n) => n.id));
	const clusteredNodesCount = Math.max(0, graph.nodes.length - keptNodes.length);
	const omittedNodeCount = clusteredNodesCount + graph.truncated.nodesOmitted;

	const eligibleEdges = graph.edges.filter(
		(e) => keptIds.has(e.fromNodeId) && keptIds.has(e.toNodeId)
	);
	const keptEdges = eligibleEdges.slice(0, edgeCap);
	const omittedEdgeCount =
		Math.max(0, graph.edges.length - keptEdges.length) + graph.truncated.edgesOmitted;

	return {
		visibleNodes: keptNodes,
		visibleEdges: keptEdges,
		clusteredCount: clusteredNodesCount,
		omittedNodeCount,
		omittedEdgeCount,
		autoClustered,
	};
}

function CrewUmlSvgCanvas({
	theme,
	colorBlindMode,
	graph,
	view,
	selectedNodeId,
	onSelectNode,
	expandedMode,
	onToggleExpanded,
	paused,
	reducedMotion,
	svgRef,
}: {
	theme: Theme;
	colorBlindMode: boolean;
	graph: CrewGraphModel;
	view: CrewDiagramView;
	selectedNodeId: string | null;
	onSelectNode: (nodeId: string) => void;
	expandedMode: boolean;
	onToggleExpanded: () => void;
	paused: boolean;
	reducedMotion: boolean;
	svgRef: React.RefObject<SVGSVGElement>;
}) {
	const nodeRefs = useRef<Map<string, SVGGElement>>(new Map());

	const { visibleNodes, visibleEdges, omittedNodeCount, omittedEdgeCount, autoClustered } = useMemo(
		() => applyDensityGuardrails(graph, expandedMode),
		[graph, expandedMode]
	);

	// Limit focal accent to at most 2 currently active nodes so visual hierarchy pops.
	const focalNodeIds = useMemo(() => {
		const ids: string[] = [];
		for (const node of visibleNodes) {
			if (
				node.status === 'working' ||
				node.status === 'in_review' ||
				node.status === 'changes_requested' ||
				node.status === 'blocked'
			) {
				ids.push(node.id);
				if (ids.length >= 2) break;
			}
		}
		return new Set(ids);
	}, [visibleNodes]);

	const animate = !paused && !reducedMotion;

	const layout = useMemo(() => {
		const nodeW = 148;
		const nodeH = 54;
		const padX = 28;
		const padY = 24;

		if (view === 'sequence') {
			const colGap = 176;
			const headerY = padY;
			const steps = graph.sequenceSteps.slice(0, MAX_VISIBLE_GRAPH_EDGES);
			const rowGap = 54;
			const lifelineStartY = headerY + nodeH + 12;
			const lifelineEndY = lifelineStartY + Math.max(2, steps.length) * rowGap + 24;
			const width = Math.max(640, padX * 2 + Math.max(1, visibleNodes.length) * colGap);
			const height = Math.max(300, lifelineEndY + padY);

			const positionedNodes: PositionedNode[] = visibleNodes.map((node, idx) => ({
				node,
				x: padX + idx * colGap,
				y: headerY,
				width: nodeW,
				height: nodeH,
				color: getCrewPersonaColor(idx, theme, colorBlindMode),
				isFocal: focalNodeIds.has(node.id),
			}));

			const nodeCenterX = new Map<string, number>();
			for (const pn of positionedNodes) {
				nodeCenterX.set(pn.node.id, pn.x + pn.width / 2);
			}

			const positionedEdges: PositionedEdge[] = steps
				.map((step: CrewSequenceStep, idx: number) => {
					const fromX = nodeCenterX.get(step.fromNodeId);
					const toX = nodeCenterX.get(step.toNodeId);
					if (fromX === undefined || toX === undefined) return null;
					const y = lifelineStartY + idx * rowGap + 20;
					const rawLabel = sanitizeBoardDisplayText(step.wireTag ?? step.summary);
					const label = rawLabel.length > 30 ? `${rawLabel.slice(0, 29)}...` : rawLabel;
					const labelWidth = Math.max(76, Math.min(220, label.length * 6.4 + 16));
					const isCriticLoop = step.kind === 'review_reject' || step.verdict === 'reject';
					const isLastStep = idx === steps.length - 1;
					const color = isCriticLoop
						? getCrewSemanticColor('error', theme, colorBlindMode)
						: step.verdict === 'pass'
							? getCrewSemanticColor('success', theme, colorBlindMode)
							: isLastStep
								? getCrewSemanticColor('accent', theme, colorBlindMode)
								: theme.colors.textDim;

					return {
						id: `seq-${step.stepIndex}`,
						fromX,
						fromY: y,
						toX: fromX === toX ? toX + 36 : toX,
						toY: y,
						label,
						color,
						dashed: isCriticLoop || step.kind === 'sync',
						active: isLastStep,
						isCriticLoop,
						labelX: (fromX + (fromX === toX ? toX + 36 : toX)) / 2,
						labelY: y,
						labelWidth,
					};
				})
				.filter((edge): edge is PositionedEdge => edge !== null);

			const zones = [
				{
					id: 'zone-sequence-stage',
					label: 'Chronological Wire-Envelope Sequence',
					x: 12,
					y: 12,
					width: width - 24,
					height: height - 24,
				},
			];

			return {
				width,
				height,
				positionedNodes,
				positionedEdges,
				zones,
				lifelineStartY,
				lifelineEndY,
			};
		}

		// Activity / Swimlane DAG view: layers left-to-right, parallel slices stacked in swimlanes.
		const byLayer = new Map<number, CrewGraphNode[]>();
		for (const node of visibleNodes) {
			const layer = Math.max(0, node.layer);
			const list = byLayer.get(layer) ?? [];
			list.push(node);
			byLayer.set(layer, list);
		}
		const layers = [...byLayer.keys()].sort((a, b) => a - b);
		const colWidth = 220;
		const rowHeight = 86;
		const maxRows = Math.max(1, ...layers.map((l) => (byLayer.get(l) ?? []).length));
		const width = Math.max(680, padX * 2 + Math.max(1, layers.length) * colWidth);
		const height = Math.max(300, padY * 2 + 36 + maxRows * rowHeight);

		const zones = layers.map((layer, layerIdx) => ({
			id: `zone-layer-${layer}`,
			label:
				layer === 0
					? 'Coordinate'
					: layer === 1
						? 'Plan & Spec'
						: layer === 2
							? 'Parallel Disjoint Build'
							: `Verify & Gate ${layer - 2}`,
			x: padX - 10 + layerIdx * colWidth,
			y: padY,
			width: colWidth - 18,
			height: height - padY * 2,
		}));

		const positionedNodes: PositionedNode[] = [];
		const nodeCoords = new Map<string, PositionedNode>();

		layers.forEach((layer, layerIdx) => {
			const group = byLayer.get(layer) ?? [];
			group.forEach((node, rowIdx) => {
				const pn: PositionedNode = {
					node,
					x: padX + layerIdx * colWidth + 14,
					y: padY + 34 + rowIdx * rowHeight,
					width: nodeW,
					height: nodeH,
					color: getCrewPersonaColor(node.laneIndex, theme, colorBlindMode),
					isFocal: focalNodeIds.has(node.id),
				};
				positionedNodes.push(pn);
				nodeCoords.set(node.id, pn);
			});
		});

		// Shared-edge port offset (>= 12px spacing, >= 8px corner clearance).
		const outgoingCounts = new Map<string, number>();
		const positionedEdges: PositionedEdge[] = visibleEdges
			.map((edge) => {
				const from = nodeCoords.get(edge.fromNodeId);
				const to = nodeCoords.get(edge.toNodeId);
				if (!from || !to) return null;

				const portIndex = outgoingCounts.get(edge.fromNodeId) ?? 0;
				outgoingCounts.set(edge.fromNodeId, portIndex + 1);
				const portOffset = ((portIndex % 3) - 1) * 12;

				const fromX = from.x + from.width;
				const fromY = Math.max(
					from.y + 8,
					Math.min(from.y + from.height - 8, from.y + from.height / 2 + portOffset)
				);
				const toX = to.x;
				const toY = Math.max(
					to.y + 8,
					Math.min(to.y + to.height - 8, to.y + to.height / 2 + portOffset)
				);
				const rawLabel = sanitizeBoardDisplayText(edge.label);
				const label = rawLabel.length > 22 ? `${rawLabel.slice(0, 21)}...` : rawLabel;
				const labelWidth = Math.max(64, Math.min(168, label.length * 6.2 + 14));
				const isCriticLoop = edge.kind === 'review_reject' || edge.kind === 'pushback';
				const color = isCriticLoop
					? getCrewSemanticColor('error', theme, colorBlindMode)
					: edge.active
						? getCrewSemanticColor('accent', theme, colorBlindMode)
						: edge.kind === 'review_pass'
							? getCrewSemanticColor('success', theme, colorBlindMode)
							: theme.colors.textDim;

				return {
					id: edge.id,
					fromX,
					fromY,
					toX,
					toY,
					label,
					color,
					dashed: isCriticLoop || edge.kind === 'depends_on',
					active: edge.active,
					isCriticLoop,
					labelX: (fromX + toX) / 2,
					labelY: (fromY + toY) / 2,
					labelWidth,
				};
			})
			.filter((edge): edge is PositionedEdge => edge !== null);

		return {
			width,
			height,
			positionedNodes,
			positionedEdges,
			zones,
			lifelineStartY: 0,
			lifelineEndY: 0,
		};
	}, [view, graph.sequenceSteps, visibleNodes, visibleEdges, theme, colorBlindMode, focalNodeIds]);

	const handleContainerKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLDivElement>) => {
			const target = event.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
			) {
				return;
			}
			const ids = layout.positionedNodes.map((pn) => pn.node.id);
			if (ids.length === 0) return;

			if (
				event.key === 'ArrowRight' ||
				event.key === 'ArrowDown' ||
				event.key === 'ArrowLeft' ||
				event.key === 'ArrowUp'
			) {
				event.preventDefault();
				const currentIdx = selectedNodeId ? ids.indexOf(selectedNodeId) : -1;
				const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1;
				const nextIdx =
					currentIdx === -1
						? delta > 0
							? 0
							: ids.length - 1
						: (currentIdx + delta + ids.length) % ids.length;
				const nextId = ids[nextIdx];
				onSelectNode(nextId);
				nodeRefs.current.get(nextId)?.focus();
			}
		},
		[layout.positionedNodes, selectedNodeId, onSelectNode]
	);

	return (
		<div
			className="relative overflow-auto rounded-lg border outline-none"
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
				minHeight: 280,
			}}
			tabIndex={-1}
			onKeyDown={handleContainerKeyDown}
			data-testid="crew-uml-canvas-container"
		>
			{/* Cluster / Overflow banner */}
			{(autoClustered || omittedNodeCount > 0 || omittedEdgeCount > 0) && (
				<div
					className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b text-2xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-uml-overflow-banner"
				>
					<span className="inline-flex items-center gap-1.5">
						<Layers className="w-3 h-3" aria-hidden="true" />
						{autoClustered
							? `Overview mode (${OVERVIEW_CLUSTER_MAX_NODES} nodes / ${OVERVIEW_CLUSTER_MAX_EDGES} edges cap)`
							: `Expanded cap (${MAX_VISIBLE_GRAPH_NODES} nodes / ${MAX_VISIBLE_GRAPH_EDGES} edges)`}
						{omittedNodeCount > 0 && (
							<span
								className="px-1.5 py-0.5 rounded border font-semibold"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="crew-uml-overflow-pill"
							>
								+{omittedNodeCount} omitted
							</span>
						)}
						{omittedEdgeCount > 0 && <span>({omittedEdgeCount} edges folded)</span>}
					</span>
					{(autoClustered || expandedMode) && (
						<button
							type="button"
							onClick={onToggleExpanded}
							className="px-2 py-0.5 rounded border text-2xs font-medium"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-uml-cluster-toggle"
						>
							{expandedMode ? 'Collapse to Overview' : 'Expand Phase Clusters'}
						</button>
					)}
				</div>
			)}

			<svg
				ref={svgRef}
				data-hipster-diagram="1"
				data-diagram-view={view}
				data-reduced-motion={reducedMotion ? 'true' : 'false'}
				data-paused={paused ? 'true' : 'false'}
				width={layout.width}
				height={layout.height}
				viewBox={`0 0 ${layout.width} ${layout.height}`}
				role="img"
				aria-label={`Crew ${view === 'sequence' ? 'Sequence' : 'Activity DAG'} diagram`}
				className="block max-w-none select-none"
			>
				<defs>
					<marker
						id="crew-arrow-default"
						viewBox="0 0 10 10"
						refX="9"
						refY="5"
						markerWidth="6"
						markerHeight="6"
						orient="auto-start-reverse"
					>
						<path d="M 0 1 L 10 5 L 0 9 z" fill={theme.colors.textDim} />
					</marker>
					<marker
						id="crew-arrow-accent"
						viewBox="0 0 10 10"
						refX="9"
						refY="5"
						markerWidth="6"
						markerHeight="6"
						orient="auto-start-reverse"
					>
						<path
							d="M 0 1 L 10 5 L 0 9 z"
							fill={getCrewSemanticColor('accent', theme, colorBlindMode)}
						/>
					</marker>
					<marker
						id="crew-arrow-error"
						viewBox="0 0 10 10"
						refX="9"
						refY="5"
						markerWidth="6"
						markerHeight="6"
						orient="auto-start-reverse"
					>
						<path
							d="M 0 1 L 10 5 L 0 9 z"
							fill={getCrewSemanticColor('error', theme, colorBlindMode)}
						/>
					</marker>
				</defs>

				{/* Layer 1: background */}
				<g data-layer="background">
					<rect
						x={0}
						y={0}
						width={layout.width}
						height={layout.height}
						fill={theme.colors.bgMain}
					/>
					{Array.from({ length: Math.ceil(layout.width / 32) }, (_, i) => (
						<line
							key={`gx-${i}`}
							x1={i * 32}
							y1={0}
							x2={i * 32}
							y2={layout.height}
							stroke={theme.colors.border}
							strokeOpacity={0.2}
							strokeWidth={1}
						/>
					))}
					{Array.from({ length: Math.ceil(layout.height / 32) }, (_, i) => (
						<line
							key={`gy-${i}`}
							x1={0}
							y1={i * 32}
							x2={layout.width}
							y2={i * 32}
							stroke={theme.colors.border}
							strokeOpacity={0.2}
							strokeWidth={1}
						/>
					))}
				</g>

				{/* Layer 2: zones (swimlanes & sequence lifelines) */}
				<g data-layer="zones">
					{layout.zones.map((zone) => (
						<g key={zone.id}>
							<rect
								x={zone.x}
								y={zone.y}
								width={zone.width}
								height={zone.height}
								rx={8}
								fill={theme.colors.bgSidebar}
								stroke={theme.colors.border}
								strokeWidth={1}
							/>
							<text
								x={zone.x + 12}
								y={zone.y + 18}
								fill={theme.colors.textDim}
								fontSize={10}
								fontWeight={600}
								fontFamily="ui-sans-serif, system-ui, sans-serif"
							>
								{zone.label}
							</text>
						</g>
					))}
					{view === 'sequence' &&
						layout.positionedNodes.map((pn) => (
							<line
								key={`lifeline-${pn.node.id}`}
								x1={pn.x + pn.width / 2}
								y1={layout.lifelineStartY}
								x2={pn.x + pn.width / 2}
								y2={layout.lifelineEndY}
								stroke={theme.colors.border}
								strokeDasharray="4 4"
								strokeWidth={1}
							/>
						))}
				</g>

				{/* Layer 3: arrows (orthogonal/stepped connectors) */}
				<g data-layer="arrows">
					{layout.positionedEdges.map((edge) => {
						const midX = (edge.fromX + edge.toX) / 2;
						const pathD =
							view === 'sequence'
								? `M ${edge.fromX} ${edge.fromY} L ${edge.toX} ${edge.toY}`
								: `M ${edge.fromX} ${edge.fromY} L ${midX} ${edge.fromY} L ${midX} ${edge.toY} L ${edge.toX} ${edge.toY}`;
						const markerEnd = edge.isCriticLoop
							? 'url(#crew-arrow-error)'
							: edge.active
								? 'url(#crew-arrow-accent)'
								: 'url(#crew-arrow-default)';

						return (
							<g key={edge.id} data-edge-active={edge.active ? 'true' : 'false'}>
								<path
									d={pathD}
									fill="none"
									stroke={edge.color}
									strokeWidth={edge.active ? 2 : 1.25}
									strokeDasharray={edge.dashed ? '5 4' : edge.active && animate ? '6 4' : undefined}
									markerEnd={markerEnd}
								/>
							</g>
						);
					})}
				</g>

				{/* Layer 4: arrow-label masks (opaque rect behind wire-envelope text) */}
				<g data-layer="arrow-label-masks">
					{layout.positionedEdges.map((edge) => (
						<g key={`mask-${edge.id}`}>
							<rect
								x={edge.labelX - edge.labelWidth / 2}
								y={edge.labelY - 10}
								width={edge.labelWidth}
								height={20}
								rx={4}
								fill={theme.colors.bgMain}
								stroke={edge.active ? edge.color : theme.colors.border}
								strokeWidth={edge.active ? 1.25 : 0.75}
							/>
							<text
								x={edge.labelX}
								y={edge.labelY + 3.5}
								textAnchor="middle"
								fill={edge.active || edge.isCriticLoop ? edge.color : theme.colors.textDim}
								fontSize={10}
								fontWeight={edge.active ? 600 : 500}
								fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
							>
								{edge.label}
							</text>
						</g>
					))}
				</g>

				{/* Layer 5: nodes (clickable, keyboard-focusable SVG cards) */}
				<g data-layer="nodes">
					{layout.positionedNodes.map((pn) => {
						const isSelected = selectedNodeId === pn.node.id;
						const statusVisual = getCrewNodeStatusVisual(pn.node.status, theme, colorBlindMode);
						const isBottleneck = pn.node.reviewRounds >= 2;
						const strokeColor = isSelected
							? theme.colors.accent
							: pn.isFocal
								? theme.colors.accent
								: theme.colors.border;
						const strokeWidth = isSelected || pn.isFocal ? 2 : 1;

						return (
							<g
								key={pn.node.id}
								ref={(el) => {
									if (el) nodeRefs.current.set(pn.node.id, el);
									else nodeRefs.current.delete(pn.node.id);
								}}
								transform={`translate(${pn.x}, ${pn.y})`}
								tabIndex={0}
								role="button"
								aria-label={`${pn.node.displayName}, ${pn.node.role}, ${statusVisual.label}, ${Math.round(pn.node.progressPct)}%`}
								aria-pressed={isSelected}
								onClick={() => onSelectNode(pn.node.id)}
								onKeyDown={(e) => {
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										onSelectNode(pn.node.id);
									}
								}}
								className="cursor-pointer outline-none"
								data-testid={`crew-uml-node-${pn.node.id}`}
							>
								<rect
									x={0}
									y={0}
									width={pn.width}
									height={pn.height}
									rx={8}
									fill={theme.colors.bgActivity}
									stroke={strokeColor}
									strokeWidth={strokeWidth}
								/>
								{/* Top squad/lane indicator bar */}
								<rect x={1} y={1} width={pn.width - 2} height={4} rx={2} fill={pn.color} />

								<text
									x={10}
									y={21}
									fill={theme.colors.textMain}
									fontSize={11}
									fontWeight={700}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{pn.node.displayName.length > 16
										? `${pn.node.displayName.slice(0, 15)}...`
										: pn.node.displayName}
								</text>

								<text
									x={10}
									y={35}
									fill={theme.colors.textDim}
									fontSize={9.5}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{pn.node.role.length > 19 ? `${pn.node.role.slice(0, 18)}...` : pn.node.role}
								</text>

								{/* Status text + progress */}
								<text
									x={10}
									y={48}
									fill={statusVisual.color}
									fontSize={9}
									fontWeight={600}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{statusVisual.label} {Math.round(pn.node.progressPct)}%
								</text>

								{/* Critic-loop bottleneck pill or reduced-motion ACTIVE badge */}
								{isBottleneck ? (
									<g transform={`translate(${pn.width - 42}, 36)`}>
										<rect
											x={0}
											y={0}
											width={36}
											height={13}
											rx={3}
											fill={theme.colors.bgMain}
											stroke={getCrewSemanticColor('error', theme, colorBlindMode)}
											strokeWidth={1}
										/>
										<text
											x={18}
											y={9.5}
											textAnchor="middle"
											fill={getCrewSemanticColor('error', theme, colorBlindMode)}
											fontSize={8}
											fontWeight={700}
											fontFamily="ui-monospace, monospace"
										>
											R{pn.node.reviewRounds}/{pn.node.maxReviewRounds}
										</text>
									</g>
								) : pn.isFocal && (reducedMotion || paused) ? (
									<g transform={`translate(${pn.width - 48}, 36)`}>
										<rect x={0} y={0} width={42} height={13} rx={3} fill={theme.colors.accent} />
										<text
											x={21}
											y={9.5}
											textAnchor="middle"
											fill={theme.colors.accentForeground}
											fontSize={8}
											fontWeight={700}
											fontFamily="ui-sans-serif, sans-serif"
										>
											ACTIVE
										</text>
									</g>
								) : null}
							</g>
						);
					})}
				</g>
			</svg>
		</div>
	);
}

export function CrewUmlDiagram({
	theme,
	colorBlindMode,
	graph,
	view,
	onViewChange,
	selectedNodeId,
	onSelectNode,
	atStep,
	onAtStepChange,
	onExport,
	onJumpToTab,
	onOpenDossier,
	onStartSampleRun,
	onRetry,
	loading = false,
	error = null,
	partialNotice = null,
	sanitizedShareMode = false,
	isSampleRun = false,
	paused = false,
}: CrewUmlDiagramProps) {
	const svgRef = useRef<SVGSVGElement>(null);
	const [expandedMode, setExpandedMode] = useState(false);
	const reducedMotion = usePrefersReducedMotion();

	const totalSteps = graph?.totalSteps ?? 0;
	const currentStepValue = atStep === null ? Math.max(0, totalSteps - 1) : atStep;

	const handleZoom = useCallback(() => {
		if (!svgRef.current) return;
		openZoomViewer(
			svgRef.current,
			`Crew ${view === 'sequence' ? 'Sequence' : 'Activity DAG'} Diagram`
		);
	}, [view]);

	const selectedNode = useMemo(
		() => graph?.nodes.find((n) => n.id === selectedNodeId) ?? null,
		[graph, selectedNodeId]
	);

	// State 1: Loading (zero CLS skeleton matching canvas bounds)
	if (loading && !graph) {
		return (
			<div
				className="rounded-lg border p-4 space-y-3"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					minHeight: 340,
				}}
				aria-busy="true"
				data-testid="crew-uml-loading"
			>
				<div className="flex items-center justify-between">
					<SkeletonBox theme={theme} style={{ width: 180, height: 24 }} />
					<SkeletonBox theme={theme} style={{ width: 220, height: 24 }} />
				</div>
				<SkeletonBox theme={theme} style={{ width: '100%', height: 260 }} />
			</div>
		);
	}

	// State 2: Error (plain-English recovery, zero stack dump)
	if (error) {
		return (
			<div
				className="rounded-lg border p-5 flex flex-col items-center justify-center text-center gap-3"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					minHeight: 280,
				}}
				role="alert"
				data-testid="crew-uml-error"
			>
				<AlertTriangle
					className="w-6 h-6"
					style={{ color: getCrewSemanticColor('error', theme, colorBlindMode) }}
					aria-hidden="true"
				/>
				<div className="space-y-1 max-w-md">
					<h3 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
						Could not project Crew interaction diagram
					</h3>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						{sanitizeBoardDisplayText(error)}
					</p>
				</div>
				{onRetry && (
					<button
						type="button"
						onClick={onRetry}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						data-testid="crew-uml-retry-btn"
					>
						<RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
						Retry Projection
					</button>
				)}
			</div>
		);
	}

	// State 3: Empty (0 active tasks -> offer sandboxed Sample Run preview)
	if (!graph || graph.nodes.length === 0) {
		return (
			<div
				className="rounded-lg border p-6 flex flex-col items-center justify-center text-center gap-3"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					minHeight: 280,
				}}
				data-testid="crew-uml-empty"
			>
				<GitBranch className="w-7 h-7" style={{ color: theme.colors.textDim }} aria-hidden="true" />
				<div className="space-y-1 max-w-md">
					<h3 className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
						No active Crew FlashMob or task graph yet
					</h3>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						Start a Crew run in any watched workspace to watch live wire-envelope handoffs, disjoint
						slices, and verifier gates appear here in real time.
					</p>
				</div>
				{onStartSampleRun && (
					<button
						type="button"
						onClick={onStartSampleRun}
						className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-medium"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
						data-testid="crew-uml-sample-btn"
					>
						<Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
						Preview Sample Run
					</button>
				)}
			</div>
		);
	}

	// State 4 & 5: Populated (with optional Partial board-only notice)
	return (
		<ChartErrorBoundary theme={theme} chartName="Crew UML Diagram" onRetry={onRetry}>
			<div className="space-y-2.5" data-testid="crew-uml-diagram">
				{/* Partial mode or board parse warning */}
				{(partialNotice || graph.boardParseWarning) && (
					<div
						className="flex items-center gap-2 px-3 py-1.5 rounded border text-xs"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						data-testid="crew-uml-partial-banner"
					>
						<AlertTriangle
							className="w-3.5 h-3.5 shrink-0"
							style={{ color: getCrewSemanticColor('warning', theme, colorBlindMode) }}
							aria-hidden="true"
						/>
						<span>{sanitizeBoardDisplayText(partialNotice ?? graph.boardParseWarning ?? '')}</span>
					</div>
				)}

				{/* Toolbar: view toggle, replay status, zoom & export */}
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex items-center gap-2">
						<SegmentedControl<CrewDiagramView>
							value={view}
							onChange={onViewChange}
							theme={theme}
							ariaLabel="UML diagram view mode"
							testId="crew-uml-view-toggle"
							options={[
								{
									value: 'sequence',
									label: 'Sequence View',
									shortLabel: 'Sequence',
									icon: <ListTree className="w-3.5 h-3.5" aria-hidden="true" />,
								},
								{
									value: 'activity',
									label: 'Activity / Swimlane DAG',
									shortLabel: 'Activity',
									icon: <GitBranch className="w-3.5 h-3.5" aria-hidden="true" />,
								},
							]}
						/>
						{isSampleRun && (
							<span
								className="px-1.5 py-0.5 rounded border text-2xs font-semibold"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.accent,
									color: theme.colors.accent,
								}}
								data-testid="crew-sample-badge"
							>
								Sample
							</span>
						)}
						{paused && (
							<span
								className="inline-flex items-center gap-1 text-2xs"
								style={{ color: theme.colors.textDim }}
							>
								<CrewPausedIcon color={theme.colors.textDim} />
								Paused
							</span>
						)}
					</div>

					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={handleZoom}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							title="Open fullscreen zoom viewer"
							data-testid="crew-uml-zoom-btn"
						>
							<Maximize2 className="w-3 h-3" aria-hidden="true" />
							Zoom
						</button>
						{onExport && (
							<>
								<button
									type="button"
									onClick={() => onExport('svg')}
									className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									title={
										sanitizedShareMode
											? 'Export sanitized SVG (codenames + DLP watermark)'
											: 'Export SVG diagram'
									}
									data-testid="crew-uml-export-svg-btn"
								>
									<Download className="w-3 h-3" aria-hidden="true" />
									.svg
								</button>
								<button
									type="button"
									onClick={() => onExport('mermaid')}
									className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									title={
										sanitizedShareMode
											? 'Export sanitized Mermaid source'
											: 'Export Mermaid (.mmd) source'
									}
									data-testid="crew-uml-export-mmd-btn"
								>
									<Expand className="w-3 h-3" aria-hidden="true" />
									.mmd
								</button>
							</>
						)}
					</div>
				</div>

				{/* Interactive Time-Travel Replay Scrubber */}
				{totalSteps > 0 && (
					<div
						className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded border text-xs"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-uml-replay-scrubber"
					>
						<span
							className="inline-flex items-center gap-1 text-2xs font-medium shrink-0"
							style={{ color: theme.colors.textDim }}
						>
							<History className="w-3.5 h-3.5" aria-hidden="true" />
							Replay:
						</span>
						<button
							type="button"
							onClick={() => onAtStepChange(Math.max(0, currentStepValue - 1))}
							disabled={currentStepValue <= 0}
							aria-label="Previous step"
							className="p-1 rounded border disabled:opacity-40"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-uml-replay-prev"
						>
							<SkipBack className="w-3 h-3" aria-hidden="true" />
						</button>
						<input
							type="range"
							min={0}
							max={Math.max(0, totalSteps - 1)}
							value={currentStepValue}
							onChange={(e) => onAtStepChange(Number(e.target.value))}
							aria-label="Time-travel replay step"
							className="flex-1 min-w-[120px]"
							style={{ accentColor: theme.colors.accent }}
							data-testid="crew-uml-replay-slider"
						/>
						<button
							type="button"
							onClick={() => {
								const next = currentStepValue + 1;
								onAtStepChange(next >= totalSteps - 1 ? null : next);
							}}
							disabled={atStep === null}
							aria-label="Next step"
							className="p-1 rounded border disabled:opacity-40"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-uml-replay-next"
						>
							<SkipForward className="w-3 h-3" aria-hidden="true" />
						</button>
						<span
							className="text-2xs tabular-nums shrink-0"
							style={{ color: theme.colors.textMain }}
							data-testid="crew-uml-replay-label"
						>
							{atStep === null
								? `Live (${totalSteps}/${totalSteps})`
								: `Step ${atStep + 1}/${totalSteps}`}
						</span>
						{atStep !== null && (
							<button
								type="button"
								onClick={() => onAtStepChange(null)}
								className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-medium"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
								data-testid="crew-uml-replay-live"
							>
								<Play className="w-2.5 h-2.5" aria-hidden="true" />
								Live
							</button>
						)}
					</div>
				)}

				{/* 5-Layer React SVG Canvas */}
				<CrewUmlSvgCanvas
					theme={theme}
					colorBlindMode={colorBlindMode}
					graph={graph}
					view={view}
					selectedNodeId={selectedNodeId}
					onSelectNode={onSelectNode}
					expandedMode={expandedMode}
					onToggleExpanded={() => setExpandedMode((prev) => !prev)}
					paused={paused}
					reducedMotion={reducedMotion}
					svgRef={svgRef}
				/>

				{/* Compact quick-action strip for selected node */}
				{selectedNode && (onJumpToTab || onOpenDossier) && (
					<div
						className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded border text-xs"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-uml-selected-bar"
					>
						<div className="min-w-0">
							<span className="font-semibold" style={{ color: theme.colors.textMain }}>
								{selectedNode.displayName}
							</span>
							<span className="ml-2 text-2xs" style={{ color: theme.colors.textDim }}>
								{selectedNode.role} · R{selectedNode.reviewRounds}/{selectedNode.maxReviewRounds}
							</span>
						</div>
						<div className="flex items-center gap-2">
							{onJumpToTab && (
								<button
									type="button"
									onClick={() => onJumpToTab(selectedNode)}
									className="px-2 py-1 rounded border text-2xs font-medium"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-uml-jump-tab-btn"
								>
									Jump to Maestro Tab
								</button>
							)}
							{onOpenDossier && selectedNode.personaId && (
								<button
									type="button"
									onClick={() => onOpenDossier(selectedNode.personaId!)}
									className="px-2 py-1 rounded text-2xs font-medium"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
									data-testid="crew-uml-open-dossier-btn"
								>
									Open Dossier
								</button>
							)}
						</div>
					</div>
				)}
			</div>
		</ChartErrorBoundary>
	);
}
