/**
 * AutoRunStats
 *
 * Auto Run figures for the Usage Dashboard: run counts, checkboxes ticked of
 * checkboxes attempted, and run times, then a per-day bar chart of tasks
 * completed over the whole range.
 *
 * What counts where is spelled out in `src/shared/autoRunMetrics.ts`: goal runs are
 * counted on their own (they have no checkboxes), and runs that never recorded
 * an end stay out of averages and the success rate.
 */

import { memo, useMemo } from 'react';
import { Play, CheckSquare, ListChecks, Target, Clock, Timer, Hourglass } from 'lucide-react';
import type { Theme } from '../../types';
import type { StatsTimeRange, AutoRunSession } from '../../../shared/stats-types';
import { formatCalendarDay, formatDurationHuman, formatNumber } from '../../../shared/formatters';
import { StatCardGrid } from '../widgets';
import type { StatCardDatum } from '../widgets';
import {
	computeAutoRunMetrics,
	getAutoRunChartMax,
	groupSessionsByDate,
	type AutoRunDayData,
} from '../../../shared/autoRunMetrics';
import { DashboardPanelState } from './DashboardPanelState';
import { buildAutoRunSummary } from './footerSummary';
import { usePublishFooterSummary } from './useFooterSummary';
import { useAutoRunSessions } from './useAutoRunSessions';
import {
	ChartCard,
	VerticalBarChart,
	type VerticalBarAxisTick,
	type VerticalBarItem,
} from './primitives';

interface AutoRunStatsProps {
	/** Current time range for filtering */
	timeRange: StatsTimeRange;
	/** Current theme for styling */
	theme: Theme;
}

const NO_SESSIONS: AutoRunSession[] = [];

function successPercent(day: AutoRunDayData): number {
	return day.count > 0 ? Math.min(100, Math.round((day.successCount / day.count) * 100)) : 0;
}

function describeDay(day: AutoRunDayData): string {
	return `${formatCalendarDay(day.date)}: ${formatNumber(day.successCount)} of ${formatNumber(day.count)} tasks done`;
}

