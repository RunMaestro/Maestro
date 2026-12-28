import { useLayoutEffect, useRef, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { useStableCallback } from '../../../hooks/utils/useStableCallback';
import { useEventListener } from '../../../hooks/utils/useEventListener';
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
	allBadges: ConductorBadge[];
	theme: Theme;
	isUnlocked: boolean;
}

/**
 * The card for one level, over the progression bar. Rendered by the bar
 * itself (not by the segment), so it can be clamped inside the bar's width at
 * every level while its arrow still points at the level's own segment. It is
 * wide rather than tall, portrait on the left and text on the right: it opens
 * upward when it fits, otherwise toward the side with more space. Each
 * level shares the tallest content footprint; constrained cards scroll.
 */
export function BadgeTooltip({ badge, allBadges, theme, isUnlocked }: BadgeTooltipProps) {
	const { cardLeft, arrowLeft } = getBadgeTooltipPlacement(badge.level);

	const anchorRef = useRef<HTMLDivElement>(null);
	const gridRef = useRef<HTMLDivElement>(null);
	const [space, setSpace] = useState<{ height: number | undefined; below: boolean }>({
		height: undefined,
		below: false,
	});
	const measureSpace = useStableCallback(() => {
		const anchor = anchorRef.current;
		if (!anchor) return;
		const rect = anchor.getBoundingClientRect();
		let top = 0;
		let bottom = window.innerHeight;
		for (let parent = anchor.parentElement; parent; parent = parent.parentElement) {
			if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(parent).overflowY)) {
				const bounds = parent.getBoundingClientRect();
				top = Math.max(top, bounds.top + parent.clientTop);
				bottom = Math.min(bottom, bounds.top + parent.clientTop + parent.clientHeight);
			}
		}
		const above = Math.max(0, rect.top - top - 16);
		const below = Math.max(0, bottom - rect.bottom - 16);
		const contentHeight = Math.max(
			0,
			...Array.from(gridRef.current?.children ?? [], (el) => el.scrollHeight)
		);
		const openBelow = above < contentHeight && below > above;
		const next = { height: openBelow ? below : above, below: openBelow };
		setSpace((prev) => (prev.height === next.height && prev.below === next.below ? prev : next));
	});
	useLayoutEffect(() => {
		measureSpace();
		if (typeof ResizeObserver === 'undefined') return;
		const observer = new ResizeObserver(measureSpace);
		for (let el: HTMLElement | null = anchorRef.current; el; el = el.parentElement) {
			observer.observe(el);
		}
		if (gridRef.current) observer.observe(gridRef.current);
		return () => observer.disconnect();
	}, [measureSpace]);
	useEventListener('resize', measureSpace);
	useEventListener('scroll', measureSpace, { capture: true });

	return (
		<div ref={anchorRef} className="absolute inset-0 pointer-events-none">
			<div
				ref={gridRef}
				className={`absolute grid rounded-lg z-[100] pointer-events-auto ${space.below ? 'top-full mt-2' : 'bottom-full mb-2'}`}
				style={{
					...elevatedSurfaceStyle(theme),
					left: cardLeft,
					width: BADGE_TOOLTIP_WIDTH,
					maxHeight: space.height,
					gridTemplateRows: 'minmax(0, 1fr)',
				}}
				onClick={(e) => e.stopPropagation()}
			>
				{/* All levels occupy one grid cell, so the tallest content sets the height.
				    Invisible levels still size it, but cannot receive focus or clicks. */}
				{allBadges.map((candidate) => {
					const active = candidate.level === badge.level;
					return (
						<div
							key={candidate.id}
							className="flex flex-col gap-2 min-h-0 overflow-y-auto p-3"
							data-testid={active ? 'badge-tooltip' : undefined}
							data-level={candidate.level}
							style={{ gridArea: '1 / 1', visibility: active ? 'visible' : 'hidden' }}
							aria-hidden={!active || undefined}
						>
							<div className="flex gap-3 flex-shrink-0">
								<ConductorPortrait
									badge={candidate}
									size={TOOLTIP_PORTRAIT_SIZE}
									locked={!isUnlocked}
									className="rounded-md flex-shrink-0"
								/>
								<div className="flex-1 min-w-0 break-words">
									<div
										className="text-lg font-bold leading-tight"
										style={{ color: theme.colors.accent }}
									>
										Level {candidate.level}
									</div>
									<div className="font-bold text-sm mb-1" style={{ color: theme.colors.textMain }}>
										{candidate.name}
									</div>
									<p className="text-xs mb-1" style={{ color: theme.colors.textDim }}>
										{candidate.description}
									</p>
									<p
										className="text-xs italic"
										aria-hidden={!isUnlocked || undefined}
										style={{
											color: theme.colors.textMain,
											visibility: active && isUnlocked ? 'visible' : 'hidden',
										}}
									>
										"{candidate.flavorText}"
									</p>
								</div>
							</div>

							<div
								className="flex flex-wrap flex-shrink-0 items-center justify-between gap-x-3 gap-y-1 text-xs pt-2 mt-auto border-t"
								style={{ borderColor: theme.colors.border }}
							>
								<span style={{ color: theme.colors.textDim }}>
									Required: {formatCumulativeTime(candidate.requiredTimeMs)}
								</span>
								<button
									onClick={(e) => {
										e.stopPropagation();
										openUrl(candidate.exampleConductor.wikipediaUrl);
									}}
									className="flex items-center gap-1 hover:underline min-w-0"
									style={{ color: theme.colors.accent }}
								>
									<ExternalLink className="w-3 h-3 flex-shrink-0" />
									<span className="break-words text-left">{candidate.exampleConductor.name}</span>
								</button>
								<span className="grid">
									<span
										style={{
											gridArea: '1 / 1',
											color: theme.colors.success,
											visibility: active && isUnlocked ? 'visible' : 'hidden',
										}}
										aria-hidden={!isUnlocked || undefined}
									>
										Unlocked
									</span>
									<span
										style={{
											gridArea: '1 / 1',
											color: theme.colors.textDim,
											visibility: active && !isUnlocked ? 'visible' : 'hidden',
										}}
										aria-hidden={isUnlocked || undefined}
									>
										Locked
									</span>
								</span>
							</div>
						</div>
					);
				})}
			</div>

			<div
				className={`absolute w-0 h-0 z-[100] ${space.below ? 'top-full mt-0.5' : 'bottom-full mb-0.5'}`}
				style={{
					left: arrowLeft,
					borderLeft: '6px solid transparent',
					borderRight: '6px solid transparent',
					[space.below ? 'borderBottom' : 'borderTop']: `6px solid ${theme.colors.border}`,
				}}
				aria-hidden="true"
			/>
		</div>
	);
}
