/**
 * AgentComparisonChart ("Provider Comparison")
 *
 * Horizontal bars comparing providers over the selected range by query count,
 * total time, or average time per query. Each row prints the active measure;
 * the hover tooltip carries all three. Providers with worktree queries get a
 * striped second row from the per-query worktree flag.
 */

import { memo, useMemo } from 'react';
import type { Theme } from '../../types';
import type { StatsAggregation } from '../../hooks/stats/useStats';
import { formatDurationHuman as formatDuration, formatNumber } from '../../../shared/formatters';
import { buildProviderComparisonRows, type ComparisonMode } from './agentComparisonUtils';
import { MetricModeToggle, OVERVIEW_METRIC_LABELS, metricModeNoun } from './MetricModeToggle';
import { usePersistedChoice } from '../../hooks/ui/usePersistedChoice';
import {
	ChartCard,
	HorizontalBarList,
	WORKTREE_BAR_STRIPES,
	type HorizontalBarItem,
} from './primitives';

const MODES: readonly ComparisonMode[] = ['count', 'duration', 'average'];
const MODE_STORAGE_KEY = 'usageDashboard.providerComparison.metric';

interface AgentComparisonChartProps {
	/** Aggregated stats data from the API */
	data: StatsAggregation;
	/** Current theme for styling */
	theme: Theme;
	/** Enable colorblind-friendly colors */
	colorBlindMode?: boolean;
}

function formatModeValue(mode: ComparisonMode, value: number): string {
	if (mode === 'count') return `${formatNumber(value)} ${value === 1 ? 'query' : 'queries'}`;
	if (mode === 'average') return `${formatDuration(value)} avg`;
	return formatDuration(value);
}

export const AgentComparisonChart = memo(function AgentComparisonChart({
	data,
	theme,
	colorBlindMode = false,
}: AgentComparisonChartProps) {
	const { value: mode, setValue: setMode } = usePersistedChoice(MODE_STORAGE_KEY, MODES, 'count');

	const rows = useMemo(
		() => buildProviderComparisonRows({ data, mode, theme, colorBlindMode }),
		[data, mode, theme, colorBlindMode]
	);
	const hasWorktreeRows = rows.some((row) => row.isWorktree);

	const items = useMemo<HorizontalBarItem[]>(
		() =>
			rows.map((row) => ({
				key: row.key,
				label: row.label,
				value: row.value,
				color: row.color,
				striped: row.isWorktree,
				shareLabel: row.share === null ? null : `${row.share.toFixed(1)}%`,
				valueLabel: formatModeValue(mode, row.value),
				ariaLabel: `${row.label}: ${formatNumber(row.count)} ${
					row.count === 1 ? 'query' : 'queries'
				}, ${formatDuration(row.duration)} total, ${formatDuration(row.average)} average`,
			})),
		[rows, mode]
	);

	return (
		<ChartCard
			theme={theme}
			title="Provider Comparison"
			headerClassName="flex flex-wrap items-center justify-between gap-2 mb-4"
			headerRight={
				<MetricModeToggle
					mode={mode}
					onChange={setMode}
					theme={theme}
					modes={[...MODES]}
					labels={OVERVIEW_METRIC_LABELS}
				/>
			}
			empty={rows.length === 0}
			emptyMessage="No queries in this range"
			emptyHeight={128}
			role="figure"
			ariaLabel={`Provider comparison chart showing ${metricModeNoun(mode)} by provider. ${rows.length} rows displayed.`}
			footer={
				hasWorktreeRows ? (
					<div
						className="flex items-center gap-1.5 mt-4 pt-3 border-t text-xs"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
						data-testid="worktree-legend"
					>
						<div
							className="w-2.5 h-2.5 rounded-sm"
							style={{
								backgroundColor: theme.colors.textDim,
								opacity: 0.55,
								backgroundImage: WORKTREE_BAR_STRIPES,
							}}
						/>
						Striped rows are queries from worktree agents
					</div>
				) : undefined
			}
		>
			<HorizontalBarList
				items={items}
				theme={theme}
				minBarWidthPct={2}
				barHeight={28}
				rowHeight={28}
				barOpacity={0.85}
				trackColor={`${theme.colors.border}30`}
				labelClassName="text-sm truncate min-w-0"
				labelTestId="bar-chart-label"
				barTestId="comparison-bar"
				valueClassName="text-xs text-right font-medium whitespace-nowrap"
				valueStyle={{ minWidth: 80 }}
				valueTestId="comparison-value"
				listRole="list"
				listAriaLabel="Provider usage data"
				tooltipWidth={220}
				tooltipHeight={80}
				tooltipTestId="provider-comparison-tooltip"
				renderTooltip={(_item, idx) => {
					const hovered = rows[idx];
					return (
						<>
							<div className="font-medium mb-1 flex items-center gap-2">
								<div className="w-2 h-2 rounded-full" style={{ backgroundColor: hovered.color }} />
								{hovered.label}
							</div>
							<div style={{ color: theme.colors.textDim }}>
								<div>
									{formatNumber(hovered.count)} {hovered.count === 1 ? 'query' : 'queries'}
								</div>
								<div>{formatDuration(hovered.duration)} total</div>
								<div>{formatDuration(hovered.average)} per query</div>
							</div>
						</>
					);
				}}
			/>
		</ChartCard>
	);
});

export default AgentComparisonChart;
