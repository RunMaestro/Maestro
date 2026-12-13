import type { CSSProperties } from 'react';
import type { Theme } from '../../../types';

export const BADGE_TOTAL_LEVELS = 11;
export const GOLD_COLOR = '#FFD700';
export const ORANGE_COLOR = '#FF6B35';

/** The gap between progression bar segments (`gap-1`). */
export const PROGRESSION_SEGMENT_GAP = '0.25rem';

/** The level card's width: wide, but never wider than the bar it sits over. */
export const BADGE_TOOLTIP_WIDTH = 'min(26rem, 100%)';

/**
 * Where a level's card sits over the progression bar, as CSS lengths against
 * the bar's width: `arrowLeft` puts the arrow's 12px base under the level's
 * segment, and `cardLeft` centers the card on that segment, clamped so the
 * card never leaves the bar. The modal's content area scrolls, so anything
 * past the bar's edges would be clipped.
 */
export function getBadgeTooltipPlacement(
	level: number,
	totalLevels: number = BADGE_TOTAL_LEVELS
): { cardLeft: string; arrowLeft: string } {
	const gaps = totalLevels - 1;
	const segmentCenter = `((100% - ${gaps} * ${PROGRESSION_SEGMENT_GAP}) * ${
		(level - 0.5) / totalLevels
	} + ${level - 1} * ${PROGRESSION_SEGMENT_GAP})`;
	return {
		cardLeft: `clamp(0px, calc(${segmentCenter} - ${BADGE_TOOLTIP_WIDTH} / 2), calc(100% - ${BADGE_TOOLTIP_WIDTH}))`,
		arrowLeft: `calc(${segmentCenter} - 6px)`,
	};
}

function normalizeHexColor(color: string): string | null {
	if (!color.startsWith('#') || (color.length !== 4 && color.length !== 7)) {
		return null;
	}

	const hex = color.slice(1);
	if (!/^[0-9a-fA-F]+$/.test(hex)) {
		return null;
	}

	if (hex.length === 3) {
		return `#${hex
			.split('')
			.map((char) => char + char)
			.join('')}`.toLowerCase();
	}

	return `#${hex}`.toLowerCase();
}

function fallbackHexColor(color1: string, color2: string): string {
	return normalizeHexColor(color1) ?? normalizeHexColor(color2) ?? '#000000';
}

export function interpolateColor(color1: string, color2: string, t: number): string {
	const normalizedColor1 = normalizeHexColor(color1);
	const normalizedColor2 = normalizeHexColor(color2);

	if (!normalizedColor1 || !normalizedColor2) {
		return fallbackHexColor(color1, color2);
	}

	const safeT = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0;
	const hex1 = normalizedColor1.slice(1);
	const hex2 = normalizedColor2.slice(1);

	const r1 = parseInt(hex1.substring(0, 2), 16);
	const g1 = parseInt(hex1.substring(2, 4), 16);
	const b1 = parseInt(hex1.substring(4, 6), 16);

	const r2 = parseInt(hex2.substring(0, 2), 16);
	const g2 = parseInt(hex2.substring(2, 4), 16);
	const b2 = parseInt(hex2.substring(4, 6), 16);

	if ([r1, g1, b1, r2, g2, b2].some((value) => Number.isNaN(value))) {
		return fallbackHexColor(color1, color2);
	}

	const r = Math.round(r1 + (r2 - r1) * safeT);
	const g = Math.round(g1 + (g2 - g1) * safeT);
	const b = Math.round(b1 + (b2 - b1) * safeT);

	return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}

export function getProgressRingSegmentColor(
	level: number,
	isUnlocked: boolean,
	theme: Theme
): string {
	if (!isUnlocked) {
		return theme.colors.border;
	}

	if (level <= 3) {
		return theme.colors.accent;
	}

	if (level <= 7) {
		const t = (level - 3) / 4;
		return interpolateColor(theme.colors.accent, GOLD_COLOR, t);
	}

	const t = (level - 7) / 4;
	return interpolateColor(GOLD_COLOR, ORANGE_COLOR, t);
}

export function getProgressionSegmentColor(
	level: number,
	isUnlocked: boolean,
	theme: Theme
): string {
	if (!isUnlocked) {
		return theme.colors.border;
	}

	if (level <= 3) {
		return theme.colors.accent;
	}

	if (level <= 7) {
		return GOLD_COLOR;
	}

	return ORANGE_COLOR;
}

export function getProgressionSegmentStyle(
	level: number,
	currentLevel: number,
	theme: Theme
): CSSProperties {
	const isUnlocked = level <= currentLevel;
	const isCurrent = level === currentLevel;

	return {
		backgroundColor: getProgressionSegmentColor(level, isUnlocked, theme),
		opacity: isUnlocked ? 1 : 0.5,
		border: isUnlocked ? 'none' : `1px dashed ${theme.colors.textDim}`,
		boxShadow: isCurrent ? `0 0 0 2px ${theme.colors.bgActivity}, 0 0 0 4px ${GOLD_COLOR}` : 'none',
	};
}
