/**
 * The color a refusal is drawn in, on every chart that has one.
 *
 * It must not read as Failed, Completed or the accent (the token line), and a
 * theme can put any hue in those roles: a fixed violet is the accent in half the
 * dark themes. So it is the one of a few hues that sits furthest from all three.
 */

import type { Theme } from '../../types';
import { colorDistance, contrastRatio, cssColorToHex } from '../../../shared/colorContrast';

const ON_DARK = ['#a78bfa', '#60a5fa', '#22d3ee', '#e879f9'];
const ON_LIGHT = ['#7c3aed', '#2563eb', '#0e7490', '#a21caf'];

export function refusalColor(theme: Theme): string {
	const background = cssColorToHex(theme.colors.bgMain) ?? '#000000';
	const hues =
		contrastRatio('#ffffff', background) > contrastRatio('#000000', background)
			? ON_DARK
			: ON_LIGHT;
	const taken = [theme.colors.error, theme.colors.success, theme.colors.accent]
		.map(cssColorToHex)
		.filter((color): color is string => color !== null);
	const clearance = (hue: string) =>
		Math.min(...taken.map((color) => colorDistance(hue, color) ?? Infinity));
	return hues.reduce((best, hue) => (clearance(hue) > clearance(best) ? hue : best));
}
