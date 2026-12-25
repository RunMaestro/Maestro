import { blendColors, readableTextOn } from '../../shared/colorContrast';
import type { Theme } from '../types';
import { getElevatedSurfaceColors } from './elevatedSurface';

/**
 * The active theme as Studio reads it: the same palette, with the colors it
 * sets text in lifted just enough to read where Studio draws them. Several
 * themes keep dimmed text near 3:1. Menus sit one quiet step off the page
 * (the page's own white on a light theme) rather than on a slab of grey.
 */
export function studioReadableTheme(theme: Theme): Theme {
	const base = theme.colors;
	const raised = blendColors(base.bgMain, base.textMain, 0.06);
	const c = { ...base, surfaceElevated: theme.mode === 'light' ? base.bgMain : raised };
	const menu = getElevatedSurfaceColors(c).background;
	const pages = [c.bgMain, c.bgSidebar, raised];
	const accent = readableTextOn(c.accent, pages);
	return {
		...theme,
		colors: {
			...c,
			// Secondary text is the main text turned down, never a hue of its own: a
			// theme's blue reads as a link. It also sits in menus, on a chosen row.
			textDim: readableTextOn(blendColors(c.bgMain, c.textMain, 0.68), [
				...pages,
				c.bgActivity,
				menu,
				blendColors(menu, accent, 0.16),
			]),
			success: readableTextOn(c.success, pages),
			warning: readableTextOn(c.warning, pages),
			error: readableTextOn(c.error, pages),
			accent,
			accentForeground: readableTextOn(c.accentForeground, [accent]),
		},
	};
}

const codeColors = new Map<string, string>();

/**
 * A syntax color that still reads on the page, on a diff's green and red rows,
 * and (`marked`) on the stronger patch behind the words that changed.
 */
export function studioCodeColor(color: string, theme: Theme, marked = false): string {
	const { bgMain, success, error } = theme.colors;
	const key = `${color}|${bgMain}|${success}|${error}|${marked}`;
	let readable = codeColors.get(key);
	if (readable === undefined) {
		const tint = marked ? 0.3 : 0.16;
		readable = readableTextOn(color, [
			bgMain,
			blendColors(bgMain, success, tint),
			blendColors(bgMain, error, tint),
		]);
		codeColors.set(key, readable);
	}
	return readable;
}
