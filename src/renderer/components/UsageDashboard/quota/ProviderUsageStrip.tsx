/**
 * The strip across the top of the Provider Usage tab: one cell per source with
 * a plan quota, then "Refresh all". It shows which source is close to a limit
 * or locked out before the user scrolls, and a click goes to that group.
 */

import type { Theme } from '../../../types';
import { quotaNeedsLoginText, quotaSourceSizeText, type QuotaTotals } from '../footerSummary';
import { resolveQuotaFillColor } from './quotaFormatting';
import { QuotaRefreshButton } from './quotaPrimitives';
import { useAllQuotaSourcesBusy, type QuotaProviderId, type QuotaSource } from './quotaSources';
import { useQuotaRefreshAction } from './useQuotaRefresh';

/** Cells stack on a phone, so the dividing line moves from the left edge to the top. */
const DIVIDED_CELL = 'border-t sm:border-t-0 sm:border-l';

interface ProviderUsageStripProps {
	sources: readonly QuotaSource[];
	/** What each group has reported so far. A source without an entry shows its name alone. */
	totals: Partial<Record<QuotaProviderId, QuotaTotals>>;
	theme: Theme;
	onSelectSource: (source: QuotaSource) => void;
}

export function ProviderUsageStrip({
	sources,
	totals,
	theme,
	onSelectSource,
}: ProviderUsageStripProps) {
	const { isBusy, handleRefresh } = useQuotaRefreshAction({
		refreshing: useAllQuotaSourcesBusy(sources),
		doRefresh: async () => {
			await Promise.all(sources.map((source) => source.sample()));
		},
		refreshHotkey: true,
	});
	return (
		<div
			className="flex flex-col sm:flex-row rounded-lg border overflow-hidden select-none"
			style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
			data-testid="provider-usage-strip"
		>
			{sources.map((source, index) => (
				<SourceCell
					key={source.toolType}
					source={source}
					totals={totals[source.toolType]}
					theme={theme}
					divided={index > 0}
					onSelect={() => onSelectSource(source)}
				/>
			))}
			<div
				className={`flex items-center justify-center px-4 py-3 ${DIVIDED_CELL}`}
				style={{ borderColor: theme.colors.border }}
			>
				<QuotaRefreshButton
					theme={theme}
					label="Refresh all"
					onRefresh={handleRefresh}
					isBusy={isBusy}
					testId="provider-usage-refresh-all"
					ariaLabel="Refresh usage for every provider"
					showHotkeyHint
				/>
			</div>
		</div>
	);
}

function SourceCell({
	source,
	totals,
	theme,
	divided,
	onSelect,
}: {
	source: QuotaSource;
	totals: QuotaTotals | undefined;
	theme: Theme;
	divided: boolean;
	onSelect: () => void;
}) {
	const size = totals ? quotaSourceSizeText(totals) : null;
	const needsLogin = totals ? quotaNeedsLoginText(totals) : null;
	const peak = totals?.peakPercent ?? null;
	return (
		<button
			type="button"
			onClick={onSelect}
			className={`card-button flex-1 min-w-0 px-4 py-3 text-left transition-colors hover:bg-white/5 ${divided ? DIVIDED_CELL : ''}`}
			style={{ borderColor: theme.colors.border }}
			title={`Go to ${source.label}`}
			data-testid={`provider-usage-cell-${source.toolType}`}
		>
			<div className="flex items-baseline justify-between gap-3 text-sm font-medium">
				<span className="truncate" style={{ color: theme.colors.textMain }}>
					{source.label}
				</span>
				{peak !== null && (
					<span className="shrink-0" style={{ color: resolveQuotaFillColor(peak, theme) }}>
						{Math.round(peak)}% peak
					</span>
				)}
			</div>
			<div className="mt-1 flex items-baseline justify-between gap-3 text-xs">
				<span
					className="truncate"
					style={{ color: theme.colors.textDim }}
					title={size ?? undefined}
				>
					{size}
				</span>
				{needsLogin && (
					<span className="shrink-0" style={{ color: theme.colors.warning }}>
						{needsLogin}
					</span>
				)}
			</div>
		</button>
	);
}
