import type { GlobalAgentStats } from '../../../shared/types';
import { formatCost, formatCostCompact, formatDurationHuman } from '../../../shared/formatters';
import { toLocalYmd } from '../../../shared/localDay';
import { formatTokensCompact } from '../../utils/formatters';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import { Spinner } from '../ui/Spinner';
import { GlobalStatsMeta } from '../GlobalStatsMeta';
import {
	TheatreTicket,
	TheatreTicketHeading,
	TheatreTicketLine,
	TheatreTicketRow as Row,
} from '../ui/TheatreTicket';
import './AboutTheatre.css';

interface AboutStatsTicketProps {
	globalStats: GlobalAgentStats | null;
	/** Nothing to show yet (the first answer has not arrived). */
	loading: boolean;
	/** The totals are final; until then they still count up. */
	isComplete: boolean;
	/** Global hands-on time, ms. */
	handsOnTimeMs: number;
}

/**
 * About Maestro's Global Statistics, printed as the house's admission ticket:
 * the stub holds the first-use date, the body the lifetime totals with the
 * total cost large at the foot (compact from $100K, the exact figure in its
 * tooltip). Cream stock and ink in every theme.
 *
 * A known cost is a total only when its coverage is complete (or not reported,
 * the legacy reading); a partial one is labeled a floor, and sessions that
 * reported no cost read "Unknown", never $0.00.
 */
export function AboutStatsTicket({
	globalStats,
	loading,
	isComplete,
	handsOnTimeMs,
}: AboutStatsTicketProps) {
	// Cost coverage comes from main (`GlobalAgentStats.costCoverage`); absent
	// means no counted provider reports one and `hasCostData` alone decides.
	const costCoverage = globalStats?.costCoverage;
	const costPartial =
		!!globalStats?.hasCostData && costCoverage !== undefined && costCoverage !== 'complete';
	const costUnknown = !!globalStats && !globalStats.hasCostData && costCoverage === 'unknown';
	const firstUsedMs = globalStats?.firstUsedMs;
	const totalCostUsd = globalStats?.totalCostUsd ?? 0;

	return (
		<TheatreTicket
			testId="about-stats-ticket"
			stub={
				firstUsedMs !== undefined ? (
					<>
						<span className="about-ticket-since">Using Maestro since</span>
						<span className="about-ticket-date" data-testid="about-first-used">
							{toLocalYmd(firstUsedMs)}
						</span>
					</>
				) : (
					<>
						<span className="about-ticket-house" aria-hidden="true">
							MAESTRO
						</span>
						<span className="about-ticket-stars" aria-hidden="true">
							★★★
						</span>
					</>
				)
			}
		>
			<div className="flex items-center gap-2">
				<TheatreTicketHeading>Global Statistics</TheatreTicketHeading>
				{!isComplete && <Spinner size={11} color={THEATRE_COLORS.ticketInkSoft} />}
				<GlobalStatsMeta
					stats={globalStats}
					color={THEATRE_COLORS.ticketInkSoft}
					warningColor={THEATRE_COLORS.ticketCost}
				/>
			</div>

			{loading ? (
				<div className="flex items-center justify-center py-5 gap-2 text-xs">
					<Spinner size={16} color={THEATRE_COLORS.ticketInkSoft} />
					<span>Loading stats...</span>
				</div>
			) : globalStats ? (
				<>
					<div className="theatre-ticket-grid">
						<Row label="Sessions">{formatTokensCompact(globalStats.totalSessions)}</Row>
						<Row label="Messages">{formatTokensCompact(globalStats.totalMessages)}</Row>
						<Row label="Input Tokens">{formatTokensCompact(globalStats.totalInputTokens)}</Row>
						<Row label="Output Tokens">{formatTokensCompact(globalStats.totalOutputTokens)}</Row>
						{(globalStats.totalCacheReadTokens > 0 || globalStats.totalCacheCreationTokens > 0) && (
							<>
								<Row label="Cache Read">
									{formatTokensCompact(globalStats.totalCacheReadTokens)}
								</Row>
								<Row label="Cache Creation">
									{formatTokensCompact(globalStats.totalCacheCreationTokens)}
								</Row>
							</>
						)}
						{handsOnTimeMs > 0 && (
							<Row label="Hands-on Time">{formatDurationHuman(handsOnTimeMs)}</Row>
						)}
					</div>

					{(globalStats.hasCostData || costUnknown) && (
						<TheatreTicketLine>
							<span>Total Cost</span>
							{globalStats.hasCostData ? (
								<span
									data-testid="about-total-cost"
									data-cost-coverage={costPartial ? 'partial' : 'complete'}
									className={`about-ticket-cost ${!isComplete ? 'animate-pulse' : ''}`}
									title={
										costPartial
											? `At least ${formatCost(totalCostUsd)}: some sessions reported a partial or no cost`
											: formatCost(totalCostUsd)
									}
								>
									{formatCostCompact(totalCostUsd)}
									{costPartial && <span className="about-ticket-note"> (partial)</span>}
								</span>
							) : (
								<span
									data-testid="about-total-cost"
									data-cost-coverage="unknown"
									className="theatre-ticket-value"
									style={{ color: THEATRE_COLORS.ticketInkSoft }}
									title="Sessions were counted but none reported a cost"
								>
									Unknown
								</span>
							)}
						</TheatreTicketLine>
					)}
				</>
			) : (
				<div className="text-xs text-center py-4">No sessions found</div>
			)}
		</TheatreTicket>
	);
}
