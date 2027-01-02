/**
 * UsageDashboardFooter
 *
 * The dashboard's status bar: what range is loaded (left), a per-tab readout of
 * what you are actually looking at (center), and the escape hatch (right).
 *
 * Equal outer tracks keep the summary centered against the window. Give it
 * up to half the row when there is room for the range and database size
 * on each side. Narrow windows keep roughly a third for each cell.
 */

import { memo } from 'react';
import { Database } from 'lucide-react';
import type { Theme } from '../../types';
import type { FooterSummaryTab } from './footerSummary';
import { usePublishedFooterSummary } from './useFooterSummary';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';

interface UsageDashboardFooterProps {
	theme: Theme;
	/** Tab currently on screen - selects which published summary to show. */
	viewMode: FooterSummaryTab;
	/** Left-hand range label, e.g. "Showing Last 30 Days". */
	rangeLabel: string;
	/**
	 * Summary for tabs the modal itself describes. A panel-published summary
	 * wins: the panel owns the data, so it knows about filters and fetches the
	 * modal cannot see.
	 */
	fallbackSummary: string | null;
	/** Formatted stats database size, or null while unknown. */
	databaseSizeLabel: string | null;
}

export const UsageDashboardFooter = memo(function UsageDashboardFooter({
	theme,
	viewMode,
	rangeLabel,
	fallbackSummary,
	databaseSizeLabel,
}: UsageDashboardFooterProps) {
	const published = usePublishedFooterSummary(viewMode);
	const summary = published?.text ?? fallbackSummary;
	const warning = published?.tone === 'warning';
	// Three equal columns need ~110px each on a phone, which truncates every one
	// of them to nothing - "Showing Last 30 Days" became "S..". The Esc hint
	// is already gone there (`data-shortcut-hint`), so the row becomes the two
	// readouts that survive: the per-tab summary, which is the useful one and
	// takes the space, and the database chip.
	const phone = usePhoneLayout();

	if (phone) {
		return (
			<div
				className="px-3 py-2 border-t flex items-center gap-3 text-xs flex-shrink-0"
				style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
			>
				<span
					className="truncate flex-1 min-w-0"
					style={warning ? { color: theme.colors.warning } : undefined}
					title={summary ?? rangeLabel}
					data-testid="usage-dashboard-footer-summary"
				>
					{summary ?? rangeLabel}
				</span>
				{databaseSizeLabel && (
					<span
						className="flex items-center gap-1 flex-shrink-0"
						title="Stats database size"
						data-testid="database-size-indicator"
					>
						<Database className="w-3 h-3" />
						{databaseSizeLabel}
					</span>
				)}
			</div>
		);
	}

	return (
		<div
			className="px-6 py-3 border-t grid items-center gap-4 text-xs flex-shrink-0"
			style={{
				gridTemplateColumns:
					'minmax(0, 1fr) fit-content(clamp(32%, 100% - 34rem, 50%)) minmax(0, 1fr)',
				borderColor: theme.colors.border,
				color: theme.colors.textDim,
			}}
		>
			<div className="flex items-center gap-4 min-w-0">
				<span className="truncate">{rangeLabel}</span>
				{databaseSizeLabel && (
					<span
						className="flex items-center gap-1 flex-shrink-0"
						title="Stats database size"
						data-testid="database-size-indicator"
					>
						<Database className="w-3 h-3" />
						{databaseSizeLabel}
					</span>
				)}
			</div>

			<div className="min-w-0 text-center">
				{summary && (
					<span
						className="truncate block"
						style={warning ? { color: theme.colors.warning } : undefined}
						title={summary}
						data-testid="usage-dashboard-footer-summary"
					>
						{summary}
					</span>
				)}
			</div>

			<div className="min-w-0 text-right">
				<span className="truncate block" data-shortcut-hint="">
					Press Esc to close
				</span>
			</div>
		</div>
	);
});

export default UsageDashboardFooter;
