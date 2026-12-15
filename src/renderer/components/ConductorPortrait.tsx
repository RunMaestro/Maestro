import { useState, type CSSProperties } from 'react';
import type { ConductorBadge } from '../constants/conductorBadges';
import { getConductorPortraitSrc, getNoBadgePortraitSrc } from '../utils/conductorPortraits';
import { MaestroSilhouette } from './MaestroSilhouette';

/** The dark "stage" behind a portrait or the silhouette that stands in for one. */
export const CONDUCTOR_PORTRAIT_STAGE = '#2d2d44';

/** Alt text of the level-0 painting. */
export const NO_BADGE_PORTRAIT_ALT = 'No badge yet: an empty orchestra';

interface ConductorPortraitProps {
	/** The level to paint. `null` (no badge yet) paints the empty orchestra. */
	badge: ConductorBadge | null;
	/** Edge of the square box the portrait fills, in px. The caller crops it (a circle, a rounded tile). */
	size: number;
	/** A level not reached yet: dimmed greyscale, so it still reads as something to look forward to. */
	locked?: boolean;
	/** Opacity of the silhouette fallback (only drawn when there is no painting or it fails to load). */
	silhouetteOpacity?: number;
	className?: string;
	style?: CSSProperties;
}

/**
 * A conductor level's painted portrait, filling a square box.
 *
 * Every surface that shows a level's face goes through here, so they all
 * agree on the file (`getConductorPortraitSrc`), the crop, the locked look,
 * and the fallback: when a level has no painting, or its file fails to load,
 * the box shows `MaestroSilhouette` on the same dark stage. Level 0 (`badge`
 * null) paints the empty orchestra (`getNoBadgePortraitSrc`), with the same
 * silhouette fallback.
 */
export function ConductorPortrait({
	badge,
	size,
	locked = false,
	silhouetteOpacity = 1,
	className = '',
	style,
}: ConductorPortraitProps) {
	const src = badge ? getConductorPortraitSrc(badge.id) : getNoBadgePortraitSrc();
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const showPainting = src !== null && failedSrc !== src;

	return (
		<div
			className={`flex items-center justify-center overflow-hidden ${className}`.trim()}
			style={{
				width: size,
				height: size,
				backgroundColor: CONDUCTOR_PORTRAIT_STAGE,
				filter: locked ? 'grayscale(1) brightness(0.75)' : undefined,
				opacity: locked ? 0.55 : undefined,
				...style,
			}}
			data-testid="conductor-portrait"
			data-portrait={showPainting ? 'painting' : 'silhouette'}
			data-locked={locked || undefined}
		>
			{showPainting ? (
				<img
					src={src}
					alt={badge ? `${badge.name} portrait` : NO_BADGE_PORTRAIT_ALT}
					className="w-full h-full object-cover select-none"
					draggable={false}
					onError={() => setFailedSrc(src)}
				/>
			) : (
				<MaestroSilhouette
					variant="light"
					size={Math.round(size * 0.64)}
					style={{ opacity: silhouetteOpacity }}
				/>
			)}
		</div>
	);
}
