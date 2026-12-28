/**
 * TasksByHourChart
 *
 * When Auto Run's agent turns start through the day: one bar per local hour,
 * the three busiest highlighted. A TURN is one agent invocation on a document,
 * whether or not it ticked a checkbox (the tiles above count checkboxes), so
 * stalled turns show up here too.
 *
 * Data: `stats.getAutoRunTurnsByHour(range)`, one grouped query in main.
 */

import { memo, useMemo } from 'react';
import type { Theme } from '../../types';
import type { AutoRunTurnsByHour, StatsTimeRange } from '../../../shared/stats-types';
import { formatHourOfDay, formatNumber } from '../../../shared/formatters';
import { getMaxHourlyTaskCount, getPeakHours } from './tasksByHourUtils';
import { DashboardPanelState } from './DashboardPanelState';
import { useDashboardResource } from './useDashboardResource';
import { ChartCard, VerticalBarChart, type VerticalBarItem } from './primitives';

interface TasksByHourChartProps {
	/** Current time range for filtering */
	timeRange: StatsTimeRange;
	/** Current theme for styling */
	theme: Theme;
}

const NO_HOURS: AutoRunTurnsByHour[] = [];
const AXIS_TICKS = [0, 6, 12, 18, 23].map((hour) => ({ label: formatHourOfDay(hour) }));

function describeHour(hour: AutoRunTurnsByHour): string {
	const turns = `${formatNumber(hour.count)} turn${hour.count === 1 ? '' : 's'}`;
	if (hour.count === 0) return `${formatHourOfDay(hour.hour)}: no turns`;
	return `${formatHourOfDay(hour.hour)}: ${turns}, ${Math.round((hour.successCount / hour.count) * 100)}% succeeded`;
}

export const TasksByHourChart = memo(function TasksByHourChart({
	timeRange,
	theme,
}: TasksByHourChartProps) {
	const { data, loading, error, refresh } = useDashboardResource(
		`autorun-turns-by-hour:${timeRange}`,
		() => window.maestro.stats.getAutoRunTurnsByHour(timeRange),
		'fetchTasksByHour',
		{ tables: ['auto_run'] }
	);
	const hourlyData = data ?? NO_HOURS;
	const maxCount = useMemo(() => getMaxHourlyTaskCount(hourlyData), [hourlyData]);
	const peakHours = useMemo(() => getPeakHours(hourlyData), [hourlyData]);
	const totalTurns = useMemo(() => hourlyData.reduce((sum, h) => sum + h.count, 0), [hourlyData]);

	const items = useMemo<VerticalBarItem[]>(
		() =>
			hourlyData.map((hourData) => {
				const isPeak = peakHours.includes(hourData.hour);
				return {
					key: String(hourData.hour),
					segments: [
						{
							value: hourData.count,
							color: isPeak ? theme.colors.accent : theme.colors.border,
						},
					],
					inactiveOpacity: isPeak ? 0.9 : 0.5,
					testId: `tasks-by-hour-bar-${hourData.hour}`,
				};
			}),
		[hourlyData, peakHours, theme.colors.accent, theme.colors.border]
	);

	return (
		<ChartCard
			theme={theme}
			title="Agent Turns by Time of Day"
			subtitle="Every agent invocation an Auto Run made, including ones that ticked no checkbox."
			testId="tasks-by-hour-chart"
		>
			<DashboardPanelState
				theme={theme}
				loading={loading}
				error={error}
				empty={totalTurns === 0}
				emptyMessage="No Auto Run agent turns in this time range"
				onRetry={() => void refresh()}
				testId="tasks-by-hour"
			>
				<VerticalBarChart
					items={items}
					theme={theme}
					ariaLabel={`Auto Run agent turns by hour of day, ${formatNumber(totalTurns)} in total`}
					maxValue={maxCount}
					height={96}
					minBarPct={2}
					minZeroBarPct={2}
					axisTicks={AXIS_TICKS}
					axisClassName="mt-2 text-2xs"
					barsTestId="tasks-by-hour-bars"
					tooltipTestId="tasks-by-hour-tooltip"
					describeBar={(idx) => describeHour(hourlyData[idx])}
					renderTooltip={(idx) => {
						const active = hourlyData[idx];
						return (
							<>
								<div className="font-medium mb-1">{formatHourOfDay(active.hour)}</div>
								<div style={{ color: theme.colors.textDim }}>
									<div>
										{formatNumber(active.count)} turn{active.count === 1 ? '' : 's'}
									</div>
									{active.count > 0 && (
										<div>{Math.round((active.successCount / active.count) * 100)}% succeeded</div>
									)}
								</div>
							</>
						);
					}}
				/>

				{peakHours.length > 0 && (
					<div
						className="mt-4 pt-3 border-t text-xs"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					>
						Peak hours:{' '}
						{peakHours.map((h) => (
							<span
								key={h}
								className="inline-block px-1.5 py-0.5 rounded mx-0.5"
								style={{
									backgroundColor: `${theme.colors.accent}20`,
									color: theme.colors.accent,
								}}
							>
								{formatHourOfDay(h)}
							</span>
						))}
					</div>
				)}
			</DashboardPanelState>
		</ChartCard>
	);
});
