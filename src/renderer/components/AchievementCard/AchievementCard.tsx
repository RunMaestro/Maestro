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
			className={theatre ? 'relative p-3.5 rounded-lg border' : 'p-3 rounded border'}
			style={
				theatre
					? {
							// The gilt hairline and a velvet glow behind the portrait; the
							// card itself stays the theme's.
							borderColor: `${THEATRE_COLORS.gold}88`,
							background: `radial-gradient(ellipse at 14% 35%, ${THEATRE_COLORS.velvetTop}55, transparent 60%), ${theme.colors.bgActivity}`,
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
			>
				<BadgeProgressToNext
					theme={theme}
					nextBadge={viewModel.nextBadge}
					timeRemaining={viewModel.timeRemaining}
					progressPercent={viewModel.progressPercent}
				/>
				{/* At the top level there is no next badge, so the celebration takes
				    the progress bar's place beside the portrait. */}
				{viewModel.hasMaxLevel && <MaxLevelCelebration theme={theme} />}
			</BadgeHero>

			{/* In the theatre the level pips (marquee bulbs) sit under the portrait,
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
				totalRuns={viewModel.totalRuns}
			/>

			{!theatre && progression}

			<BadgeHistoryTimeline theme={theme} badgeHistory={autoRunStats.badgeHistory} />
		</div>
	);
}

export default AchievementCard;
