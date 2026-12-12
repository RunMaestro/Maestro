import { memo } from 'react';
import type { NodeProps } from 'reactflow';
import { Terminal, Send } from 'lucide-react';
import type { Theme } from '../../../types';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import { COMMAND_NODE_COLOR, type CueCommandMode } from '../../../../shared/cue-pipeline-types';
import { PipelineNodeShell } from './PipelineNodeShell';

export interface CommandNodeDataProps {
	compositeId: string;
	name: string;
	mode: CueCommandMode;
	/** Mode-specific summary line shown under the name (e.g. truncated shell command, or `cli send → target`). */
	summary: string;
	owningSessionName: string;
	pipelineColor: string;
	pipelineCount: number;
	pipelineColors: string[];
	onConfigure?: (compositeId: string) => void;
	policyViolations?: CuePolicyViolation[];
	theme?: Theme;
}

export const CommandNode = memo(function CommandNode({
	data,
	selected,
}: NodeProps<CommandNodeDataProps>) {
	const theme = data.theme;
	const accentColor = COMMAND_NODE_COLOR;
	const ModeIcon = data.mode === 'cli' ? Send : Terminal;
	const modeLabel = data.mode === 'cli' ? 'Agent' : 'Shell';

	const owningSessionBadge = (
		<div
			style={{
				position: 'absolute',
				bottom: -8,
				right: 8,
				padding: '1px 6px',
				borderRadius: 4,
				backgroundColor: theme?.colors.bgActivity ?? '#2a2a3a',
				border: `1px solid ${theme?.colors.border ?? '#333'}`,
				fontSize: 9,
				color: theme?.colors.textDim ?? '#9ca3af',
				whiteSpace: 'nowrap',
			}}
			title={`Runs in ${data.owningSessionName}'s project root`}
		>
			in: {data.owningSessionName}
		</div>
	);

	return (
		<PipelineNodeShell
			accentColor={accentColor}
			theme={theme}
			selected={selected}
			compositeId={data.compositeId}
			onConfigure={data.onConfigure}
			policyViolations={data.policyViolations}
			badges={owningSessionBadge}
		>
			<div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
				<ModeIcon size={12} style={{ color: theme?.colors.textDim ?? '#9ca3af', flexShrink: 0 }} />
				<span
					style={{
						color: theme?.colors.textMain ?? '#e4e4e7',
						fontSize: 13,
						fontWeight: 600,
						whiteSpace: 'nowrap',
						flex: 1,
					}}
				>
					{data.name || 'command'}
				</span>
				<span
					style={{
						fontSize: 9,
						color: theme?.colors.textDim ?? '#9ca3af',
						backgroundColor: `${accentColor}20`,
						padding: '1px 5px',
						borderRadius: 3,
						flexShrink: 0,
					}}
				>
					{modeLabel}
				</span>
			</div>
			<span
				style={{
					color: theme?.colors.textDim ?? '#6b7280',
					fontSize: 11,
					marginTop: 2,
					whiteSpace: 'nowrap',
					fontFamily: 'monospace',
				}}
				title={data.summary}
			>
				{data.summary || '(unconfigured)'}
			</span>
		</PipelineNodeShell>
	);
});