export const AutoRunStats = memo(function AutoRunStats({ timeRange, theme }: AutoRunStatsProps) {
	const { data, loading, error, refresh } = useAutoRunSessions(timeRange);
	const sessions = data ?? NO_SESSIONS;

	const metrics = useMemo(() => computeAutoRunMetrics(sessions), [sessions]);
	const tasksByDate = useMemo(
		() => groupSessionsByDate(sessions, timeRange),
		[sessions, timeRange]
	);
	const maxCount = useMemo(() => getAutoRunChartMax(tasksByDate), [tasksByDate]);
	const barItems = useMemo<VerticalBarItem[]>(
		() =>
			tasksByDate.map((day) => ({
				key: day.date,
				segments: [{ value: day.successCount, color: theme.colors.accent }],
				testId: `task-bar-${day.date}`,
			})),
		[tasksByDate, theme.colors.accent]
	);
	const axisTicks = useMemo<VerticalBarAxisTick[]>(() => {
		if (tasksByDate.length === 0) return [];
		const ticks: VerticalBarAxisTick[] = [{ label: formatCalendarDay(tasksByDate[0].date) }];
		if (tasksByDate.length > 2) {
			ticks.push({
				label: formatCalendarDay(tasksByDate[Math.floor(tasksByDate.length / 2)].date),
			});
		}
		if (tasksByDate.length > 1) {
			ticks.push({ label: formatCalendarDay(tasksByDate[tasksByDate.length - 1].date) });
		}
		return ticks;
	}, [tasksByDate]);

	usePublishFooterSummary(
		'autorun',
		loading
			? null
			: buildAutoRunSummary({
					runs: metrics.totalRuns,
					tasksCompleted: metrics.totalTasksCompleted,
					tasksAttempted: metrics.totalTasksAttempted,
				})
	);

	const runCaption = [
		metrics.goalRuns > 0 ? `${formatNumber(metrics.goalRuns)} goal` : null,
		metrics.unfinishedRuns > 0 ? `${formatNumber(metrics.unfinishedRuns)} unfinished` : null,
	]
		.filter(Boolean)
		.join(' · ');

	const cards: StatCardDatum[] = [
		{
			label: 'Runs',
			icon: Play,
			value: metrics.totalRuns,
			caption: runCaption || undefined,
		},
		{
			label: 'Tasks Done',
			icon: CheckSquare,
			value: metrics.totalTasksCompleted,
			caption: `of ${formatNumber(metrics.totalTasksAttempted)} attempted`,
		},
		{
			label: 'Avg Tasks/Run',
			icon: ListChecks,
			value: Number(metrics.avgTasksPerRun),
			displayValue: metrics.avgTasksPerRun,
			caption: 'finished document runs',
		},
		{
			label: 'Success Rate',
			icon: Target,
			value: metrics.successRate,
			displayValue: `${metrics.successRate}%`,
			caption: 'tasks done of attempted',
		},
		{
			label: 'Avg Run',
			icon: Clock,
			value: metrics.avgRunDuration,
			displayValue: formatDurationHuman(metrics.avgRunDuration),
			caption: `${formatNumber(metrics.finishedRuns)} finished runs`,
		},
		{
			label: 'Avg Time per Task',
			icon: Timer,
			value: metrics.avgTimePerTask,
			displayValue: formatDurationHuman(metrics.avgTimePerTask),
			caption: 'run time per ticked checkbox',
		},
		{
			label: 'Total Auto Run Time',
			icon: Hourglass,
			value: metrics.totalDuration,
			displayValue: formatDurationHuman(metrics.totalDuration),
			caption: `${formatDurationHuman(metrics.goalDrivenDuration)} goal / ${formatDurationHuman(metrics.specDrivenDuration)} spec`,
		},
	];

	return (
		<div data-testid="autorun-stats" role="region" aria-label="Auto Run statistics">
			<DashboardPanelState
				theme={theme}
				loading={loading}
				error={error}
				empty={sessions.length === 0}
				emptyMessage="No Auto Runs in this time range. Run a playbook to see your stats."
				onRetry={() => void refresh()}
				minHeight={192}
				testId="autorun-stats"
			>
				<div className="space-y-4">
					<div data-testid="autorun-metrics" role="region" aria-label="Auto Run summary metrics">
						<StatCardGrid theme={theme} cards={cards} />
					</div>

					<ChartCard
						theme={theme}
						title="Tasks Completed Over Time"
						headerClassName="flex flex-wrap items-center justify-between gap-2 mb-4"
						empty={maxCount <= 0}
						emptyMessage="No finished document runs in this time range"
						emptyHeight={128}
						testId="autorun-tasks-chart"
					>
						<VerticalBarChart
							items={barItems}
							theme={theme}
							ariaLabel={`Tasks completed per day, ${tasksByDate.length} days`}
							maxValue={maxCount}
							height={128}
							gapClassName="gap-px"
							minBarPct={2}
							axisTicks={axisTicks}
							axisClassName="mt-2 text-xs"
							barsTestId="autorun-tasks-bars"
							tooltipTestId="task-bar-tooltip"
							describeBar={(idx) => describeDay(tasksByDate[idx])}
							renderTooltip={(idx) => {
								const active = tasksByDate[idx];
								return (
									<>
										<div className="font-medium mb-1">{formatCalendarDay(active.date)}</div>
										<div style={{ color: theme.colors.textDim }}>
											<div>{formatNumber(active.successCount)} tasks done</div>
											<div>
												of {formatNumber(active.count)} attempted ({successPercent(active)}%)
											</div>
										</div>
									</>
								);
							}}
						/>
					</ChartCard>
				</div>
			</DashboardPanelState>
		</div>
	);
});
