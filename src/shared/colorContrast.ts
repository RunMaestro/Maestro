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
 * Keep this file dependency-free so it can be imported from the main process,
 * the renderer, and the web builds.
 */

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

/**
 * Normalize an OPAQUE CSS color to `#rrggbb` so it can be fed to the math in
 * this file. Accepts `#rgb`, `#rrggbb`, `#rrggbbff`, and `rgb()`/`rgba()` in
 * both comma and space syntax - which covers everything `getComputedStyle`
 * reports for `color` and `fill`. Returns null for anything translucent
 * (its effective color depends on what is behind it), named colors, `hsl()`,
 * `none`, and `url(...)` paint servers.
 */
export function cssColorToHex(value: string | null | undefined): string | null {
	if (!value) return null;
	const color = value.trim().toLowerCase();

	const short = /^#([a-f\d])([a-f\d])([a-f\d])$/.exec(color);
	if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;

	const long = /^#([a-f\d]{6})(ff)?$/.exec(color);
	if (long) return `#${long[1]}`;

	const fn =
		/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/.exec(
			color
		);
	if (!fn) return null;
	if (fn[4] !== undefined) {
		const alpha = Number(fn[4]) / (fn[5] ? 100 : 1);
		if (!(alpha >= 1)) return null;
	}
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
