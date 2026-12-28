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
	// The theatre card (About) has no title row: the hero's "Now conducting" line
	// names it, and About shares it with its own "Share Your Card" button, which
	// shows the image in full before it is copied or saved.
	if (variant === 'theatre') return null;
	return (
		<div className="flex items-center justify-between mb-3">
			<div className="flex items-center gap-2">
				<Trophy className="w-4 h-4" style={{ color: '#FFD700' }} />
				<span className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
					Maestro Achievements
				</span>
			</div>

			<AchievementShareButton
				theme={theme}
				autoRunStats={autoRunStats}
				globalStats={globalStats}
				usageStats={usageStats}
				handsOnTimeMs={handsOnTimeMs}
				leaderboardRegistration={leaderboardRegistration}
			/>
		</div>
	);
}
