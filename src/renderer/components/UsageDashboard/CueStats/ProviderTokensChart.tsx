import { memo, useMemo } from 'react';
import type { Theme } from '../../../types';
import type { CueStatsByGroup } from '../../../../shared/cue-stats-types';
import { formatTokensCompact } from '../../../../shared/formatters';
import { getSeriesColor } from '../chartUtils';
import { ChartCard, HorizontalBarList, type HorizontalBarItem } from '../primitives';
import { totalTokens } from './cueStatsUtils';

/**
 * Tokens per PROVIDER (Claude Code, Codex, ...). `cue_events` knows the agent
 * that ran each job only by id, and the aggregation keys this rollup by the
 * agent's provider type (labelled with its display name in main), so the
 * panel says provider, not agent.
 */
export const ProviderTokensChart = memo(function ProviderTokensChart({
	rows,
	theme,
	colorBlindMode,
}: {
	rows: CueStatsByGroup[];
	theme: Theme;
	colorBlindMode: boolean;
}) {
	const items = useMemo<HorizontalBarItem[]>(() => {
		const sorted = [...rows].sort((a, b) => totalTokens(b.totals) - totalTokens(a.totals));
		return sorted.map((row, idx) => {
			const tokens = totalTokens(row.totals);
			return {
				key: row.key,
				label: row.label,
				value: tokens,
				color: getSeriesColor(idx, theme, colorBlindMode),
				valueLabel: formatTokensCompact(tokens),
			};
		});
	}, [rows, theme, colorBlindMode]);

	return (
		<ChartCard
			theme={theme}
			title="Tokens by Provider"
			testId="cue-stats-agent-chart"
			role="figure"
			ariaLabel="Total tokens by provider"
		>
			<HorizontalBarList
				items={items}
				theme={theme}
				fixedLabelWidth={140}
				rowHeight={28}
				barHeight={20}
				valueClassName="text-xs font-mono text-right"
				valueStyle={{ width: 64 }}
				emptyMessage="No provider data."
				emptyClassName="text-sm py-4"
			/>
		</ChartCard>
	);
});
