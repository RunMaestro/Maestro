import { memo, type CSSProperties } from 'react';
import {
	getSmoothStepPath,
	BaseEdge,
	EdgeLabelRenderer,
	Position,
	type EdgeProps,
} from 'reactflow';
import { MessageCircle, FileText, Pause } from 'lucide-react';
import { CUE_COLOR, type EdgeMode } from '../../../../shared/cue-pipeline-types';
import type { Theme } from '../../../types';
import type { EdgeStateLabel } from '../utils/edgeState';

// Inject the pipeline dash animation once into the document head
let pipelineDashInjected = false;
function ensurePipelineDashStyle() {
	if (pipelineDashInjected) return;
	pipelineDashInjected = true;
	const style = document.createElement('style');
	style.textContent = [
		`@keyframes pipeline-dash { to { stroke-dashoffset: -9; } }`,
		`@keyframes pipeline-edge-pulse { 0%, 100% { opacity: 1; filter: drop-shadow(0 0 3px var(--edge-color)); } 50% { opacity: 0.7; filter: drop-shadow(0 0 8px var(--edge-color)); } }`,
		`@keyframes pipeline-node-pulse { 0%, 100% { box-shadow: 0 0 12px var(--node-color-40); } 50% { box-shadow: 0 0 20px var(--node-color-60), 0 0 6px var(--node-color-30); } }`,
	].join('\n');
	document.head.appendChild(style);
}

/** React Flow's own default stub length for `getSmoothStepPath`. */
const DEFAULT_STEP_OFFSET = 20;

/**
 * Pick the stub length for the orthogonal router.
 *
 * `getSmoothStepPath` leaves a straight stub of `offset` px at BOTH ends before
 * it turns, so it needs `2 * offset` px of clearance between the handles. With
 * less room than that the router doubles back on itself and draws hooks and
 * stray jogs instead of one clean elbow. Shrinking the stub to half the
 * available clearance keeps the path to a single right-angle no matter how
 * close the two nodes sit.
 *
 * Only applies to facing handles with the target genuinely AHEAD of the source
 * on the routing axis. A backwards edge, or one between mixed axes, has to loop
 * around the node body and needs the full stub to do it.
 */
export function resolveStepOffset(
	sourceX: number,
	sourceY: number,
	targetX: number,
	targetY: number,
	sourcePosition: Position,
	targetPosition: Position
): number {
	let clearance: number | null = null;
	if (sourcePosition === Position.Right && targetPosition === Position.Left) {
		clearance = targetX - sourceX;
	} else if (sourcePosition === Position.Left && targetPosition === Position.Right) {
		clearance = sourceX - targetX;
	} else if (sourcePosition === Position.Bottom && targetPosition === Position.Top) {
		clearance = targetY - sourceY;
	} else if (sourcePosition === Position.Top && targetPosition === Position.Bottom) {
		clearance = sourceY - targetY;
	}
	if (clearance === null || clearance <= 0 || clearance >= DEFAULT_STEP_OFFSET * 2) {
		return DEFAULT_STEP_OFFSET;
	}
	return clearance / 2;
}

export interface PipelineEdgeData {
	pipelineColor: string;
	mode: EdgeMode;
	isActivePipeline: boolean;
	isRunning?: boolean;
	/** Paused and Auto Run marks, drawn where the mode label goes. */
	stateLabels?: EdgeStateLabel[];
	theme?: Theme;
}

export const PipelineEdge = memo(function PipelineEdge({
	id,
	sourceX,
	sourceY,
	targetX,
	targetY,
	sourcePosition,
	targetPosition,
	data,
	selected,
	markerEnd,
}: EdgeProps<PipelineEdgeData>) {
	ensurePipelineDashStyle();
	const theme = data?.theme;
	const color = data?.pipelineColor ?? CUE_COLOR;
	const mode = data?.mode ?? 'pass';
	const isActive = data?.isActivePipeline !== false;
	const isRunning = data?.isRunning ?? false;
	const stateLabels = data?.stateLabels ?? [];
	const isPaused = stateLabels.some((state) => state.kind === 'paused');
	const opacity = isActive ? 1 : 0.25;
	const pillStyle: CSSProperties = {
		display: 'flex',
		alignItems: 'center',
		gap: 4,
		backgroundColor: theme?.colors.bgMain ?? '#1e1e2e',
		border: `1px solid ${color}60`,
		borderRadius: 10,
		padding: '2px 8px',
		whiteSpace: 'nowrap',
	};

	// Orthogonal routing with sharp corners (borderRadius 0): when the grid layout
	// lines two nodes up on the same row this collapses to a single straight
	// horizontal segment; offset nodes get clean right-angle elbows instead of a
	// bowed bezier.
	const [edgePath, labelX, labelY] = getSmoothStepPath({
		sourceX,
		sourceY,
		targetX,
		targetY,
		sourcePosition,
		targetPosition,
		borderRadius: 0,
		offset: resolveStepOffset(sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition),
	});

	return (
		<>
			{/* Glow underlay for selected edge */}
			{selected && (
				<BaseEdge
					id={`${id}-glow`}
					path={edgePath}
					style={{
						stroke: color,
						strokeWidth: 8,
						opacity: 0.3,
						filter: `drop-shadow(0 0 4px ${color})`,
						strokeLinecap: 'round',
					}}
				/>
			)}
			<BaseEdge
				id={id}
				path={edgePath}
				markerEnd={markerEnd}
				style={{
					stroke: color,
					strokeWidth: selected ? 3.5 : isRunning ? 2 : 1.5,
					opacity: isPaused ? opacity * 0.5 : opacity,
					strokeDasharray: mode === 'autorun' || isRunning ? '6 3' : isPaused ? '2 4' : undefined,
					animation: selected
						? `pipeline-edge-pulse 1.5s ease-in-out infinite`
						: mode === 'autorun' || isRunning
							? 'pipeline-dash 0.8s linear infinite'
							: undefined,
					['--edge-color' as string]: color,
				}}
			/>

			{/* Mode label for non-pass modes, and what the subscription itself is */}
			{(mode !== 'pass' || stateLabels.length > 0) && (
				<EdgeLabelRenderer>
					<div
						style={{
							position: 'absolute',
							transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
							pointerEvents: 'all',
							display: 'flex',
							alignItems: 'center',
							// Stacked: side by side, two pills run under the handles.
							flexDirection: 'column',
							gap: 4,
							fontSize: 10,
							color,
							fontWeight: 500,
							opacity,
						}}
					>
						{mode !== 'pass' && (
							<div style={pillStyle}>
								{mode === 'debate' && <MessageCircle size={10} />}
								{mode === 'autorun' && <FileText size={10} />}
								{mode}
							</div>
						)}
						{stateLabels.map(({ kind, label, title }) => (
							<div
								key={kind}
								style={{
									...pillStyle,
									...(kind === 'paused' && {
										color: theme?.colors.textMain,
										borderColor: theme?.colors.warning,
									}),
								}}
								title={title}
								data-testid={`cue-edge-${kind}`}
							>
								{kind === 'paused' ? <Pause size={10} /> : <FileText size={10} />}
								{label}
							</div>
						))}
					</div>
				</EdgeLabelRenderer>
			)}
		</>
	);
});

export const edgeTypes = {
	pipeline: PipelineEdge,
};
