import { memo, useMemo } from 'react';
import type { Theme } from '../../../types';
import type { CueStatsByGroup } from '../../../../shared/cue-stats-types';
import { formatNumber } from '../../../../shared/formatters';
import { getSeriesColor } from '../chartUtils';
import { ChartCard, HorizontalBarList, type HorizontalBarItem } from '../primitives';

/**
 * Horizontal bar chart of runs by trigger type. Tells the user how Cue is
 * actually being used (file watches vs scheduled vs PR polls etc).
 */
export const TriggerTypeChart = memo(function TriggerTypeChart({
	rows,
	theme,
	colorBlindMode,
}: {
	rows: CueStatsByGroup[];
	theme: Theme;
	colorBlindMode: boolean;
}) {
	const items = useMemo<HorizontalBarItem[]>(() => {
		const sorted = [...rows].sort((a, b) => b.totals.occurrences - a.totals.occurrences);
		const total = sorted.reduce((sum, r) => sum + r.totals.occurrences, 0);
		return sorted.map((row, idx) => {
			const runs = row.totals.occurrences;
			const sharePct = total > 0 ? Math.round((runs / total) * 100) : 0;
			return {
				key: row.key,
				label: row.label,
				value: runs,
				color: getSeriesColor(idx, theme, colorBlindMode),
				testId: 'cue-stats-trigger-row',
				valueLabel: (
					<>
						{formatNumber(runs)}
						<span className="ml-1" style={{ color: theme.colors.textDim }}>
							({sharePct}%)
						</span>
					</>
				),
			};
		});
	}, [rows, theme, colorBlindMode]);

	return (
		<ChartCard
			theme={theme}
			title="By Trigger Type"
			testId="cue-stats-trigger-types"
			role="figure"
			ariaLabel="Runs by Cue trigger type"
		>
			<HorizontalBarList
				items={items}
				theme={theme}
				fixedLabelWidth={140}
				rowHeight={28}
				barHeight={20}
				valueClassName="text-xs font-mono text-right"
				valueStyle={{ width: 80 }}
				emptyMessage="No trigger data in this range."
			/>
		</ChartCard>
	);
});
