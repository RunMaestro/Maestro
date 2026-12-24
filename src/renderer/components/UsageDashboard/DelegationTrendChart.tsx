/**
 * DelegationTrendChart
 *
 * Stacked bars, one per day (or per equal group of days on a long range),
 * splitting each day's AI work into interactive time and delegated time
 * (Auto Run, Auto Drive, Cue). Toggles between Time and Queries; Time leads, because the
 * delegation story is about hours that ran without you, not turn counts.
 *
 * Stacked rather than side-by-side on purpose: the question is what SHARE of a
 * day ran unattended, and a stack answers that at a glance while still showing
 * how big the day was. The delegated half is drawn on top so the growing part
 * is the part that moves.
 */

import { memo, useMemo } from 'react';
import type { Theme } from '../../types';
import { AUTO_SLICE_LABEL, type DelegationDay } from '../../../shared/delegation';
import { formatDurationHuman, formatNumber } from '../../../shared/formatters';
import { parseLocalYmd } from '../../../shared/localDay';
import { resolveCueHistoryRetentionDays } from '../../../shared/cue/retention';
import { useSettingsStore } from '../../stores/settingsStore';
import { usePersistedChoice } from '../../hooks/ui/usePersistedChoice';
import { MetricModeToggle, type ChartMetricMode } from './MetricModeToggle';
import { computeAxisLabelIndices, PHONE_AXIS_LABELS } from './chartUtils';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { delegationColors } from './delegationColors';
import {
	buildDelegationSeries,
	bucketDelegatedPercent,
	bucketDelegatedValue,
	bucketInteractiveValue,
	type DelegationBucket,
} from './delegationTrendUtils';
import {
	ChartCard,
	VerticalBarChart,
	type VerticalBarAxisTick,
	type VerticalBarItem,
} from './primitives';

interface DelegationTrendChartProps {
	/**
	 * Per-day split from `stats.getDelegationByDay`. Fetched with the rest of the
	 * dashboard payload, so it is present whenever this chart renders.
	 */
	days: DelegationDay[];
	/**
	 * The calendar window of the selected range (`StatsAggregation.window`). The
	 * bars span all of it, so a quiet start or end of the range draws as quiet.
	 */
	dayWindow?: { startYmd: string; endYmd: string };
	theme: Theme;
	colorBlindMode?: boolean;
}

/** Only 'count' and 'duration' apply here - there is no per-source token split. */
type TrendMode = Extract<ChartMetricMode, 'count' | 'duration'>;
const TREND_MODES: readonly TrendMode[] = ['duration', 'count'];

const CHART_HEIGHT = 160;

function formatValue(mode: TrendMode, value: number): string {
	return mode === 'duration' ? formatDurationHuman(value) : formatNumber(value);
}

function formatBucketLabel(bucket: DelegationBucket): string {
	const start = parseLocalYmd(bucket.date);
	if (!start) return bucket.date;
	const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
	if (bucket.days <= 1) return start.toLocaleDateString(undefined, opts);
	const end = parseLocalYmd(bucket.endDate);
	if (!end) return start.toLocaleDateString(undefined, opts);
	return `${start.toLocaleDateString(undefined, opts)} - ${end.toLocaleDateString(undefined, opts)}`;
}

