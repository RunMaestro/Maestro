/**
 * Color math for keeping foreground/background pairs legible.
 *
 * Themeable surfaces (diagram fills, charts, badges) are frequently derived
 * from a theme's accent or background, which means a theme whose accent sits
 * close to its text color can end up painting near-identical colors on top of
 * each other. `readableTextOn` is the guard: give it the color you want and
 * every background it may be drawn on, and it returns a color that clears
 * WCAG AA - nudging the theme's own color rather than snapping to black/white.
 *
 * Keep this file free of DOM and Node dependencies so it can be imported from
 * the main process, the renderer, and the web builds.
 */

import { namedCssColorToHex } from './cssColor';

/** WCAG 2.1 minimum contrast ratio for normal-size text. */
export const AA_CONTRAST = 4.5;

/** WCAG 2.1 minimum contrast ratio for large (>=18pt / >=14pt bold) text. */
export const AA_LARGE_CONTRAST = 3;

/**
 * Convert a `#rrggbb` color to RGB components. Returns null for any other form
 * (named colors, `rgb()`, `hsl()`, 3-digit shorthand) - callers treat an
 * unparseable color as "leave it alone".
 */
export function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
	const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
	return result
		? {
				r: parseInt(result[1], 16),
				g: parseInt(result[2], 16),
				b: parseInt(result[3], 16),
			}
		: null;
}

function toHex(value: number): string {
	return value.toString(16).padStart(2, '0');
}

/** Hue in degrees, saturation and lightness in percent (the CSS Color 4 conversion). */
function hslToHex(hue: number, saturation: number, lightness: number): string {
	const s = Math.min(100, saturation) / 100;
	const l = Math.min(100, lightness) / 100;
	const channel = (n: number) => {
		const k = (((n + hue / 30) % 12) + 12) % 12;
		const value = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return toHex(Math.round(value * 255));
	};
	return `#${channel(0)}${channel(8)}${channel(4)}`;
}

/** One CSS number of a sane length, so `..` never parses and a huge one never reaches Infinity. */
const CSS_NUMBER = '((?:\\d{1,9}(?:\\.\\d{1,20})?|\\.\\d{1,20}))';
/** A comma or white space. The two never overlap, so a long malformed value fails in linear time. */
const CSS_SEPARATOR = '(?:\\s*,\\s*|\\s+)';
const CSS_ALPHA = `\\s*(?:[,/]\\s*${CSS_NUMBER}(%?)\\s*)?`;

const RGB_COLOR = new RegExp(
	`^rgba?\\(\\s*${[CSS_NUMBER, CSS_NUMBER, CSS_NUMBER].join(CSS_SEPARATOR)}${CSS_ALPHA}\\)$`
);
const HSL_COLOR = new RegExp(
	`^hsla?\\(\\s*(-?)${CSS_NUMBER}(?:deg)?${CSS_SEPARATOR}${CSS_NUMBER}%?${CSS_SEPARATOR}${CSS_NUMBER}%?${CSS_ALPHA}\\)$`
);

/**
 * Normalize an OPAQUE CSS color to `#rrggbb` so it can be fed to the math in
 * this file. Accepts `#rgb`, `#rrggbb`, `#rrggbbff`, named colors, and
 * `rgb()`/`rgba()`/`hsl()`/`hsla()` in both comma and space syntax - everything
 * `getComputedStyle` reports for `color` and `fill`, and the forms a custom
 * theme may be typed in. Returns null for anything translucent (its effective
 * color depends on what is behind it), `none`, `oklch()`, and `url(...)` paint
 * servers.
 */
export function cssColorToHex(value: string | null | undefined): string | null {
	if (!value) return null;
	const color = value.trim().toLowerCase();

	const short = /^#([a-f\d])([a-f\d])([a-f\d])$/.exec(color);
	if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;

	const long = /^#([a-f\d]{6})(ff)?$/.exec(color);
	if (long) return `#${long[1]}`;

	const isOpaque = (alpha: string | undefined, percent: string | undefined) =>
		alpha === undefined || Number(alpha) / (percent ? 100 : 1) >= 1;

	const hsl = HSL_COLOR.exec(color);
	if (hsl) {
		const hue = hsl[1] ? -hsl[2] : +hsl[2];
		return isOpaque(hsl[5], hsl[6]) ? hslToHex(hue, +hsl[3], +hsl[4]) : null;
	}

	const fn = RGB_COLOR.exec(color);
	if (!fn) return namedCssColorToHex(color);
	if (!isOpaque(fn[4], fn[5])) return null;
	const channel = (raw: string) => Math.min(255, Math.max(0, Math.round(Number(raw))));
	return `#${toHex(channel(fn[1]))}${toHex(channel(fn[2]))}${toHex(channel(fn[3]))}`;
}

