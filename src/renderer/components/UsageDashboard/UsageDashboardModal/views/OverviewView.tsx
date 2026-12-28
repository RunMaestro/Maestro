import { useMemo } from 'react';
import { getAgentDisplayName } from '../../../../../shared/agentMetadata';
import { cueStatsStartNote } from '../../../../../shared/cue/stats-since';
import { withLifetimeCueTime } from '../../../../../shared/delegation';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { AgentComparisonChart } from '../../AgentComparisonChart';
import { ChartErrorBoundary } from '../../ChartErrorBoundary';
import { DelegationScoreCard } from '../../DelegationScoreCard';
import { LocationDistributionChart } from '../../LocationDistributionChart';
import { PercentilesCard } from '../../PercentilesCard';
import { ProviderTrendsChart } from '../../ProviderTrendsChart';
import { RadialActivityChart } from '../../RadialActivityChart';
import { SourceDistributionChart } from '../../SourceDistributionChart';
import { SummaryCards } from '../../SummaryCards';
import { OverviewTokenSpeed } from '../../TokenSpeedCards';
import { YearInPixelsStrip } from '../../YearInPixelsStrip';
import { DashboardSection } from '../components';
import { DashboardTabPanel } from './DashboardTabPanel';
import type { OverviewViewProps } from './types';

