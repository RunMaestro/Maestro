import { ExternalLink } from 'lucide-react';
import type { Theme } from '../../../types';
import type { ConductorBadge } from '../../../constants/conductorBadges';
import { formatCumulativeTime } from '../../../constants/conductorBadges';
import { openUrl } from '../../../utils/openUrl';
import { elevatedSurfaceStyle } from '../../../utils/elevatedSurface';
import { ConductorPortrait } from '../../ConductorPortrait';
import { BADGE_TOOLTIP_WIDTH, getBadgeTooltipPlacement } from '../utils/badgeStyles';

/** Edge of the square portrait on the card's left, px. */
const TOOLTIP_PORTRAIT_SIZE = 104;

interface BadgeTooltipProps {
	badge: ConductorBadge;
	theme: Theme;
	isUnlocked: boolean;
}

/**
 * The card for one level, over the progression bar. Rendered by the bar
 * itself (not by the segment), so it can be clamped inside the bar's width at
 * every level while its arrow still points at the level's own segment. It is
 * wide rather than tall, portrait on the left and text on the right: it opens
 * upward inside a scrolling modal, and every pixel of height risks the top.
 */
export function BadgeTooltip({ badge, theme, isUnlocked }: BadgeTooltipProps) {
	const { cardLeft, arrowLeft } = getBadgeTooltipPlacement(badge.level);

	return (
		<>
			<div
				className="absolute bottom-full mb-2 p-3 rounded-lg z-[100]"
				style={{
					...elevatedSurfaceStyle(theme),
					left: cardLeft,
					width: BADGE_TOOLTIP_WIDTH,
				}}
				onClick={(e) => e.stopPropagation()}
				data-testid="badge-tooltip"
				data-level={badge.level}
			>
				<div className="flex gap-3">
					<ConductorPortrait
						badge={badge}
						size={TOOLTIP_PORTRAIT_SIZE}
						locked={!isUnlocked}
						className="rounded-md flex-shrink-0"
					/>
					<div className="flex-1 min-w-0">
						<div className="text-lg font-bold leading-tight" style={{ color: theme.colors.accent }}>
							Level {badge.level}
						</div>
						<div className="font-bold text-sm mb-1" style={{ color: theme.colors.textMain }}>
							{badge.name}
						</div>
						<p className="text-xs mb-1" style={{ color: theme.colors.textDim }}>
							{badge.description}
						</p>
						{isUnlocked && (
							<p className="text-xs italic" style={{ color: theme.colors.textMain }}>
								"{badge.flavorText}"
							</p>
						)}
					</div>
				</div>

				<div
					className="flex items-center justify-between gap-3 text-xs pt-2 mt-2 border-t"
					style={{ borderColor: theme.colors.border }}
				>
					<span style={{ color: theme.colors.textDim }}>
						Required: {formatCumulativeTime(badge.requiredTimeMs)}
					</span>
					<button
						onClick={(e) => {
							e.stopPropagation();
							openUrl(badge.exampleConductor.wikipediaUrl);
						}}
						className="flex items-center gap-1 hover:underline min-w-0"
						style={{ color: theme.colors.accent }}
					>
						<ExternalLink className="w-3 h-3 flex-shrink-0" />
						<span className="truncate">{badge.exampleConductor.name}</span>
					</button>
					{isUnlocked ? (
						<span style={{ color: theme.colors.success }}>Unlocked</span>
					) : (
						<span style={{ color: theme.colors.textDim }}>Locked</span>
					)}
				</div>
			</div>

			<div
				className="absolute bottom-full mb-0.5 w-0 h-0 z-[100]"
				style={{
					left: arrowLeft,
					borderLeft: '6px solid transparent',
					borderRight: '6px solid transparent',
					borderTop: `6px solid ${theme.colors.border}`,
				}}
				aria-hidden="true"
			/>
		</>
	);
}