/** A 0-255 sRGB channel as linear light, 0 to 1. */
function linearChannel(value: number): number {
	const c = value / 255;
	return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** OKLab coordinates of a `#rrggbb` color. */
function oklab(hex: string): [number, number, number] | null {
	const rgb = hexToRgb(hex);
	if (!rgb) return null;
	const [r, g, b] = [rgb.r, rgb.g, rgb.b].map(linearChannel);
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
	];
}

/**
 * How different two `#rrggbb` colors look (OKLab distance x100). Two series in one
 * chart need about 15. Null when either is not `#rrggbb`.
 */
export function colorDistance(a: string, b: string): number | null {
	const from = oklab(a);
	const to = oklab(b);
	return from && to ? 100 * Math.hypot(...from.map((value, i) => value - to[i])) : null;
}

/**
 * Shift a color toward white (positive percent) or black (negative percent).
 * The shift is a flat offset on each channel, so hue is broadly preserved.
 */
export function adjustBrightness(hex: string, percent: number): string {
	const rgb = hexToRgb(hex);
	if (!rgb) return hex;

	const adjust = (value: number) =>
		Math.min(255, Math.max(0, Math.round(value + (255 * percent) / 100)));
	return `#${toHex(adjust(rgb.r))}${toHex(adjust(rgb.g))}${toHex(adjust(rgb.b))}`;
}

/** RGB of any color {@link cssColorToHex} can read, so an imported `rgb()` theme is measured too. */
function opaqueRgb(color: string): ReturnType<typeof hexToRgb> {
	return hexToRgb(cssColorToHex(color) ?? color);
}

/**
 * Mix two colors. `ratio` is how much of `color2` ends up in the result
 * (0 = all `color1`, 1 = all `color2`).
 */
export function blendColors(color1: string, color2: string, ratio: number): string {
	const rgb1 = opaqueRgb(color1);
	const rgb2 = opaqueRgb(color2);
	if (!rgb1 || !rgb2) return color1;

	const mix = (a: number, b: number) => Math.round(a * (1 - ratio) + b * ratio);
	return `#${toHex(mix(rgb1.r, rgb2.r))}${toHex(mix(rgb1.g, rgb2.g))}${toHex(mix(rgb1.b, rgb2.b))}`;
}

/**
 * Flatten `color` at `alpha` opacity over `bgColor` into an opaque color.
 * Useful where a renderer only accepts solid fills (SVG diagram output, canvas
 * charts) but the design calls for a tint.
 */
export function transparentize(color: string, bgColor: string, alpha: number): string {
	return blendColors(bgColor, color, alpha);
}

/**
 * WCAG relative luminance of an sRGB color (0 = black, 1 = white).
 * Returns null when the color can't be parsed.
 */
export function relativeLuminance(color: string): number | null {
	const rgb = opaqueRgb(color);
	if (!rgb) return null;

	return (
		0.2126 * linearChannel(rgb.r) + 0.7152 * linearChannel(rgb.g) + 0.0722 * linearChannel(rgb.b)
	);
}

/**
 * WCAG 2.1 contrast ratio between two colors (1 = identical, 21 = black on
 * white). Returns 21 when either color can't be parsed: we only downgrade a
 * color we can actually measure, so an exotic custom-theme value is left alone.
 */
export function contrastRatio(a: string, b: string): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	if (la === null || lb === null) return 21;

	const lighter = Math.max(la, lb);
	const darker = Math.min(la, lb);
	return (lighter + 0.05) / (darker + 0.05);
}

/** True when `foreground` clears `threshold` against every background given. */
export function isReadableOn(
	foreground: string,
	backgrounds: string[],
	threshold = AA_CONTRAST
): boolean {
	return backgrounds.every((bg) => contrastRatio(foreground, bg) >= threshold);
}

