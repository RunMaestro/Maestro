import type { ReactNode } from 'react';
import { Handle, Position } from 'reactflow';
import { GripVertical, Settings } from 'lucide-react';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { Theme } from '../../../types';
import type { triggerNodeColors } from '../cueEventConstants';
import { NodePolicyBadge } from './NodePolicyBadge';

export interface PipelineNodeShellProps {
	accentColor: string;
	theme?: Theme;
	selected?: boolean;
	isRunning?: boolean;
	/** Triggers supply a pill palette. Agents and commands use the default card. */
	pill?: ReturnType<typeof triggerNodeColors>;
	compositeId: string;
	onConfigure?: (compositeId: string) => void;
	policyViolations?: CuePolicyViolation[];
	showTargetHandle?: boolean;
	showSourceHandle?: boolean;
	/** Optional action controls rendered immediately left of the configure gear. */
	actionsBeforeConfigure?: ReactNode;
	/** Optional floating badges positioned outside the node border. */
	badges?: ReactNode;
	children: ReactNode;
}

export function PipelineNodeShell({
	accentColor,
	theme,
	selected = false,
	isRunning = false,
	pill,
	compositeId,
	onConfigure,
	policyViolations,
	showTargetHandle = !pill,
	showSourceHandle = true,
	actionsBeforeConfigure,
	badges,
	children,
}: PipelineNodeShellProps) {
	const isPill = !!pill;

	// Selection takes precedence over the running pulse so user-driven focus
	// always wins. When neither is active the node renders flat.
	const animation = selected
		? 'pipeline-node-pulse 2s ease-in-out infinite'
		: isRunning
			? 'pipeline-node-pulse 1.4s ease-in-out infinite'
			: undefined;

	const bgMain = theme?.colors.bgMain ?? '#1e1e2e';
	const gripColor = pill?.onAccent ?? theme?.colors.textDim ?? '#555';
	const activeGearColor = pill?.label ?? accentColor;
	const defaultGearColor = selected
		? activeGearColor
		: (pill?.gear ?? theme?.colors.textDim ?? '#555');

	const handleBaseStyle = {
		backgroundColor: accentColor,
		border: `3px solid ${bgMain}`,
		boxShadow: `0 0 0 2px ${accentColor}`,
		width: 16,
		height: 16,
		zIndex: 10,
	};

	return (
		<div
			style={{
				minWidth: isPill ? 220 : 180,
				height: isPill ? 60 : 80,
				width: 'max-content',
				borderRadius: isPill ? 9999 : 8,
				willChange: 'transform',
				backgroundColor: pill?.fill ?? bgMain,
				border: isPill
					? `2px solid ${selected ? accentColor : `${accentColor}60`}`
					: `2px solid ${selected || isRunning ? accentColor : (theme?.colors.border ?? '#333')}`,
				boxShadow: isPill
					? selected
						? `0 0 12px ${accentColor}40`
						: undefined
					: selected
						? `0 4px 16px ${accentColor}30`
						: isRunning
							? `0 0 16px ${accentColor}50`
							: '0 2px 8px rgba(0,0,0,0.3)',
				animation,
				['--node-color-40' as string]: `${accentColor}40`,
				['--node-color-60' as string]: `${accentColor}60`,
				['--node-color-30' as string]: `${accentColor}30`,
				display: 'flex',
				flexDirection: 'row',
				alignItems: isPill ? 'stretch' : undefined,
				overflow: 'visible',
				cursor: 'default',
				transition: 'border-color 0.15s, box-shadow 0.15s',
				position: 'relative',
			}}
		>
			<NodePolicyBadge
				violations={policyViolations}
				theme={theme}
				onClick={onConfigure ? () => onConfigure(compositeId) : undefined}
			/>

			{/* Drag handle */}
			<div
				className="drag-handle"
				style={{
					width: 32,
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'center',
					cursor: 'grab',
					color: gripColor,
					flexShrink: 0,
					backgroundColor: accentColor,
					borderRadius: isPill ? '9999px 0 0 9999px' : '6px 0 0 6px',
					transition: 'color 0.15s, filter 0.15s',
				}}
				onMouseEnter={(e) => {
					e.currentTarget.style.color = pill?.onAccent ?? theme?.colors.accentForeground ?? '#fff';
					// At 1.3 the white dots on the CLI trigger fall below 3:1.
					e.currentTarget.style.filter = isPill ? 'brightness(1.2)' : 'brightness(1.3)';
				}}
				onMouseLeave={(e) => {
					e.currentTarget.style.color = gripColor;
					e.currentTarget.style.filter = 'brightness(1)';
				}}
				title="Drag to move"
			>
				<GripVertical size={16} />
			</div>

			{/* Content */}
			<div
				style={
					isPill
						? {
								flex: 1,
								minWidth: 0,
								display: 'flex',
								flexDirection: 'column',
								alignItems: 'center',
								justifyContent: 'center',
								padding: '0 4px',
							}
						: {
								flex: 1,
								display: 'flex',
								flexDirection: 'column',
								justifyContent: 'center',
								padding: '8px 10px',
							}
				}
			>
				{children}
			</div>

			{/* Trailing action icons (before right connector to avoid overlap) */}
			<div
				style={{
					display: 'flex',
					alignItems: 'center',
					flexShrink: 0,
					marginRight: 14,
					gap: 2,
				}}
			>
				{actionsBeforeConfigure}

				<button
					type="button"
					onClick={(e) => {
						e.stopPropagation();
						onConfigure?.(compositeId);
					}}
					aria-label="Configure"
					style={{
						display: 'flex',
						alignItems: 'center',
						justifyContent: 'center',
						cursor: 'pointer',
						color: defaultGearColor,
						padding: isPill ? 4 : '0 6px',
						borderRadius: 4,
						border: 'none',
						backgroundColor: 'transparent',
						transition: 'color 0.15s',
					}}
					onMouseEnter={(e) => (e.currentTarget.style.color = activeGearColor)}
					onMouseLeave={(e) => (e.currentTarget.style.color = defaultGearColor)}
					title="Configure"
				>
					<Settings size={14} />
				</button>
			</div>

			{showTargetHandle && (
				<Handle type="target" position={Position.Left} style={{ ...handleBaseStyle, left: -8 }} />
			)}

			{badges}

			{showSourceHandle && (
				<Handle type="source" position={Position.Right} style={{ ...handleBaseStyle, right: -8 }} />
			)}
		</div>
	);
}
