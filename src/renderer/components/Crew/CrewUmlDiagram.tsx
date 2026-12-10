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
import type { CrewGraphEdge, CrewGraphModel, CrewGraphNode } from '../../../shared/crew/types';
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
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import { computeCrewDiagramLayout } from './crewDagLayout';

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
	fitToWidth,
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
	fitToWidth: boolean;
	paused: boolean;
	reducedMotion: boolean;
	svgRef: React.RefObject<SVGSVGElement>;
}) {
	const nodeRefs = useRef<Map<string, SVGGElement>>(new Map());
	const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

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

	const layout = useMemo(
		() =>
			computeCrewDiagramLayout({
				view,
				graph,
				visibleNodes,
				visibleEdges,
				focalNodeIds,
				theme,
				colorBlindMode,
			}),
		[view, graph, visibleNodes, visibleEdges, focalNodeIds, theme, colorBlindMode]
	);

	const activeSpotlightId = hoveredNodeId ?? selectedNodeId;
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);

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
			className="relative overflow-auto rounded-lg border focus-visible:outline-2 focus-visible:outline-offset-2"
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
				outlineColor: theme.colors.accent,
				minHeight: 320,
				maxHeight: 560,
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
				width={fitToWidth ? '100%' : layout.width}
				height={fitToWidth ? undefined : layout.height}
				viewBox={`0 0 ${layout.width} ${layout.height}`}
				role="img"
				aria-label={`Crew ${view === 'sequence' ? 'Sequence' : 'Activity DAG'} diagram`}
				className={fitToWidth ? 'block w-full h-auto select-none' : 'block max-w-none select-none'}
			>
				<title>
					{view === 'sequence'
						? 'Crew Chronological Sequence Diagram'
						: 'Crew Activity & Swimlane DAG'}
				</title>
				<desc>
					{`Interactive ${visibleNodes.length}-node ${view === 'sequence' ? 'sequence' : 'swimlane DAG'} showing Crew phases, disjoint ownership slices, and verification handoffs.`}
				</desc>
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
						<path d="M 0 1 L 10 5 L 0 9 z" fill={accentColor} />
					</marker>
					<marker
						id="crew-arrow-success"
						viewBox="0 0 10 10"
						refX="9"
						refY="5"
						markerWidth="6"
						markerHeight="6"
						orient="auto-start-reverse"
					>
						<path d="M 0 1 L 10 5 L 0 9 z" fill={successColor} />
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
						<path d="M 0 1 L 10 5 L 0 9 z" fill={errorColor} />
					</marker>
				</defs>

				{/* Layer 1: background (clean editorial canvas + bottom legend hairline) */}
				<g data-layer="background">
					<rect
						x={0}
						y={0}
						width={layout.width}
						height={layout.height}
						fill={theme.colors.bgMain}
					/>
					<line
						x1={20}
						y1={layout.legendY}
						x2={layout.width - 20}
						y2={layout.legendY}
						stroke={theme.colors.border}
						strokeWidth={1}
					/>
					{/* Bottom horizontal legend strip (never floats inside the node canvas) */}
					<g transform={`translate(24, ${layout.legendY + 24})`}>
						<line x1={0} y1={0} x2={22} y2={0} stroke={accentColor} strokeWidth={2} />
						<text
							x={28}
							y={3.5}
							fill={theme.colors.textDim}
							fontSize={10}
							fontFamily="ui-sans-serif, system-ui, sans-serif"
						>
							Active / Focal
						</text>

						<line x1={122} y1={0} x2={144} y2={0} stroke={successColor} strokeWidth={1.75} />
						<text
							x={150}
							y={3.5}
							fill={theme.colors.textDim}
							fontSize={10}
							fontFamily="ui-sans-serif, system-ui, sans-serif"
						>
							Verified Pass
						</text>

						<line
							x1={244}
							y1={0}
							x2={266}
							y2={0}
							stroke={errorColor}
							strokeWidth={1.75}
							strokeDasharray="5 3"
						/>
						<text
							x={272}
							y={3.5}
							fill={theme.colors.textDim}
							fontSize={10}
							fontFamily="ui-sans-serif, system-ui, sans-serif"
						>
							Critic Loop / Pushback
						</text>

						<line
							x1={408}
							y1={0}
							x2={430}
							y2={0}
							stroke={theme.colors.textDim}
							strokeWidth={1.25}
							strokeDasharray="4 4"
						/>
						<text
							x={436}
							y={3.5}
							fill={theme.colors.textDim}
							fontSize={10}
							fontFamily="ui-sans-serif, system-ui, sans-serif"
						>
							Dependency / Handoff
						</text>
					</g>
				</g>

				{/* Layer 2: zones (spacious swimlane columns & sequence lifelines) */}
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
								x={zone.x + 14}
								y={zone.y + 22}
								fill={theme.colors.textDim}
								fontSize={10}
								fontWeight={700}
								letterSpacing="0.06em"
								fontFamily="ui-sans-serif, system-ui, sans-serif"
							>
								{zone.label}
							</text>
							{zone.countLabel && (
								<text
									x={zone.x + zone.width - 14}
									y={zone.y + 22}
									textAnchor="end"
									fill={theme.colors.textDim}
									fontSize={10}
									fontWeight={600}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{zone.countLabel}
								</text>
							)}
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

				{/* Layer 3: arrows (rounded orthogonal corridor & bypass connectors) */}
				<g data-layer="arrows">
					{layout.positionedEdges.map((edge) => {
						const isConnected =
							activeSpotlightId !== null &&
							(edge.fromNodeId === activeSpotlightId || edge.toNodeId === activeSpotlightId);
						const isDimmed = activeSpotlightId !== null && !isConnected;
						const markerEnd = edge.isCriticLoop
							? 'url(#crew-arrow-error)'
							: edge.active || isConnected
								? 'url(#crew-arrow-accent)'
								: edge.color === successColor
									? 'url(#crew-arrow-success)'
									: 'url(#crew-arrow-default)';

						return (
							<g
								key={edge.id}
								data-edge-active={edge.active ? 'true' : 'false'}
								opacity={isDimmed ? 0.28 : 1}
							>
								<title>{edge.fullLabel}</title>
								<path
									d={edge.pathD}
									fill="none"
									stroke={isConnected && !edge.isCriticLoop ? accentColor : edge.color}
									strokeWidth={edge.active || isConnected ? 2 : 1.35}
									strokeDasharray={edge.dashed ? '5 4' : edge.active && animate ? '6 4' : undefined}
									strokeLinecap="round"
									strokeLinejoin="round"
									markerEnd={markerEnd}
								/>
							</g>
						);
					})}
				</g>

				{/* Layer 4: arrow-label masks (collision-resolved opaque pills clear of every node) */}
				<g data-layer="arrow-label-masks">
					{layout.positionedEdges.map((edge) => {
						if (!edge.showLabel) return null;
						const isConnected =
							activeSpotlightId !== null &&
							(edge.fromNodeId === activeSpotlightId || edge.toNodeId === activeSpotlightId);
						const isDimmed = activeSpotlightId !== null && !isConnected;
						return (
							<g key={`mask-${edge.id}`} data-edge-label={edge.id} opacity={isDimmed ? 0.3 : 1}>
								<title>{edge.fullLabel}</title>
								<rect
									x={edge.labelX - edge.labelWidth / 2}
									y={edge.labelY - edge.labelHeight / 2}
									width={edge.labelWidth}
									height={edge.labelHeight}
									rx={4}
									fill={theme.colors.bgMain}
									stroke={
										isConnected
											? accentColor
											: edge.active || edge.isCriticLoop
												? edge.color
												: theme.colors.border
									}
									strokeWidth={edge.active || isConnected ? 1.25 : 0.85}
								/>
								<text
									x={edge.labelX}
									y={edge.labelY + 3.5}
									textAnchor="middle"
									fill={
										isConnected && !edge.isCriticLoop
											? accentColor
											: edge.active || edge.isCriticLoop
												? edge.color
												: theme.colors.textDim
									}
									fontSize={9.5}
									fontWeight={edge.active || isConnected ? 600 : 500}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{edge.label}
								</text>
							</g>
						);
					})}
				</g>

				{/* Layer 5: nodes (single opaque rect per card, spacious typography, progress track) */}
				<g data-layer="nodes">
					{layout.positionedNodes.map((pn) => {
						const isSelected = selectedNodeId === pn.node.id;
						const statusVisual = getCrewNodeStatusVisual(pn.node.status, theme, colorBlindMode);
						const isBottleneck = pn.node.reviewRounds >= 2;
						const strokeColor = isSelected
							? accentColor
							: pn.isFocal
								? accentColor
								: theme.colors.border;
						const strokeWidth = isSelected || pn.isFocal ? 2 : 1;
						const pct = Math.max(0, Math.min(100, Math.round(pn.node.progressPct)));
						const showRoundPill = isBottleneck;
						const showActivePill = !showRoundPill && pn.isFocal && (reducedMotion || paused);
						const maxNameChars = showRoundPill || showActivePill ? 16 : 22;
						const displayName =
							pn.node.displayName.length > maxNameChars
								? `${pn.node.displayName.slice(0, maxNameChars - 1)}...`
								: pn.node.displayName;
						const roleText =
							pn.node.role.length > 26 ? `${pn.node.role.slice(0, 25)}...` : pn.node.role;
						const barTrackW = pn.width - 24;
						const barFillW = Math.round((barTrackW * pct) / 100);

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
								aria-label={`${pn.node.displayName}, ${pn.node.role}, ${statusVisual.label}, ${pct}%`}
								aria-pressed={isSelected}
								onClick={() => onSelectNode(pn.node.id)}
								onMouseEnter={() => setHoveredNodeId(pn.node.id)}
								onMouseLeave={() => setHoveredNodeId((prev) => (prev === pn.node.id ? null : prev))}
								onKeyDown={(e) => {
									if (e.key === 'Enter' || e.key === ' ') {
										e.preventDefault();
										onSelectNode(pn.node.id);
									}
								}}
								className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
								style={{ outlineColor: theme.colors.accent }}
								data-testid={`crew-uml-node-${pn.node.id}`}
							>
								<title>
									{`${pn.node.displayName} - ${pn.node.role} (${statusVisual.label} ${pct}%)`}
								</title>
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
								{/* Top squad/lane indicator hairline */}
								<line
									x1={10}
									y1={3}
									x2={pn.width - 10}
									y2={3}
									stroke={pn.color}
									strokeWidth={3}
									strokeLinecap="round"
								/>

								{/* Row 1: Display Name */}
								<text
									x={12}
									y={23}
									fill={theme.colors.textMain}
									fontSize={12}
									fontWeight={700}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{displayName}
								</text>

								{/* Critic-loop bottleneck badge or reduced-motion ACTIVE pill (top-right, clear of text) */}
								{showRoundPill ? (
									<g transform={`translate(${pn.width - 48}, 11)`}>
										<rect
											x={0}
											y={0}
											width={36}
											height={15}
											rx={3}
											fill={theme.colors.bgMain}
											stroke={errorColor}
											strokeWidth={1}
										/>
										<text
											x={18}
											y={10.5}
											textAnchor="middle"
											fill={errorColor}
											fontSize={8.5}
											fontWeight={700}
											fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
										>
											R{pn.node.reviewRounds}/{pn.node.maxReviewRounds}
										</text>
									</g>
								) : showActivePill ? (
									<g transform={`translate(${pn.width - 54}, 11)`}>
										<rect x={0} y={0} width={42} height={15} rx={3} fill={accentColor} />
										<text
											x={21}
											y={10.5}
											textAnchor="middle"
											fill={theme.colors.accentForeground}
											fontSize={8}
											fontWeight={700}
											fontFamily="ui-sans-serif, system-ui, sans-serif"
										>
											ACTIVE
										</text>
									</g>
								) : null}

								{/* Row 2: Role subtitle */}
								<text
									x={12}
									y={39}
									fill={theme.colors.textDim}
									fontSize={10}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{roleText}
								</text>

								{/* Row 3: Status left + Percentage right */}
								<text
									x={12}
									y={55}
									fill={statusVisual.color}
									fontSize={9.5}
									fontWeight={600}
									fontFamily="ui-sans-serif, system-ui, sans-serif"
								>
									{statusVisual.label}
								</text>
								<text
									x={pn.width - 12}
									y={55}
									textAnchor="end"
									fill={theme.colors.textDim}
									fontSize={9.5}
									fontWeight={600}
									fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
								>
									{pct}%
								</text>

								{/* Row 4: Crisp bottom progress track */}
								<line
									x1={12}
									y1={pn.height - 8}
									x2={12 + barTrackW}
									y2={pn.height - 8}
									stroke={theme.colors.border}
									strokeWidth={3}
									strokeLinecap="round"
								/>
								{barFillW > 0 && (
									<line
										x1={12}
										y1={pn.height - 8}
										x2={12 + barFillW}
										y2={pn.height - 8}
										stroke={statusVisual.color}
										strokeWidth={3}
										strokeLinecap="round"
									/>
								)}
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
	const [fitToWidth, setFitToWidth] = useState(false);
	const reducedMotion = usePrefersReducedMotion();

	// 1-based time-travel replay convention (`1..totalSteps`; `null` = live head).
	const totalSteps = graph?.totalSteps ?? 0;
	const currentStepValue =
		totalSteps <= 0
			? 0
			: atStep === null
				? totalSteps
				: Math.max(1, Math.min(totalSteps, Math.floor(atStep)));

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
									color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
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
							onClick={() => setFitToWidth((prev) => !prev)}
							aria-pressed={fitToWidth}
							className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium"
							style={{
								backgroundColor: fitToWidth ? theme.colors.accentDim : theme.colors.bgActivity,
								borderColor: fitToWidth ? theme.colors.accent : theme.colors.border,
								color: fitToWidth
									? getCrewSemanticTextColor('accent', theme, colorBlindMode)
									: theme.colors.textMain,
							}}
							title={
								fitToWidth ? 'Switch to 100% scrollable scale' : 'Fit entire diagram to panel width'
							}
							data-testid="crew-uml-fit-toggle"
						>
							{fitToWidth ? 'Fit' : '100%'}
						</button>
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
							onClick={() => onAtStepChange(Math.max(1, currentStepValue - 1))}
							disabled={currentStepValue <= 1}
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
							min={1}
							max={Math.max(1, totalSteps)}
							value={Math.max(1, currentStepValue)}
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
								onAtStepChange(next >= totalSteps ? null : next);
							}}
							disabled={atStep === null || currentStepValue >= totalSteps}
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
								: `Step ${currentStepValue}/${totalSteps}`}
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
					fitToWidth={fitToWidth}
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
