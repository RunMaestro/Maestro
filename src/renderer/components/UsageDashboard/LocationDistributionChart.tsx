/**
 * LocationDistributionChart ("Query Location")
 *
 * Donut showing how many of the range's queries this machine ran for Local
 * agents vs Remote (SSH) agents, labeled with the mode pill's words. A Hosted
 * agent's queries run on its host and are recorded in the host's stats, so they
 * are not in either slice. The Overview draws it only when at least one query
 * ran remotely: for everyone else it would be a permanent 100% Local ring.
 */

import { memo, useMemo } from 'react';
import type { Theme } from '../../types';
import type { StatsAggregation } from '../../hooks/stats/useStats';
import { COLORBLIND_BINARY_PALETTE } from '../../constants/colorblindPalettes';
import { formatNumber } from '../../../shared/formatters';
import { DistributionDonut, type DonutSliceDatum } from './DistributionDonut';
import { accentBrightness } from './delegationColors';
import { AGENT_MODE_LABELS } from '../../utils/agentModeLabels';
import { ChartCard } from './primitives';

interface LocationDistributionChartProps {
	/** Aggregated stats data from the API */
	data: StatsAggregation;
	/** Current theme for styling */
	theme: Theme;
	/** Enable colorblind-friendly colors */
	colorBlindMode?: boolean;
}

/** An emerald that contrasts with the accent (which colors Local). */
function remoteColor(theme: Theme): string {
	const brightness = accentBrightness(theme);
	if (brightness === null) return '#22c55e';
	return brightness > 128 ? '#059669' : '#34d399';
}

export const LocationDistributionChart = memo(function LocationDistributionChart({
	data,
	theme,
	colorBlindMode = false,
}: LocationDistributionChartProps) {
	const slices = useMemo(
		(): DonutSliceDatum[] => [
			{
				key: 'local',
				label: AGENT_MODE_LABELS.local,
				value: data.byLocation?.local ?? 0,
				color: colorBlindMode ? COLORBLIND_BINARY_PALETTE.primary : theme.colors.accent,
			},
			{
				key: 'remote',
				label: AGENT_MODE_LABELS.remote,
				value: data.byLocation?.remote ?? 0,
				color: colorBlindMode ? COLORBLIND_BINARY_PALETTE.secondary : remoteColor(theme),
			},
		],
		[data.byLocation, theme, colorBlindMode]
	);
	const total = slices.reduce((sum, slice) => sum + slice.value, 0);

	return (
		<ChartCard
			theme={theme}
			title="Query Location"
			headerClassName="flex items-center justify-between mb-4"
			empty={total === 0}
			emptyMessage="No queries in this range"
			emptyHeight={160}
			role="figure"
			ariaLabel="Query location chart showing queries run by Local and Remote agents."
		>
			<DistributionDonut
				slices={slices}
				theme={theme}
				formatValue={formatNumber}
				centerCaption="queries"
				ariaLabel="Query location"
				testId="location-donut"
			/>
		</ChartCard>
	);
});

export default LocationDistributionChart;
