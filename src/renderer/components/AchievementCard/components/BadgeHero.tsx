import type { ReactNode } from 'react';
import type { Theme } from '../../../types';
import type { ConductorBadge } from '../../../constants/conductorBadges';
import { ConductorPortrait } from '../../ConductorPortrait';
import { GOLD_COLOR } from '../utils/badgeStyles';
import { BadgeProgressRing } from './BadgeProgressRing';
import type { AchievementCardVariant } from '../types';
import { THEATRE_COLORS, theatreGoldOn } from '../../../utils/theatrePalette';

/** Outer edge of the progress ring, px. */
const RING_SIZE = 96;
/** Gap from the ring's outer edge to the portrait circle, px. */
const PORTRAIT_INSET = 7;
const PORTRAIT_SIZE = RING_SIZE - PORTRAIT_INSET * 2;
const PORTRAIT_BORDER = 2;
/** The theatre's portrait, gold ring included, px. */
const THEATRE_PORTRAIT_SIZE = 88;
const THEATRE_RING = 3;

interface BadgeHeroProps {
	currentBadge: ConductorBadge | null;
	currentLevel: number;
	theme: Theme;
	/** Rendered under the badge name, beside the portrait (the progress to the next level). */
	children?: ReactNode;
	variant?: AchievementCardVariant;
}

/**
 * About Maestro's hero: the portrait in a solid gold ring (the level pips
 * below the hero carry the progress the standard ring shows), and the level as
 * a "Now conducting" line in gilt over the name.
 */
function TheatreBadgeHero({ currentBadge, currentLevel, theme, children }: BadgeHeroProps) {
	const hasBadge = currentLevel > 0;
	const inner = THEATRE_PORTRAIT_SIZE - THEATRE_RING * 2;
	return (
		<div className="flex items-center gap-4 mb-3 pr-8">
			<div
				className="relative flex-shrink-0 rounded-full overflow-hidden"
				style={{
					width: THEATRE_PORTRAIT_SIZE,
					height: THEATRE_PORTRAIT_SIZE,
					border: `${THEATRE_RING}px solid ${THEATRE_COLORS.gold}`,
					outline: '2px solid #6b4a0c',
					boxShadow: hasBadge
						? `0 0 0 5px ${THEATRE_COLORS.goldBright}55, 0 0 26px ${THEATRE_COLORS.goldBright}55`
						: `0 0 0 5px ${THEATRE_COLORS.goldBright}22`,
				}}
			>
				{/* The current level's painting fills the ring; level 0 paints the empty orchestra at full strength (the faded silhouette is only its load-error fallback). */}
				<ConductorPortrait
					badge={hasBadge ? currentBadge : null}
					size={inner}
					silhouetteOpacity={hasBadge ? 1 : 0.3}
					style={hasBadge ? undefined : { backgroundColor: theme.colors.bgMain }}
				/>
			</div>

			<div className="flex-1 min-w-0">
				<div
					className="font-mono uppercase text-2xs font-bold truncate"
					style={{ color: theatreGoldOn(theme.colors.bgActivity), letterSpacing: '0.28em' }}
					data-testid={hasBadge ? 'badge-hero-level' : undefined}
				>
					{hasBadge ? `Now conducting · Level ${currentLevel} of 11` : 'Level 0 of 11'}
				</div>
				{currentBadge ? (
					<div
						className="text-lg font-bold truncate mt-0.5"
						style={{ color: theme.colors.textMain }}
					>
						{currentBadge.name}
					</div>
				) : (
					<>
						<div className="text-lg font-bold mt-0.5" style={{ color: theme.colors.textDim }}>
							No Badge Yet
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Complete 15 minutes of AutoRun to unlock
						</div>
					</>
				)}
				{children}
			</div>
		</div>
	);
}

export function BadgeHero(props: BadgeHeroProps) {
	if (props.variant === 'theatre') return <TheatreBadgeHero {...props} />;
	const { currentBadge, currentLevel, theme, children } = props;
	const hasBadge = currentLevel > 0;
	return (
		<div className="flex items-center gap-4 mb-3">
			<div className="relative flex-shrink-0" style={{ width: RING_SIZE, height: RING_SIZE }}>
				<BadgeProgressRing currentLevel={currentLevel} size={RING_SIZE} theme={theme} />

				<div
					className="absolute rounded-full overflow-hidden"
					style={{
						top: PORTRAIT_INSET,
						left: PORTRAIT_INSET,
						width: PORTRAIT_SIZE,
						height: PORTRAIT_SIZE,
						border: `${PORTRAIT_BORDER}px solid ${hasBadge ? GOLD_COLOR : theme.colors.border}`,
					}}
				>
					{/* The current level's painting fills the circle; level 0 paints the empty orchestra at full strength (the faded silhouette is only its load-error fallback). */}
					<ConductorPortrait
						badge={hasBadge ? currentBadge : null}
						size={PORTRAIT_SIZE - PORTRAIT_BORDER * 2}
						silhouetteOpacity={hasBadge ? 1 : 0.3}
						style={hasBadge ? undefined : { backgroundColor: theme.colors.bgMain }}
					/>
				</div>

				{hasBadge && (
					<div
						className="absolute flex items-center justify-center text-xs font-bold"
						style={{
							top: -2,
							right: -2,
							width: 22,
							height: 22,
							borderRadius: '50%',
							background: `linear-gradient(135deg, ${GOLD_COLOR} 0%, #FFA500 100%)`,
							color: '#000',
							boxShadow: '0 2px 4px rgba(0,0,0,0.3)',
						}}
						data-testid="badge-hero-level"
					>
						{currentLevel}
					</div>
				)}
			</div>

			<div className="flex-1 min-w-0">
				{currentBadge ? (
					<>
						<div className="font-medium truncate" style={{ color: theme.colors.textMain }}>
							{currentBadge.name}
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Level {currentBadge.level} of 11
						</div>
					</>
				) : (
					<>
						<div className="font-medium" style={{ color: theme.colors.textDim }}>
							No Badge Yet
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Complete 15 minutes of AutoRun to unlock
						</div>
					</>
				)}
				{children}
			</div>
		</div>
	);
}
