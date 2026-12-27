import { useState } from 'react';
import { ChevronDown, History } from 'lucide-react';
import type { AutoRunStats, Theme } from '../../../types';
import {
	getBadgeHistoryRows,
	shouldShowBadgeHistory,
	theatreTimelinePanelHeight,
	theatreTimelineRowCount,
	THEATRE_TIMELINE_GAP,
	THEATRE_TIMELINE_ROW_HEIGHT,
} from '../utils/badgeHistory';
import { getProgressionSegmentColor } from '../utils/badgeStyles';
import type { AchievementCardVariant, BadgeHistoryRow } from '../types';
import '../AchievementCard.css';

interface BadgeHistoryTimelineProps {
	theme: Theme;
	badgeHistory: AutoRunStats['badgeHistory'];
	/** The level reached, so levels with no recorded unlock still get a row. */
	currentBadgeLevel: number;
	/** `theatre` prints the rows in two columns of a known height. */
	variant?: AchievementCardVariant;
	/** The open state, when the owner decides it. Absent, the timeline keeps its own. */
	open?: boolean;
	onToggle?: () => void;
}

function TimelineRow({ row, theme }: { row: BadgeHistoryRow; theme: Theme }) {
	return (
		<>
			<div className="flex items-center gap-2 min-w-0">
				<div
					className="w-4 h-4 flex-shrink-0 rounded-full flex items-center justify-center text-2xs font-bold"
					style={{
						background: getProgressionSegmentColor(row.badge.level, true, theme),
						color: '#000',
					}}
				>
					{row.badge.level}
				</div>
				<span className="truncate" style={{ color: theme.colors.textMain }}>
					{row.badge.shortName}
				</span>
			</div>
			<span style={{ color: theme.colors.textDim }}>{row.dateLabel}</span>
		</>
	);
}

export function BadgeHistoryTimeline({
	theme,
	badgeHistory,
	currentBadgeLevel,
	variant = 'standard',
	open,
	onToggle,
}: BadgeHistoryTimelineProps) {
	const [ownExpanded, setOwnExpanded] = useState(false);
	const historyExpanded = open ?? ownExpanded;

	const rows = getBadgeHistoryRows(badgeHistory, currentBadgeLevel);
	if (!shouldShowBadgeHistory(rows)) {
		return null;
	}

	return (
		<div className="mt-3">
			<button
				onClick={onToggle ?? (() => setOwnExpanded((current) => !current))}
				className="flex items-center gap-1.5 text-xs w-full hover:opacity-80 transition-opacity"
				style={{ color: theme.colors.textDim }}
				aria-expanded={historyExpanded}
				data-testid="badge-timeline-toggle"
			>
				<History className="w-3 h-3" />
				<span>Path to the Podium: Timeline</span>
				<ChevronDown
					className={`w-3 h-3 ml-auto transition-transform duration-200 ${
						historyExpanded ? 'rotate-180' : ''
					}`}
				/>
			</button>
			{historyExpanded &&
				(variant === 'theatre' ? (
					<div
						className="achievement-timeline"
						style={{
							height: theatreTimelinePanelHeight(rows.length),
							marginTop: THEATRE_TIMELINE_GAP,
							gridTemplateRows: `repeat(${theatreTimelineRowCount(rows.length)}, ${THEATRE_TIMELINE_ROW_HEIGHT}px)`,
							backgroundColor: theme.colors.bgMain,
						}}
						data-testid="badge-timeline"
					>
						{rows.map((row) => (
							<div key={row.level} className="achievement-timeline-row">
								<TimelineRow row={row} theme={theme} />
							</div>
						))}
					</div>
				) : (
					<div
						className="mt-2 p-2 rounded space-y-1.5 max-h-32 overflow-y-auto"
						style={{ backgroundColor: theme.colors.bgMain }}
						data-testid="badge-timeline"
					>
						{rows.map((row) => (
							<div key={row.level} className="flex items-center justify-between text-xs">
								<TimelineRow row={row} theme={theme} />
							</div>
						))}
					</div>
				))}
		</div>
	);
}