export function OverviewView({
	data,
	timeRange,
	theme,
	colorBlindMode,
	sessions,
	groups,
	layout,
	cueSourceTotals,
	delegationTotals,
	lifetimeDelegation,
}: OverviewViewProps) {
	// The milestone high-water mark is read here rather than threaded down from
	// the modal: the score card is the only consumer, and the store is already
	// the source of truth for it.
	const delegationMilestone = useSettingsStore((s) => s.delegationMilestone);
	const unlockDelegationMilestone = useSettingsStore((s) => s.unlockDelegationMilestone);
	// Cue statistics start later than `query_events` on an install that pruned
	// Cue runs before the daily rollup existed, so the merged lifetime totals
	// would weigh part of Cue against the whole install. This is the same Cue
	// time the About card shows, accumulated in settings and never pruned - see
	// `withLifetimeCueTime`.
	const lifetimeCueMs = useSettingsStore((s) => s.autoRunStats.cueTimeMs);
	const lifetimeTotals = useMemo(
		() => (lifetimeDelegation ? withLifetimeCueTime(lifetimeDelegation, lifetimeCueMs) : null),
		[lifetimeDelegation, lifetimeCueMs]
	);

	// Cue is an Encore Feature: with it off, the Query Source donut draws no Cue
	// slice at all. With it on, a range that starts before Cue statistics do has
	// no Cue figure for its first days, and the surfaces that put Cue into a
	// ratio say so.
	const cueEnabled = useSettingsStore((s) => s.encoreFeatures.maestroCue);
	const cueStatsNote = cueEnabled
		? cueStatsStartNote(data.window?.startYmd, cueSourceTotals?.statsSince)
		: null;

	const percentileBreakdown = useMemo(
		() =>
			Object.entries(data.queryDurationPercentilesByAgent).map(([agentType, distribution]) => ({
				label: getAgentDisplayName(agentType),
				distribution,
			})),
		[data.queryDurationPercentilesByAgent]
	);

	// The location donut only exists for someone who ran a query over SSH: for
	// everyone else it would be a permanent 100% Local ring. `sections.ts` drops
	// its id from keyboard navigation under the same condition.
	const showLocation = (data.byLocation?.remote ?? 0) > 0;

	const sourceChart = (
		<SourceDistributionChart
			data={data}
			theme={theme}
			colorBlindMode={colorBlindMode}
			delegation={delegationTotals}
			includeCue={cueEnabled}
			cueTokens={cueSourceTotals?.tokens ?? null}
			cueStatsNote={cueStatsNote}
		/>
	);

	return (
		<DashboardTabPanel viewMode="overview">
			<DashboardSection
				sectionId="year-in-pixels"
				chartName="Year In Pixels"
				style={{ animationDelay: '0ms' }}
			>
				<YearInPixelsStrip
					data={data}
					theme={theme}
					colorBlindMode={colorBlindMode}
					timeRange={timeRange}
				/>
			</DashboardSection>

			<DashboardSection
				sectionId="summary-cards"
				chartName="Summary Cards"
				style={{ animationDelay: '0ms' }}
			>
				<SummaryCards
					data={data}
					theme={theme}
					columns={layout.summaryCardsCols}
					sessions={sessions}
					groups={groups}
					delegation={delegationTotals}
					cueStatsNote={cueStatsNote}
					colorBlindMode={colorBlindMode}
				/>
			</DashboardSection>

			<DashboardSection
				sectionId="token-speed"
				chartName="Tokens per Second"
				style={{ animationDelay: '0ms' }}
			>
				<OverviewTokenSpeed timeRange={timeRange} theme={theme} />
			</DashboardSection>

			<DashboardSection
				sectionId="delegation-score"
				chartName="Delegation Score"
				style={{ animationDelay: '25ms' }}
			>
				<DelegationScoreCard
					totals={lifetimeTotals}
					theme={theme}
					colorBlindMode={colorBlindMode}
					unlockedMilestone={delegationMilestone}
					onUnlockMilestone={unlockDelegationMilestone}
				/>
			</DashboardSection>

			<DashboardSection
				sectionId="query-percentiles"
				chartName="Query Duration Percentiles"
				style={{ animationDelay: '50ms' }}
			>
				<PercentilesCard
					theme={theme}
					title="Query Duration Percentiles"
					unitLabel="queries"
					breakdownLabel="By Provider"
					distribution={data.queryDurationPercentiles}
					breakdown={percentileBreakdown}
				/>
			</DashboardSection>

			<DashboardSection
				sectionId="agent-comparison"
				chartName="Provider Comparison"
				style={{ minHeight: '180px', animationDelay: '100ms' }}
			>
				<AgentComparisonChart data={data} theme={theme} colorBlindMode={colorBlindMode} />
			</DashboardSection>

			<DashboardSection
				sectionId="provider-trends"
				chartName="Provider Trends"
				style={{ minHeight: '260px', animationDelay: '125ms' }}
			>
				<ProviderTrendsChart
					data={data}
					timeRange={timeRange}
					theme={theme}
					colorBlindMode={colorBlindMode}
				/>
			</DashboardSection>

			{showLocation ? (
				<div
					className="grid gap-6 dashboard-section-enter"
					style={{
						gridTemplateColumns: `repeat(${layout.chartGridCols}, minmax(0, 1fr))`,
						animationDelay: '150ms',
					}}
				>
					<DashboardSection
						sectionId="source-distribution"
						chartName="Query Source"
						className="outline-none rounded-lg transition-shadow"
						style={{ minHeight: '240px' }}
					>
						{sourceChart}
					</DashboardSection>

					<DashboardSection
						sectionId="location-distribution"
						chartName="Query Location"
						className="outline-none rounded-lg transition-shadow"
						style={{ minHeight: '240px' }}
					>
						<LocationDistributionChart data={data} theme={theme} colorBlindMode={colorBlindMode} />
					</DashboardSection>
				</div>
			) : (
				<DashboardSection
					sectionId="source-distribution"
					chartName="Query Source"
					style={{ minHeight: '240px', animationDelay: '150ms' }}
				>
					{sourceChart}
				</DashboardSection>
			)}

			<DashboardSection
				sectionId="radial-activity"
				style={{ minHeight: '320px', animationDelay: '175ms' }}
			>
				<div
					className="grid gap-6"
					style={{
						gridTemplateColumns: `repeat(${layout.chartGridCols}, minmax(0, 1fr))`,
					}}
				>
					<ChartErrorBoundary theme={theme} chartName="Activity by Hour">
						<RadialActivityChart
							mode="hours"
							data={data}
							theme={theme}
							colorBlindMode={colorBlindMode}
						/>
					</ChartErrorBoundary>
					<ChartErrorBoundary theme={theme} chartName="Activity by Day of Week">
						<RadialActivityChart
							mode="weekday"
							data={data}
							theme={theme}
							colorBlindMode={colorBlindMode}
						/>
					</ChartErrorBoundary>
				</div>
			</DashboardSection>
		</DashboardTabPanel>
	);
}
