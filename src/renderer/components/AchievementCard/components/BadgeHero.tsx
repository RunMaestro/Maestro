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
/** The theatre's medallion (portrait and gold ring) at its smallest, px. */
const THEATRE_PORTRAIT_SIZE = 88;
const THEATRE_RING = 3;

interface BadgeHeroProps {
	currentBadge: ConductorBadge | null;
	currentLevel: number;
	theme: Theme;
	/** Rendered under the badge name (the progress to the next level). */
	children?: ReactNode;
	variant?: AchievementCardVariant;
	/** Theatre only: the medallion's size, px. */
	portraitSize?: number;
}

/**
 * About Maestro's hero, set like a playbill: the portrait as a gold medallion
 * centered on the card's top edge (its top half hangs over the hall above),
 * with the level as a "Now conducting" line in gilt, the name, and the
 * progress centered under it. The level pips below carry the progress the
 * standard ring shows. Nothing here animates its size: About measures the card
 * to fit the medallion to the window.
 */
function TheatreBadgeHero({
	currentBadge,
	currentLevel,
	theme,
	children,
	portraitSize = THEATRE_PORTRAIT_SIZE,
}: BadgeHeroProps) {
	const hasBadge = currentLevel > 0;
	const inner = portraitSize - THEATRE_RING * 2;
	return (
		<div className="flex flex-col items-center text-center mb-3">
			<div
				className="relative flex-shrink-0 rounded-full overflow-hidden"
				style={{
					width: portraitSize,
					height: portraitSize,
					marginTop: -portraitSize / 2,
					border: `${THEATRE_RING}px solid ${THEATRE_COLORS.gold}`,
					outline: '2px solid #6b4a0c',
					boxShadow: hasBadge
						? `0 0 0 5px ${THEATRE_COLORS.goldBright}55, 0 0 26px ${THEATRE_COLORS.goldBright}55`
						: `0 0 0 5px ${THEATRE_COLORS.goldBright}22`,
				}}
				data-testid="badge-hero-medallion"
			>
				{/* The current level's painting fills the ring; level 0 paints the empty orchestra at full strength (the faded silhouette is only its load-error fallback). */}
				<ConductorPortrait
					badge={hasBadge ? currentBadge : null}
					size={inner}
					silhouetteOpacity={hasBadge ? 1 : 0.3}
					style={hasBadge ? undefined : { backgroundColor: theme.colors.bgMain }}
				/>
			</div>

			<div
				className="font-mono uppercase text-2xs font-bold max-w-full truncate mt-3.5"
				style={{ color: theatreGoldOn(theme.colors.bgActivity), letterSpacing: '0.28em' }}
				data-testid={hasBadge ? 'badge-hero-level' : undefined}
			>
				{hasBadge ? `Now conducting · Level ${currentLevel} of 11` : 'Level 0 of 11'}
			</div>
			{currentBadge ? (
				<div
					className="text-2xl font-bold max-w-full truncate mt-0.5"
					style={{ color: theme.colors.textMain }}
				>
					{currentBadge.name}
				</div>
			) : (
				<>
					<div className="text-2xl font-bold mt-0.5" style={{ color: theme.colors.textDim }}>
						No Badge Yet
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Complete 15 minutes of AutoRun to unlock
					</div>
				</>
			)}
			{children && <div className="w-full max-w-md text-left">{children}</div>}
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
