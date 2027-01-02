import type { Theme } from '../../types';
import { StatCardGrid } from '../widgets';
import { PROCESS_TYPE_LABELS, type ProcessTotals } from './processRows';
import { processTypeColor } from './processTypeColor';
import { formatRuntime } from './runtime';
import { formatCpu, formatMemory, NO_FIGURE } from './usageFormat';

export interface ProcessStatsProps {
	theme: Theme;
	totals: ProcessTotals;
	/** When the processes were read. */
	sampledAt: number;
}

/** Totals across every running process, over a bar that splits them by type. */
export function ProcessStats({ theme, totals, sampledAt }: ProcessStatsProps) {
	const { count, agentCount, cpuPercent, memoryBytes, oldestStartTime, byType } = totals;

	return (
		<div className="flex flex-col gap-2" data-testid="process-stats">
			<StatCardGrid
				theme={theme}
				minColumnWidth={110}
				cards={[
					{ label: 'Running', value: count },
					{ label: 'Agents', value: agentCount },
					{ label: 'CPU', value: cpuPercent ?? 0, displayValue: formatCpu(cpuPercent) },
					{ label: 'Memory', value: memoryBytes ?? 0, displayValue: formatMemory(memoryBytes) },
					{
						label: 'Longest',
						value: 0,
						displayValue: oldestStartTime ? formatRuntime(oldestStartTime, sampledAt) : NO_FIGURE,
					},
				]}
			/>
			<div className="flex gap-0.5 h-1.5" aria-hidden="true">
				{byType.map(({ type, count: typeCount }) => (
					<div
						key={type}
						className="rounded-full"
						style={{ flexGrow: typeCount, backgroundColor: processTypeColor(type, theme) }}
					/>
				))}
			</div>
			<div
				className="flex flex-wrap gap-x-4 gap-y-1 text-xs"
				style={{ color: theme.colors.textDim }}
			>
				{byType.map(({ type, count: typeCount }) => (
					<span key={type} className="flex items-center gap-1.5">
						<span
							className="w-2 h-2 rounded-full"
							style={{ backgroundColor: processTypeColor(type, theme) }}
						/>
						{typeCount} {PROCESS_TYPE_LABELS[type]}
					</span>
				))}
			</div>
		</div>
	);
}
