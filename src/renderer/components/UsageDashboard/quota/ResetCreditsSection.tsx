/**
 * ResetCreditsSection - the "Usage resets" block under an account's usage bars:
 * a header with the count, then one row per reset with a "Reset now" button.
 *
 * Presentational only. Each provider's wrapper (`CodexResetCredits`,
 * `ClaudeResetGrants`) owns the reads, the spend rules, and the confirmation,
 * and hands this component ready-to-render rows, so the two providers cannot
 * drift apart in how a reset looks or where its button sits.
 */

import { memo } from 'react';
import { RotateCcw, Ticket } from 'lucide-react';

import type { Theme } from '../../../types';

export interface ResetCreditRow {
	id: string;
	title: string;
	/** Second line: expiry and origin. */
	subtitle: string;
	/** Button tooltip: the spend verdict, reachable before the click. */
	buttonTitle?: string;
	/** True when this row's reset cannot be spent right now. */
	disabled?: boolean;
}

interface ResetCreditsSectionProps {
	/** Count shown beside the header. */
	available: number;
	/** Extra header text after the count, e.g. "· 1 would take effect now". */
	countNote?: string;
	error?: string;
	/** Show the loading line (the list has not been read yet). */
	loading: boolean;
	rows: ResetCreditRow[];
	/** A spend is in flight on this account; every button waits. */
	redeeming: boolean;
	onRedeem: (row: ResetCreditRow) => void;
	/** Shown when there are no rows and the account still reports inventory. */
	emptyMessage?: string;
	theme: Theme;
	testIdPrefix: string;
}

export const ResetCreditsSection = memo(function ResetCreditsSection({
	available,
	countNote,
	error,
	loading,
	rows,
	redeeming,
	onRedeem,
	emptyMessage,
	theme,
	testIdPrefix,
}: ResetCreditsSectionProps) {
	return (
		<div
			className="mt-2 pt-2 border-t"
			style={{ borderColor: `${theme.colors.border}80` }}
			data-testid={`${testIdPrefix}-reset-credits`}
		>
			<div className="flex items-center gap-2 mb-1.5">
				<Ticket className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
				<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
					Usage resets
				</span>
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					{available} available
					{countNote ?? ''}
				</span>
			</div>

			{error && (
				<p className="text-xs mb-1.5" style={{ color: theme.colors.warning }}>
					{error}
				</p>
			)}

			{loading && (
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					Loading resets...
				</p>
			)}

			{rows.map((row) => (
				<div
					key={row.id}
					className="flex items-center gap-2 py-1"
					data-testid={`${testIdPrefix}-reset-credit-${row.id}`}
				>
					{/* Button first: the action is what the row is for, and parking it
					    at the far right of a full-width panel strands it acres away
					    from the reset it acts on. */}
					<button
						type="button"
						disabled={redeeming || row.disabled}
						onClick={() => onRedeem(row)}
						className="flex items-center gap-1.5 px-2 py-1 rounded text-xs font-medium transition-colors hover:opacity-80 disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
						style={{
							backgroundColor: `${theme.colors.accent}22`,
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}40`,
						}}
						title={row.buttonTitle}
						data-testid={`${testIdPrefix}-reset-credit-redeem-${row.id}`}
					>
						<RotateCcw className="w-3 h-3" />
						{redeeming ? 'Resetting...' : 'Reset now'}
					</button>
					<div className="flex flex-col min-w-0 flex-1">
						<span className="text-xs truncate" style={{ color: theme.colors.textMain }}>
							{row.title}
						</span>
						<span className="text-xs" style={{ color: theme.colors.textDim }}>
							{row.subtitle}
						</span>
					</div>
				</div>
			))}

			{rows.length === 0 && !loading && emptyMessage && (
				<p className="text-xs" style={{ color: theme.colors.textDim }}>
					{emptyMessage}
				</p>
			)}
		</div>
	);
});