export const DelegationTrendChart = memo(function DelegationTrendChart({
	days,
	dayWindow,
	theme,
	colorBlindMode = false,
}: DelegationTrendChartProps) {
	const { value: mode, setValue: setMode } = usePersistedChoice<TrendMode>(
		'usageDashboard.activity.delegationMode',
		TREND_MODES,
		'duration'
	);
	const retentionDays = resolveCueHistoryRetentionDays(
		useSettingsStore((s) => s.cueHistoryRetentionDays)
	);

	const colors = delegationColors(theme, colorBlindMode);
	const buckets = useMemo(
		() =>
			buildDelegationSeries(days, {
				fromDate: dayWindow?.startYmd,
				throughDate: dayWindow?.endYmd,
			}),
		[days, dayWindow?.startYmd, dayWindow?.endYmd]
	);

	const totals = useMemo(() => {
		let interactive = 0;
		let delegated = 0;
		for (const bucket of buckets) {
			interactive += bucketInteractiveValue(bucket, mode);
			delegated += bucketDelegatedValue(bucket, mode);
		}
		const all = interactive + delegated;
		return { interactive, delegated, all, percent: all > 0 ? (delegated / all) * 100 : 0 };
	}, [buckets, mode]);

	const phone = usePhoneLayout();
	const axisTicks = useMemo<VerticalBarAxisTick[]>(() => {
		const indices = computeAxisLabelIndices(buckets.length, phone ? PHONE_AXIS_LABELS : undefined);
		const ticks: VerticalBarAxisTick[] = [];
		buckets.forEach((bucket, index) => {
			if (indices.has(index)) {
				ticks.push({ index, label: formatBucketLabel(bucket).split(' - ')[0] });
			}
		});
		return ticks;
	}, [buckets, phone]);

	const items = useMemo<VerticalBarItem[]>(
		() =>
			buckets.map((bucket) => ({
				key: bucket.date,
				segments: [
					{ value: bucketDelegatedValue(bucket, mode), color: colors.delegated },
					{ value: bucketInteractiveValue(bucket, mode), color: colors.interactive },
				],
				testId: 'delegation-trend-bar',
			})),
		[buckets, mode, colors.delegated, colors.interactive]
	);

	const windowDays = buckets.reduce((sum, bucket) => sum + bucket.days, 0);
	const cueTruncated = windowDays > retentionDays;
	const hasActivity = totals.all > 0;

	return (
		<ChartCard
			theme={theme}
			title="Interactive vs Delegated"
			headerRight={
				<MetricModeToggle
					mode={mode}
					onChange={(next) => setMode(next as TrendMode)}
					theme={theme}
					modes={['duration', 'count']}
					labels={{ duration: 'Time', count: 'Queries' }}
					variant="subtle"
				/>
			}
			subtitle={
				!hasActivity ? (
					'No activity in this range'
				) : (
					<>
						<span style={{ color: colors.delegated }}>{Math.round(totals.percent)}% delegated</span>{' '}
						- {formatValue(mode, totals.delegated)} ran without you,{' '}
						{formatValue(mode, totals.interactive)} interactive
					</>
				)
			}
			testId="delegation-trend-chart"
			role="figure"
			ariaLabel={`Interactive versus delegated ${mode === 'duration' ? 'time' : 'queries'} per day`}
		>
			{hasActivity && (
				<div>
					<VerticalBarChart
						items={items}
						theme={theme}
						ariaLabel="Stacked bars: interactive time below, delegated time above"
						height={CHART_HEIGHT}
						stackDirection="top-down"
						minBarPct={1.5}
						inactiveOpacity={1}
						dimOthersOpacity={0.55}
						axisTicks={axisTicks}
						axisClassName="mt-2 text-2xs"
						tooltipTestId="delegation-trend-tooltip"
						renderTooltip={(idx) => {
							const hoveredBucket = buckets[idx];
							return (
								<>
									<div className="font-medium mb-1">{formatBucketLabel(hoveredBucket)}</div>
									<div className="flex flex-col gap-0.5" style={{ color: theme.colors.textDim }}>
										<span>
											Interactive {formatValue(mode, bucketInteractiveValue(hoveredBucket, mode))}
										</span>
										<span>
											{AUTO_SLICE_LABEL}{' '}
											{formatValue(
												mode,
												mode === 'duration'
													? hoveredBucket.autoRun.durationMs
													: hoveredBucket.autoRun.count
											)}
										</span>
										<span>
											Cue{' '}
											{formatValue(
												mode,
												mode === 'duration' ? hoveredBucket.cue.durationMs : hoveredBucket.cue.count
											)}
										</span>
										<span style={{ color: theme.colors.textMain }}>
											{Math.round(bucketDelegatedPercent(hoveredBucket, mode))}% delegated
										</span>
									</div>
								</>
							);
						}}
					/>

					<div
						className="flex items-center gap-4 mt-3 pt-3 border-t text-2xs"
						style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
					>
						<span className="flex items-center gap-1.5">
							<span
								className="w-2.5 h-2.5 rounded-sm"
								style={{ backgroundColor: colors.delegated }}
								aria-hidden="true"
							/>
							Delegated ({AUTO_SLICE_LABEL} + Cue)
						</span>
						<span className="flex items-center gap-1.5">
							<span
								className="w-2.5 h-2.5 rounded-sm"
								style={{ backgroundColor: colors.interactive }}
								aria-hidden="true"
							/>
							Interactive
						</span>
					</div>

					{cueTruncated && (
						<div
							className="mt-2 text-2xs"
							style={{ color: theme.colors.textDim }}
							data-testid="delegation-trend-cue-notice"
						>
							Cue runs older than {retentionDays} {retentionDays === 1 ? 'day' : 'days'} are pruned
							(Cue history retention setting), so days before then show
							{` ${AUTO_SLICE_LABEL} `}only. The Delegation Score still counts your full Cue time.
						</div>
					)}
				</div>
			)}
		</ChartCard>
	);
});

export default DelegationTrendChart;
