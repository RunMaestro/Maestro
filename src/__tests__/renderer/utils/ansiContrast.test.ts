import { describe, expect, it } from 'vitest';
import { createAnsiConverter } from '../../../renderer/hooks/ui/useAnsiConverter';
import { AA_LARGE_CONTRAST, contrastRatio } from '../../../shared/colorContrast';
import { THEMES } from '../../../shared/themes';

const solarized = THEMES['solarized-light'];
const WHITE_ON_BLACK = '\x1b[97;40m FAIL \x1b[0m done';

/** The color set closest to `text`, in `ansi-to-html` output. Fails when none is set. */
function colorOf(html: string, text: string): string {
	const before = html.slice(0, html.indexOf(text));
	const color = [...before.matchAll(/style="color:(#[\da-f]+)"/gi)].at(-1)?.[1];
	expect(color, `a color set on "${text}"`).toBeDefined();
	return color!;
}

describe('colored output on its own background', () => {
	it('keeps white on black readable on a light theme, whose white and black are both dark', () => {
		const html = createAnsiConverter(solarized).toHtml(WHITE_ON_BLACK);

		const background = /background-color:(#[\da-f]+)/i.exec(html)![1];
		expect(contrastRatio(colorOf(html, 'FAIL'), background)).toBeGreaterThanOrEqual(
			AA_LARGE_CONTRAST
		);
		expect(html.replace(/<[^>]*>/g, '')).toBe(' FAIL  done');
	});

	it('corrects text with a background and no color of its own', () => {
		const html = createAnsiConverter(solarized).toHtml('\x1b[1;40mbold\x1b[0m');
		expect(
			contrastRatio(colorOf(html, 'bold'), solarized.colors.ansiBlack!)
		).toBeGreaterThanOrEqual(AA_LARGE_CONTRAST);
	});

	it('leaves text on the plain background, and every dark theme, as converted', () => {
		expect(createAnsiConverter(solarized).toHtml('\x1b[97mplain\x1b[0m')).toBe(
			`<span style="color:${solarized.colors.ansiBrightWhite}">plain</span>`
		);
		const { ansiBrightWhite, ansiBlack } = THEMES.dracula.colors;
		expect(createAnsiConverter(THEMES.dracula).toHtml('\x1b[97;40mdark\x1b[0m')).toBe(
			`<span style="color:${ansiBrightWhite}"><span style="background-color:${ansiBlack}">dark</span></span>`
		);
	});
});
