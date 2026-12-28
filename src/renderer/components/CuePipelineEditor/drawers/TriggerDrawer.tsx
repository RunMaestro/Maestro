import { memo, useState, useMemo } from 'react';
import { Search, X } from 'lucide-react';
import type { CueEventType } from '../../../../shared/cue-pipeline-types';
import type { Theme } from '../../../types';
import { EVENT_ICONS, EVENT_COLORS } from '../cueEventConstants';

export interface TriggerDrawerProps {
	isOpen: boolean;
	onClose: () => void;
	theme: Theme;
}

interface TriggerItem {
	eventType: CueEventType;
	label: string;
	description: string;
	icon: (typeof EVENT_ICONS)[CueEventType];
	color: string;
}

const TRIGGER_ITEMS: TriggerItem[] = [
	{
		eventType: 'app.startup',
		label: 'Startup',
		description: 'Run once when application starts',
		icon: EVENT_ICONS['app.startup'],
		color: EVENT_COLORS['app.startup'],
	},
	{
		eventType: 'time.heartbeat',
		label: 'Heartbeat',
		description: 'Run every N minutes',
		icon: EVENT_ICONS['time.heartbeat'],
		color: EVENT_COLORS['time.heartbeat'],
	},
	{
		eventType: 'time.scheduled',
		label: 'Scheduled',
		description: 'Run at specific times & days',
		icon: EVENT_ICONS['time.scheduled'],
		color: EVENT_COLORS['time.scheduled'],
	},
	{
		eventType: 'file.changed',
		label: 'File Change',
		description: 'Watch for file modifications',
		icon: EVENT_ICONS['file.changed'],
		color: EVENT_COLORS['file.changed'],
	},
	{
		eventType: 'github.pull_request',
		label: 'Pull Request',
		description: 'GitHub PR events',
		icon: EVENT_ICONS['github.pull_request'],
		color: EVENT_COLORS['github.pull_request'],
	},
	{
		eventType: 'github.issue',
		label: 'Issue',
		description: 'GitHub issue events',
		icon: EVENT_ICONS['github.issue'],
		color: EVENT_COLORS['github.issue'],
	},
	{
		eventType: 'github.label',
		label: 'Label Added',
		description: 'A label lands on a PR or issue',
		icon: EVENT_ICONS['github.label'],
		color: EVENT_COLORS['github.label'],
	},
	{
		eventType: 'task.pending',
		label: 'Pending Task',
		description: 'Markdown task checkboxes',
		icon: EVENT_ICONS['task.pending'],
		color: EVENT_COLORS['task.pending'],
	},
	{
		eventType: 'cli.trigger',
		label: 'CLI Trigger',
		description: 'Triggered via maestro-cli',
		icon: EVENT_ICONS['cli.trigger'],
		color: EVENT_COLORS['cli.trigger'],
	},
	{
		eventType: 'presence.return',
		label: 'User Returns',
		description: 'You come back to the machine',
		icon: EVENT_ICONS['presence.return'],
		color: EVENT_COLORS['presence.return'],
	},
	{
		eventType: 'presence.leave',
		label: 'User Leaves',
		description: 'You step away from the machine',
		icon: EVENT_ICONS['presence.leave'],
		color: EVENT_COLORS['presence.leave'],
	},
	{
		eventType: 'system.wake',
		label: 'Computer Wakes',
		description: 'This computer wakes from sleep',
		icon: EVENT_ICONS['system.wake'],
		color: EVENT_COLORS['system.wake'],
	},
	{
		eventType: 'agent.idle',
		label: 'Agent Idle',
		description: 'The agent has nothing left to do',
		icon: EVENT_ICONS['agent.idle'],
		color: EVENT_COLORS['agent.idle'],
	},
	{
		eventType: 'webhook.received',
		label: 'Webhook',
		description: 'HTTP POST from any external service',
		icon: EVENT_ICONS['webhook.received'],
		color: EVENT_COLORS['webhook.received'],
	},
];

function handleDragStart(e: React.DragEvent, item: TriggerItem) {
	e.dataTransfer.setData(
		'application/cue-pipeline',
		JSON.stringify({ type: 'trigger', eventType: item.eventType, label: item.label })
	);
	e.dataTransfer.effectAllowed = 'move';
}

