/**
 * SourceDistributionChart ("Query Source")
 *
 * Donut showing where the range's AI work came from: Interactive (a prompt you
 * typed), Auto Run, Auto Drive, and Cue (when the Cue Encore Feature is on).
 *
 * Queries and Time read the per-source split the main process merges from the
 * stats DB and the Cue DB (`DelegationTotals`), the same numbers the summary
 * ratio card and the Delegation Score use, so the three cannot disagree. Time is
 * each source's real recorded duration, not the total split by query count.
 * Tokens mode reads the transcript-derived token series for Interactive and
 * Auto Run, and Cue's own token totals for the Cue slice. That series splits by
 * who started the session, so the turns Auto Drive started are inside its
 * Interactive total: their recorded tokens are moved out of it.
 */

import { memo, useMemo } from 'react';
import type { Theme } from '../../types';
import type { StatsAggregation } from '../../hooks/stats/useStats';
import {
	DELEGATION_SLICE_KEYS,
	DELEGATION_SLICE_LABELS,
	type DelegationSliceKey,
	type DelegationTotals,
} from '../../../shared/delegation';
import type { CueStatsSourceTotals } from '../../../shared/cue-stats-types';
import {
	MetricModeToggle,
	OVERVIEW_METRIC_LABELS,
	formatMetricValue,
	metricModeNoun,
	type ChartMetricMode,
} from './MetricModeToggle';
import { useTokenSeries } from './TokenSeriesContext';
import { ChartLoadingOverlay } from './ChartLoadingOverlay';
import { DistributionDonut, type DonutSliceDatum } from './DistributionDonut';
import { ChartCard } from './primitives';
import { DONUT_HEADER_INSET } from './chartUtils';
import { delegationColors } from './delegationColors';
import { usePersistedChoice } from '../../hooks/ui/usePersistedChoice';

/** Cue run totals for the selected range, as the dashboard data hook reads them. */
/** Cue's share of the source split: the totals-only Cue read. */
export type CueSourceTotals = CueStatsSourceTotals;

const METRIC_MODES: readonly ChartMetricMode[] = ['count', 'duration', 'tokens'];
const METRIC_STORAGE_KEY = 'usageDashboard.querySource.metric';

/** The aggregation's own source counts hold both kinds of automated turn as one number. */
const UNSPLIT_AUTO_LABEL = 'Auto Run and Auto Drive';

interface SourceDistributionChartProps {
	/** Aggregated stats data from the API */
	data: StatsAggregation;
	/** Current theme for styling */
	theme: Theme;
	/** Enable colorblind-friendly colors */
	colorBlindMode?: boolean;
	/**
	 * Interactive / Auto Run / Auto Drive / Cue split for the selected range. Null when it
	 * failed to load: Queries then falls back to the aggregation's own source
	 * counts (Auto Run and Auto Drive as one slice, no Cue slice) and Time is not offered, since nothing else records
	 * a real per-source duration.
	 */
	delegation?: DelegationTotals | null;
	/** Draw the Cue slice. False when the Cue Encore Feature is off. */
	includeCue?: boolean;
	/** Input + output tokens across Cue runs in range, for Tokens mode. */
	cueTokens?: number | null;
	/**
	 * Set when the range starts before Cue statistics do (`cueStatsStartNote()`):
	 * the Cue slice then covers only part of the range, and the chart says so.
	 */
	cueStatsNote?: string | null;
}

