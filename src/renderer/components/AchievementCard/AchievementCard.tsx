import type { AchievementCardShellProps } from './types';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import { useBadgeTooltipState } from './hooks/useBadgeTooltipState';
import { createAchievementCardViewModel } from './utils/achievementCardViewModel';
import {
	AchievementCardHeader,
	BadgeHero,
	BadgeHistoryTimeline,
	BadgeProgressionBar,
	BadgeProgressToNext,
	BadgeStatsGrid,
	MaxLevelCelebration,
} from './components';

export function AchievementCard({
	theme,
	autoRunStats,
	globalStats,
	usageStats,
	handsOnTimeMs,
	leaderboardRegistration,
	onEscapeWithBadgeOpen,
	variant = 'standard',
	portraitSize,
	timelineOpen,
	onToggleTimeline,
	afterStats,
	longestRunNote,
}: AchievementCardShellProps) {
	const viewModel = createAchievementCardViewModel(autoRunStats);
	const { selectedBadge, badgeContainerRef, toggleBadge } =
		useBadgeTooltipState(onEscapeWithBadgeOpen);
	const theatre = variant === 'theatre';
	const progression = (
		<BadgeProgressionBar
			theme={theme}
			allBadges={viewModel.allBadges}
			currentLevel={viewModel.currentLevel}
			selectedBadge={selectedBadge}
			badgeContainerRef={badgeContainerRef}
			onToggleBadge={toggleBadge}
			variant={variant}
		/>
	);

	return (
		<div
			// No top padding in the theatre: the medallion is centered on that edge.
			className={theatre ? 'relative px-3.5 pb-3.5 rounded-lg border' : 'p-3 rounded border'}
			style={
				theatre
					? {
							// The gilt hairline and a velvet glow under the medallion; the
							// card itself stays the theme's.
							borderColor: `${THEATRE_COLORS.gold}88`,
							background: `radial-gradient(ellipse 55% 75% at 50% 0%, ${THEATRE_COLORS.velvetTop}66, transparent 70%), ${theme.colors.bgActivity}`,
						}
					: {
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgActivity,
						}
			}
			data-variant={variant}
		>
			<AchievementCardHeader
				variant={variant}
				theme={theme}
				autoRunStats={autoRunStats}
				globalStats={globalStats}
				usageStats={usageStats}
				handsOnTimeMs={handsOnTimeMs}
				leaderboardRegistration={leaderboardRegistration}
			/>

			<BadgeHero
				currentBadge={viewModel.currentBadge}
				currentLevel={viewModel.currentLevel}
				theme={theme}
				variant={variant}
				portraitSize={portraitSize}
			>
				<BadgeProgressToNext
					theme={theme}
					nextBadge={viewModel.nextBadge}
					timeRemaining={viewModel.timeRemaining}
					progressPercent={viewModel.progressPercent}
				/>
				{/* At the top level there is no next badge, so the celebration takes
				    the progress bar's place by the portrait. */}
				{viewModel.hasMaxLevel && <MaxLevelCelebration theme={theme} />}
			</BadgeHero>

			{/* In the theatre the level pips (marquee bulbs) sit under the hero,
			    ahead of the tiles. */}
			{theatre && progression}

			<BadgeStatsGrid
				theme={theme}
				variant={variant}
				cumulativeTimeFormatted={viewModel.cumulativeTimeFormatted}
				cueTimeFormatted={viewModel.cueTimeFormatted}
				autoRunTimeFormatted={viewModel.autoRunTimeFormatted}
				cueSharePercent={viewModel.cueSharePercent}
				hasCueTime={viewModel.hasCueTime}
				longestRunFormatted={viewModel.longestRunFormatted}
				longestRunNote={longestRunNote}
				totalRuns={viewModel.totalRuns}
			/>

			{afterStats}

			{!theatre && progression}

			<BadgeHistoryTimeline
				theme={theme}
				badgeHistory={autoRunStats.badgeHistory}
				currentBadgeLevel={autoRunStats.currentBadgeLevel}
				variant={variant}
				open={timelineOpen}
				onToggle={onToggleTimeline}
			/>
		</div>
	);
}

export default AchievementCard;
