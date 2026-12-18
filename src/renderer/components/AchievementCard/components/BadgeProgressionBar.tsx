import { useState, type Ref } from 'react';
import type { Theme } from '../../../types';
import type { ConductorBadge } from '../../../constants/conductorBadges';
import { getProgressionSegmentStyle } from '../utils/badgeStyles';
import { BadgeTooltip } from './BadgeTooltip';
import type { AchievementCardVariant } from '../types';
import '../AchievementCard.css';

interface BadgeProgressionBarProps {
	theme: Theme;
	allBadges: ConductorBadge[];
	currentLevel: number;
	selectedBadge: number | null;
	badgeContainerRef: Ref<HTMLDivElement>;
	onToggleBadge: (level: number) => void;
	/** `theatre` draws each level as a marquee bulb, lit once reached, with no header row. */
	variant?: AchievementCardVariant;
}

export function BadgeProgressionBar({
	theme,
	allBadges,
	currentLevel,
	selectedBadge,
	badgeContainerRef,
	onToggleBadge,
	variant = 'standard',
}: BadgeProgressionBarProps) {
	const theatre = variant === 'theatre';
	// Hovering a segment previews its level; a click pins the card open so its
	// link can be reached. A hover wins over the pinned card while it lasts.
	const [hoveredBadge, setHoveredBadge] = useState<number | null>(null);
	const shownLevel = hoveredBadge ?? selectedBadge;
	const shownBadge = shownLevel === null ? null : allBadges.find((b) => b.level === shownLevel);

	return (
		<div ref={badgeContainerRef} className={theatre ? 'mb-3' : undefined}>
			{!theatre && (
				<div className="flex items-center justify-between mb-2">
					<span className="text-xs" style={{ color: theme.colors.textDim }}>
						Badge Progression
					</span>
					<span className="text-xs" style={{ color: theme.colors.textDim }}>
						{currentLevel}/{allBadges.length} unlocked
					</span>
				</div>
			)}
			<div className="relative flex gap-1">
				{allBadges.map((badge) => (
					<div
						key={badge.id}
						className={
							theatre
								? 'achievement-bulb-cell flex-1 flex justify-center py-1 cursor-pointer'
								: 'flex-1'
						}
						onClick={() => onToggleBadge(badge.level)}
						onMouseEnter={() => setHoveredBadge(badge.level)}
						onMouseLeave={() => setHoveredBadge(null)}
						data-testid={`badge-segment-${badge.level}`}
						data-lit={theatre ? badge.level <= currentLevel : undefined}
						aria-label={theatre ? `Level ${badge.level}: ${badge.name}` : undefined}
					>
						{theatre ? (
							<span
								className={`achievement-bulb ${badge.level <= currentLevel ? 'achievement-bulb--lit' : ''}`}
							/>
						) : (
							<div
								className="h-3 rounded-full cursor-pointer transition-all hover:scale-110"
								style={getProgressionSegmentStyle(badge.level, currentLevel, theme)}
							/>
						)}
					</div>
				))}
				{shownBadge && (
					<BadgeTooltip
						badge={shownBadge}
						allBadges={allBadges}
						theme={theme}
						isUnlocked={shownBadge.level <= currentLevel}
					/>
				)}
			</div>
		</div>
	);
}