export const TriggerDrawer = memo(function TriggerDrawer({
	isOpen,
	onClose,
	theme,
}: TriggerDrawerProps) {
	const [search, setSearch] = useState('');

	const filtered = useMemo(() => {
		if (!search.trim()) return TRIGGER_ITEMS;
		const q = search.toLowerCase();
		return TRIGGER_ITEMS.filter(
			(item) =>
				item.label.toLowerCase().includes(q) ||
				item.eventType.toLowerCase().includes(q) ||
				item.description.toLowerCase().includes(q)
		);
	}, [search]);

	return (
		<div
			style={{
				position: 'absolute',
				maxWidth: '100%',
				left: 0,
				top: 0,
				bottom: 0,
				width: 220,
				zIndex: 20,
				backgroundColor: theme.colors.bgMain,
				borderRight: `1px solid ${theme.colors.border}`,
				transform: isOpen ? 'translateX(0)' : 'translateX(-100%)',
				transition: 'transform 200ms ease',
				display: 'flex',
				flexDirection: 'column',
				overflow: 'hidden',
			}}
		>
			{/* Header */}
			<div
				style={{
					display: 'flex',
					alignItems: 'center',
					justifyContent: 'space-between',
					padding: '10px 12px',
					borderBottom: `1px solid ${theme.colors.border}`,
					flexShrink: 0,
				}}
			>
				<span style={{ color: theme.colors.textMain, fontSize: 13, fontWeight: 600 }}>
					Triggers
				</span>
				<button
					onClick={onClose}
					style={{
						background: 'none',
						border: 'none',
						cursor: 'pointer',
						padding: 2,
						display: 'flex',
						alignItems: 'center',
						color: theme.colors.textDim,
					}}
				>
					<X size={14} />
				</button>
			</div>

			{/* Search */}
			<div style={{ padding: '8px 12px 4px', flexShrink: 0 }}>
				<div
					style={{
						display: 'flex',
						alignItems: 'center',
						gap: 6,
						backgroundColor: theme.colors.bgActivity,
						borderRadius: 6,
						padding: '4px 8px',
						border: `1px solid ${theme.colors.border}`,
					}}
				>
					<Search size={12} style={{ color: theme.colors.textDim, flexShrink: 0 }} />
					<input
						type="text"
						value={search}
						onChange={(e) => setSearch(e.target.value)}
						placeholder="Filter triggers..."
						style={{
							flex: 1,
							background: 'none',
							border: 'none',
							outline: 'none',
							color: theme.colors.textMain,
							fontSize: 12,
						}}
					/>
				</div>
			</div>

			{/* Trigger list */}
			<div style={{ flex: 1, overflowY: 'auto', padding: '4px 8px 8px' }}>
				{filtered.map((item) => {
					const Icon = item.icon;
					return (
						<div
							key={item.eventType}
							draggable
							onDragStart={(e) => handleDragStart(e, item)}
							style={{
								display: 'flex',
								alignItems: 'center',
								gap: 8,
								padding: '8px 10px',
								marginBottom: 4,
								borderRadius: 6,
								borderLeft: `3px solid ${item.color}`,
								backgroundColor: theme.colors.bgActivity,
								cursor: 'grab',
								transition: 'filter 0.15s',
							}}
							onMouseEnter={(e) => {
								(e.currentTarget as HTMLElement).style.filter = 'brightness(1.2)';
							}}
							onMouseLeave={(e) => {
								(e.currentTarget as HTMLElement).style.filter = 'brightness(1)';
							}}
						>
							<Icon size={14} style={{ color: item.color, flexShrink: 0 }} />
							<div style={{ flex: 1, minWidth: 0 }}>
								<div style={{ color: theme.colors.textMain, fontSize: 12, fontWeight: 500 }}>
									{item.label}
								</div>
								<div style={{ color: theme.colors.textDim, fontSize: 10 }}>{item.description}</div>
							</div>
						</div>
					);
				})}
				{filtered.length === 0 && (
					<div
						style={{
							color: theme.colors.textDim,
							fontSize: 12,
							textAlign: 'center',
							padding: '20px 0',
						}}
					>
						No triggers match
					</div>
				)}
			</div>
		</div>
	);
});