/**
 * Pick a foreground that stays legible on every background it will be painted on.
 *
 * When `preferred` already clears `threshold` against all `backgrounds` it is
 * returned untouched, so themed surfaces keep their intended color. Otherwise it
 * is nudged toward white or black - whichever direction gains contrast - in small
 * steps, and the first step that clears the threshold wins. The result still
 * reads as the theme's color instead of a hard-coded black/white pasted in from
 * another palette.
 *
 * When the backgrounds span both extremes (a near-white fill and a near-black
 * fill sharing one label color), no single color can clear the threshold; the
 * best available endpoint is returned.
 */
export function readableTextOn(
	preferred: string,
	backgrounds: string[],
	threshold = AA_CONTRAST
): string {
	if (backgrounds.length === 0) return preferred;

	const worstCase = (fg: string) => Math.min(...backgrounds.map((bg) => contrastRatio(fg, bg)));
	if (worstCase(preferred) >= threshold) return preferred;

	const towardWhite = worstCase('#ffffff') >= worstCase('#000000');
	for (let step = 5; step <= 100; step += 5) {
		const candidate = adjustBrightness(preferred, towardWhite ? step : -step);
		if (worstCase(candidate) >= threshold) return candidate;
	}
	return towardWhite ? '#ffffff' : '#000000';
}

/** Keep the pill tint opaque and readable when its underlying surface is known. */
export const tintedPillColors = (color: string, surface?: string) => {
	const bg = surface ? transparentize(color, surface, 0x20 / 255) : color + '20';
	return {
		bg,
		text: surface ? readableTextOn(color, [bg]) : color,
		border: color + '40',
	};
};

export type StatusColorRole = 'success' | 'warning' | 'error';

/**
 * Pick a WCAG AA-compliant foreground color for a solid `background` fill.
 *
 * Chooses whichever of the theme's own `bgMain` or `textMain` poles contrasts
 * better against `background`, then nudges it through `readableTextOn` if it
 * still falls short of `threshold`. That preserves the theme's palette harmony
 * instead of snapping to raw black or white, while guaranteeing legible text
 * on every dark, light, vibe, custom, and plugin theme.
 *
 * Non-hex opaque CSS colors (`rgb(...)`, `#rgb`) are normalized via
 * `cssColorToHex` first. Unparseable colors (`oklch(...)`, `var(...)`) fall
 * back to `accentForeground ?? bgMain`.
 */
export function contrastForegroundOn(
	background: string,
	colors: { bgMain: string; textMain: string; accentForeground?: string },
	threshold = AA_CONTRAST
): string {
	const normalizedBg = cssColorToHex(background);
	if (!normalizedBg) {
		return colors.accentForeground ?? colors.bgMain;
	}
	const bgMainHex = cssColorToHex(colors.bgMain) ?? '#000000';
	const textMainHex = cssColorToHex(colors.textMain) ?? '#ffffff';
	const preferred =
		contrastRatio(bgMainHex, normalizedBg) >= contrastRatio(textMainHex, normalizedBg)
			? bgMainHex
			: textMainHex;
	return readableTextOn(preferred, [normalizedBg], threshold);
}

/**
 * Resolve the WCAG AA-compliant foreground color for a theme's `success`,
 * `warning`, or `error` fill. Honors an explicit `successForeground` /
 * `warningForeground` / `errorForeground` override when the theme declares one;
 * otherwise derives it via `contrastForegroundOn`.
 */
export function getStatusForeground(
	colors: {
		bgMain: string;
		textMain: string;
		accentForeground?: string;
		success: string;
		warning: string;
		error: string;
		successForeground?: string;
		warningForeground?: string;
		errorForeground?: string;
	},
	role: StatusColorRole
): string {
	const override =
		role === 'success'
			? colors.successForeground
			: role === 'warning'
				? colors.warningForeground
				: colors.errorForeground;
	if (override) return override;
	return contrastForegroundOn(colors[role], colors);
}

/**
 * Infer `'light'` or `'dark'` from a surface background's relative luminance.
 * Matches `elevatedSurface.ts`'s 0.4 luminance threshold so custom light themes
 * receive light-mode gloss opt-out, hover direction, and Follow System slot routing.
 */
export function inferThemeMode(bgMain: string): 'light' | 'dark' {
	const hex = cssColorToHex(bgMain);
	const luminance = hex ? relativeLuminance(hex) : null;
	return luminance !== null && luminance > 0.4 ? 'light' : 'dark';
}
