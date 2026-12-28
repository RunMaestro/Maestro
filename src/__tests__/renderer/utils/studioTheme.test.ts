import { describe, expect, it } from 'vitest';
import { THEMES } from '../../../renderer/constants/themes';
import { studioCodeColor, studioReadableTheme } from '../../../renderer/utils/studioTheme';
import { AA_CONTRAST, contrastRatio } from '../../../shared/colorContrast';

const themes = Object.values(THEMES);

describe('Studio palette', () => {
	it.each(themes.map((theme) => [theme.id, theme] as const))(
		'%s keeps secondary text and status words readable on the page and sidebar',
		(_id, theme) => {
			const { colors } = studioReadableTheme(theme);
			for (const role of ['textDim', 'success', 'warning', 'error', 'accent'] as const) {
				for (const surface of [colors.bgMain, colors.bgSidebar]) {
					expect(contrastRatio(colors[role], surface), role).toBeGreaterThanOrEqual(AA_CONTRAST);
				}
			}
			expect(contrastRatio(colors.accentForeground, colors.accent)).toBeGreaterThanOrEqual(
				AA_CONTRAST
			);
		}
	);

	it('leaves a color alone when it already reads', () => {
		const readable = studioReadableTheme(THEMES.dracula);
		expect(readable.colors.accent).toBe(THEMES.dracula.colors.accent);
		expect(studioCodeColor('#ffffff', THEMES.dracula)).toBe('#ffffff');
	});
});