export const SourceDistributionChart = memo(function SourceDistributionChart({
	data,
	theme,
	colorBlindMode = false,
	delegation = null,
	includeCue = false,
	cueTokens = null,
	cueStatsNote = null,
}: SourceDistributionChartProps) {
	const stored = usePersistedChoice(METRIC_STORAGE_KEY, METRIC_MODES, 'count');
	const modes = useMemo<ChartMetricMode[]>(
		() => (delegation ? ['count', 'duration', 'tokens'] : ['count', 'tokens']),
		[delegation]
	);
	const metricMode: ChartMetricMode = modes.includes(stored.value) ? stored.value : 'count';
	const {
		series: tokenSeries,
		loading: tokensLoading,
		error: tokensError,
	} = useTokenSeries(metricMode === 'tokens');

	const slices = useMemo((): DonutSliceDatum[] => {
		const colors = delegationColors(theme, colorBlindMode);
		const slice = (key: DelegationSliceKey, value: number, label?: string): DonutSliceDatum => ({
			key,
			label: label ?? DELEGATION_SLICE_LABELS[key],
			value,
			color: colors[key],
		});
		if (!delegation && metricMode !== 'tokens') {
			return [
				slice('interactive', data.bySource.user),
				slice('autoRun', data.bySource.auto, UNSPLIT_AUTO_LABEL),
				...(includeCue ? [slice('cue', 0)] : []),
			];
		}
		const userTokens = tokenSeries?.bySource?.user ?? 0;
		const autoDriveTokens = Math.min(delegation?.autoDrive.tokens ?? 0, userTokens);
		const tokens: Record<DelegationSliceKey, number> = {
			interactive: userTokens - autoDriveTokens,
			autoRun: tokenSeries?.bySource?.auto ?? 0,
			autoDrive: autoDriveTokens,
			cue: cueTokens ?? 0,
		};
		const valueOf = (key: DelegationSliceKey): number => {
			if (metricMode === 'tokens' || !delegation) return tokens[key];
			return metricMode === 'duration' ? delegation[key].durationMs : delegation[key].count;
		};
		return DELEGATION_SLICE_KEYS.filter((key) => key !== 'cue' || includeCue).map((key) =>
			slice(key, valueOf(key))
		);
	}, [
		data.bySource,
		delegation,
		metricMode,
		tokenSeries,
		cueTokens,
		includeCue,
		theme,
		colorBlindMode,
	]);

	const total = slices.reduce((sum, slice) => sum + slice.value, 0);
	const showTokenError = metricMode === 'tokens' && !tokensLoading && !!tokensError;

	return (
		<ChartCard
			theme={theme}
			title="Query Source"
			headerClassName="flex flex-wrap items-center justify-between gap-2 mb-4"
			headerRight={
				// Lines the toggle's right edge up with the centered donut + legend block.
				<div style={{ marginRight: DONUT_HEADER_INSET }}>
					<MetricModeToggle
						mode={metricMode}
						onChange={stored.setValue}
						theme={theme}
						modes={modes}
						labels={OVERVIEW_METRIC_LABELS}
						tokensLoading={tokensLoading}
					/>
				</div>
			}
			role="figure"
			ariaLabel={`Query source chart showing ${metricModeNoun(metricMode)} by source: ${slices
				.map((slice) => slice.label)
				.join(', ')}.`}
			footer={
				includeCue && cueStatsNote ? (
					<p
						className="mt-3 text-2xs"
						style={{ color: theme.colors.textDim }}
						data-testid="source-cue-stats-note"
					>
						{cueStatsNote}, so the Cue slice covers only part of this range.
					</p>
				) : undefined
			}
		>
			<div className="relative">
				<ChartLoadingOverlay visible={tokensLoading} theme={theme} />
				{showTokenError ? (
					<div
						className="flex items-center justify-center h-40 text-sm text-center"
						style={{ color: theme.colors.error }}
						data-testid="source-token-error"
					>
						Could not load token usage: {tokensError}
					</div>
				) : total === 0 ? (
					<div
						className="flex items-center justify-center h-40 text-sm"
						style={{ color: theme.colors.textDim }}
					>
						No queries in this range
					</div>
				) : (
					<DistributionDonut
						slices={slices}
						theme={theme}
						formatValue={(value) => formatMetricValue(metricMode, value)}
						centerCaption={metricModeNoun(metricMode)}
						ariaLabel="Query source"
						testId="source-donut"
					/>
				)}
			</div>
		</ChartCard>
	);
});

export default SourceDistributionChart;
