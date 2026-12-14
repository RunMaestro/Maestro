import { Trophy } from 'lucide-react';
import type { AchievementCardProps, AchievementCardVariant } from '../types';
import { AchievementShareButton } from '../../AchievementShareButton';

interface AchievementCardHeaderProps extends AchievementCardProps {
	variant?: AchievementCardVariant;
}

export function AchievementCardHeader({
	theme,
	autoRunStats,
	globalStats,
	usageStats,
	handsOnTimeMs,
	leaderboardRegistration,
	variant = 'standard',
}: AchievementCardHeaderProps) {
	const share = (
		<AchievementShareButton
			theme={theme}
			autoRunStats={autoRunStats}
			globalStats={globalStats}
			usageStats={usageStats}
			handsOnTimeMs={handsOnTimeMs}
			leaderboardRegistration={leaderboardRegistration}
		/>
	);
	// The theatre card has no title row: the hero's "Now conducting" line names
	// it, and the share button sits in the card's top corner.
	if (variant === 'theatre') {
		return <div className="absolute top-2.5 right-2.5 z-10">{share}</div>;
	}
	return (
		<div className="flex items-center justify-between mb-3">
			<div className="flex items-center gap-2">
				<Trophy className="w-4 h-4" style={{ color: '#FFD700' }} />
				<span className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
					Maestro Achievements
				</span>
			</div>

			{share}
		</div>
	);
}
