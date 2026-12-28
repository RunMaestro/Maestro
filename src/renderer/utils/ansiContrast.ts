/**
 * Keeping colored terminal output readable on its own background.
 *
 * A light theme's "white" ANSI slots are dark, so they read on a light terminal. A program that
 * prints white on black then gets dark on dark. xterm corrects such a cell itself
 * (`minimumContrastRatio`); output converted to HTML goes through `keepAnsiTextReadable()`.
 */

import { AA_LARGE_CONTRAST, cssColorToHex, readableTextOn } from '../../shared/colorContrast';
import type { Theme } from '../types';

/**
 * The contrast kept between a cell's text and its own background. The built-in light palettes
 * already clear it on the plain background, so only a cell with a background of its own changes.
 */
export function terminalMinimumContrast(theme: Theme): number {
	return theme.mode === 'light' ? AA_LARGE_CONTRAST : 1;
}

const HTML_TOKEN = /<[^>]*>|[^<]+/g;
const COLOR_STYLE = /style="(background-)?color:([^";]+)"/;

/**
 * Correct the text of every run in `ansi-to-html` output that sets a background too close to its
 * own color. `defaultColor` is the color of text the output does not color itself.
 */
export function keepAnsiTextReadable(
	html: string,
	defaultColor: string,
	threshold: number
): string {
	if (threshold <= 1 || !html.includes('background-color:')) return html;

	// The colors in force inside each open tag, innermost last.
	const open: Array<{ color: string; background?: string }> = [{ color: defaultColor }];
	return html.replace(HTML_TOKEN, (token) => {
		const current = open[open.length - 1];
		if (token.startsWith('</')) {
			if (open.length > 1) open.pop();
			return token;
		}
		if (token.startsWith('<')) {
			const style = COLOR_STYLE.exec(token);
			if (!style) open.push(current);
			else if (style[1]) open.push({ ...current, background: style[2] });
			else open.push({ ...current, color: style[2] });
			return token;
		}
		const color = cssColorToHex(current.color);
		const background = cssColorToHex(current.background);
		if (!color || !background) return token;
		const readable = readableTextOn(color, [background], threshold);
		return readable === color ? token : `<span style="color:${readable}">${token}</span>`;
	});
}
