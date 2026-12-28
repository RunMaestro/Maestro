import { memo } from 'react';
import type { NodeProps } from 'reactflow';
import { Zap, Play } from 'lucide-react';
import { Spinner } from '../../ui/Spinner';
import { CUE_COLOR, type CueEventType } from '../../../../shared/cue-pipeline-types';
import { EVENT_COLORS, EVENT_ICONS } from '../cueEventConstants';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { Theme } from '../../../types';
import { PipelineNodeShell } from './PipelineNodeShell';

/** Footprint of the Play button (14px icon + 4px padding each side). The hidden
 *  placeholder and the live button share it so the node never changes width. */
const PLAY_BUTTON_SIZE = 22;

export interface TriggerNodeDataProps {
	compositeId: string;
	eventType: CueEventType;
	label: string;
	configSummary: string;
	onConfigure?: (compositeId: string) => void;
	/** Callback to manually trigger the subscription owned by this trigger node. */
	onTriggerPipeline?: (subscriptionName: string) => void;
	/** The pipeline this node belongs to - shown in the Play button's aria-label. */
	pipelineName?: string;
	/** The Cue subscription this specific trigger node owns. In multi-trigger
	 *  pipelines, distinct trigger nodes map to distinct subscriptions
	 *  (`pipeline.name`, `pipeline.name-chain-1`, etc.). The Play button MUST
	 *  fire this sub name - firing the pipeline name only matches the first
	 *  trigger, leaving chain triggers (e.g. GitHub PR polls) unreachable. */
	subscriptionName?: string;
	/** Whether the pipeline config is saved (play only works when saved) */
	isSaved?: boolean;
	/** Whether this pipeline is currently running */
	isRunning?: boolean;
	/** Number of fan-out targets (shown as badge when > 1) */
	fanOutCount?: number;
	policyViolations?: CuePolicyViolation[];
	theme?: Theme;
}

export const TriggerNode = memo(function TriggerNode({
	data,
	selected,
}: NodeProps<TriggerNodeDataProps>) {
	const theme = data.theme;
	const color = EVENT_COLORS[data.eventType] ?? CUE_COLOR;
	const Icon = EVENT_ICONS[data.eventType] ?? Zap;

	// The fire target is computed ONCE with truthy semantics so an empty-string
	// `subscriptionName` can't render a button that fires the empty sub name.
	// Rendering, click, and aria-label all use the same resolved target.
	const fireTarget = data.subscriptionName || data.pipelineName;
	const playAction =
		!data.isSaved || !data.onTriggerPipeline || !fireTarget ? (
			// Hold the button's footprint even while it is hidden so Save doesn't widen
			// the `width: max-content` node and shift the edge router.
			<div
				data-testid="trigger-play-placeholder"
				aria-hidden="true"
				style={{ width: PLAY_BUTTON_SIZE, flexShrink: 0 }}
			/>
		) : (
			<button
				type="button"
				onClick={(e) => {
					e.stopPropagation();
					if (!data.isRunning) {
						data.onTriggerPipeline!(fireTarget);
					}
				}}
				disabled={data.isRunning}
				aria-label={data.isRunning ? 'Running' : `Run ${fireTarget}`}
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					// Must match the hidden placeholder above exactly.
					width: PLAY_BUTTON_SIZE,
					boxSizing: 'border-box',
					flexShrink: 0,
					cursor: data.isRunning ? 'default' : 'pointer',
					color: data.isRunning
						? (theme?.colors.success ?? '#22c55e')
						: `${theme?.colors.success ?? '#22c55e'}90`,
					padding: 4,
					borderRadius: 4,
					border: 'none',
					backgroundColor: 'transparent',
					transition: 'color 0.15s',
				}}
				onMouseEnter={(e) => {
					if (!data.isRunning) e.currentTarget.style.color = theme?.colors.success ?? '#22c55e';
				}}
				onMouseLeave={(e) => {
					if (!data.isRunning)
						e.currentTarget.style.color = `${theme?.colors.success ?? '#22c55e'}90`;
				}}
				title={data.isRunning ? 'Running…' : 'Run now'}
			>
				{data.isRunning ? <Spinner size={14} decorative /> : <Play size={14} />}
			</button>
		);

	const fanOutBadge = data.fanOutCount ? (
		<div
			style={{
				position: 'absolute',
				top: -8,
				right: -8,
				minWidth: 18,
				height: 18,
				borderRadius: 9,
				backgroundColor: color,
				color: '#fff',
				fontSize: 10,
				fontWeight: 700,
				display: 'flex',
				alignItems: 'center',
				justifyContent: 'center',
				padding: '0 4px',
				border: `2px solid ${theme?.colors.bgMain ?? '#1e1e2e'}`,
				zIndex: 11,
			}}
			title={`Fan-out to ${data.fanOutCount} agents`}
		>
			×{data.fanOutCount}
		</div>
	) : null;

	return (
		<PipelineNodeShell
			accentColor={color}
			theme={theme}
			selected={selected}
			variant="pill"
			compositeId={data.compositeId}
			onConfigure={data.onConfigure}
			policyViolations={data.policyViolations}
			actionsBeforeConfigure={playAction}
			badges={fanOutBadge}
		>
			<div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
				<Icon size={14} style={{ color, flexShrink: 0 }} />
				<span
					style={{
						color,
						fontSize: 12,
						fontWeight: 600,
						whiteSpace: 'nowrap',
					}}
					title={data.label}
				>
					{data.label}
				</span>
			</div>
			{data.configSummary && (
				<span
					style={{
						color: theme?.colors.textDim ?? '#9ca3af',
						fontSize: 10,
						marginTop: 2,
						whiteSpace: 'nowrap',
					}}
					title={data.configSummary}
				>
					{data.configSummary}
				</span>
			)}
		</PipelineNodeShell>
	);
});
