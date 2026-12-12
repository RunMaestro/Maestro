import { memo } from 'react';
import type { NodeProps } from 'reactflow';
import type { Theme } from '../../../types';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import { PipelineNodeShell } from './PipelineNodeShell';

export interface AgentNodeDataProps {
	compositeId: string;
	sessionId: string;
	sessionName: string;
	toolType: string;
	/** Instance number when the same agent appears multiple times (e.g. 1, 2, 3) */
	instanceLabel?: number;
	/** Number of incoming agent edges (shown as fan-in badge when > 1) */
	fanInCount?: number;
	hasPrompt: boolean;
	hasOutgoingEdge: boolean;
	pipelineColor: string;
	pipelineCount: number;
	pipelineColors: string[];
	onConfigure?: (compositeId: string) => void;
	/** Pulse the node when this agent currently has an active Cue run. */
	isRunning?: boolean;
	policyViolations?: CuePolicyViolation[];
	theme?: Theme;
}

export const AgentNode = memo(function AgentNode({
	data,
	selected,
}: NodeProps<AgentNodeDataProps>) {
	const theme = data.theme;
	const accentColor = data.pipelineColor;

	const badges = (
		<>
			{/* Pipeline count badge */}
			{data.pipelineCount > 1 && (
				<div
					style={{
						position: 'absolute',
						top: -6,
						right: -6,
						width: 20,
						height: 20,
						borderRadius: '50%',
						backgroundColor: accentColor,
						color: theme?.colors.accentForeground ?? '#fff',
						fontSize: 10,
						fontWeight: 700,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						border: `2px solid ${theme?.colors.bgMain ?? '#1e1e2e'}`,
					}}
				>
					{data.pipelineCount}
				</div>
			)}

			{/* Fan-in count badge (left side) */}
			{data.fanInCount != null && (
				<div
					style={{
						position: 'absolute',
						bottom: -8,
						left: -8,
						minWidth: 20,
						height: 18,
						borderRadius: 9,
						backgroundColor: accentColor,
						color: theme?.colors.accentForeground ?? '#fff',
						fontSize: 9,
						fontWeight: 700,
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						padding: '0 4px',
						border: `2px solid ${theme?.colors.bgMain ?? '#1e1e2e'}`,
						zIndex: 11,
					}}
					title={`Fan-in: waiting for ${data.fanInCount} agents`}
				>
					{data.fanInCount}→
				</div>
			)}
		</>
	);

	return (
		<PipelineNodeShell
			accentColor={accentColor}
			theme={theme}
			selected={selected}
			isRunning={data.isRunning === true}
			compositeId={data.compositeId}
			onConfigure={data.onConfigure}
			policyViolations={data.policyViolations}
			badges={badges}
		>
			<div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
				<span
					style={{
						color: theme?.colors.textMain ?? '#e4e4e7',
						fontSize: 13,
						fontWeight: 600,
						whiteSpace: 'nowrap',
						flex: 1,
					}}
				>
					{data.sessionName}
					{data.instanceLabel != null ? ` (${data.instanceLabel})` : ''}
				</span>
			</div>
			<span
				style={{
					color: theme?.colors.textDim ?? '#6b7280',
					fontSize: 11,
					marginTop: 2,
				}}
			>
				{data.toolType}
			</span>

			{/* Multi-pipeline color strip */}
			{data.pipelineColors.length > 1 && (
				<div style={{ display: 'flex', gap: 3, marginTop: 6 }}>
					{data.pipelineColors.map((c, i) => (
						<div
							key={i}
							style={{
								width: 8,
								height: 8,
								borderRadius: '50%',
								backgroundColor: c,
							}}
						/>
					))}
				</div>
			)}
		</PipelineNodeShell>
	);
});
