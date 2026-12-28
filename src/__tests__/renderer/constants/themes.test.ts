import { describe, it, expect } from 'vitest';
import { THEMES } from '../../../renderer/constants/themes';
import type { ThemeColors } from '../../../shared/theme-types';
import { isValidThemeId } from '../../../shared/theme-types';
import { isStrictCssColor } from '../../../shared/cssColor';
import {
	AA_CONTRAST,
	AA_LARGE_CONTRAST,
	contrastForegroundOn,
	contrastRatio,
	getStatusForeground,
	hexToRgb,
	transparentize,
} from '../../../shared/colorContrast';

/**
 * Tests for the THEMES constant
 *
 * These tests verify structural integrity of the themes object,
 * not specific color values (which change during design iterations).
 */

// Required color properties that every theme must have
const REQUIRED_COLORS: (keyof ThemeColors)[] = [
	'bgMain',
	'bgSidebar',
	'bgActivity',
	'bgTitleBar',
	'border',
	'textMain',
	'textDim',
	'accent',
	'accentDim',
	'accentText',
	'accentForeground',
	'success',
	'warning',
	'error',
];

// Hex color regex
const HEX_COLOR_REGEX = /^#([0-9a-fA-F]{6})$/;
const RGBA_COLOR_REGEX =
	/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+))?\s*\)$/;

function isValidCssColor(color: string): boolean {
	return HEX_COLOR_REGEX.test(color) || RGBA_COLOR_REGEX.test(color);
}

describe('THEMES constant', () => {
	const themeIds = Object.keys(THEMES);
	const themes = Object.values(THEMES);

	describe('accent label and border contrast', () => {
		it('clears WCAG AA (4.5:1) for accentForeground on the accent in every built-in theme', () => {
			const tooFaint = themes
				.map((theme) => ({
					id: theme.id,
					ratio: contrastRatio(theme.colors.accentForeground, theme.colors.accent),
				}))
				.filter(({ ratio }) => ratio === null || ratio < AA_CONTRAST);
			expect(tooFaint).toEqual([]);
		});

		// A border is decoration, so AA does not apply; it still has to be visible.
		it('keeps the border visible on each background in every built-in theme', () => {
			const tooFaint = themes.flatMap((theme) =>
				(['bgMain', 'bgSidebar', 'bgActivity'] as const)
					.map((role) => ({
						id: theme.id,
						role,
						ratio: contrastRatio(theme.colors.border, theme.colors[role]),
					}))
					.filter(({ ratio }) => ratio === null || ratio < 1.1)
			);
			expect(tooFaint).toEqual([]);
		});

		it('clears WCAG AA (4.5:1) for textMain, textDim, accentText, and status tokens on bgMain', () => {
			const tooFaint = themes.flatMap((theme) =>
				(['textMain', 'textDim', 'accentText', 'success', 'warning', 'error'] as const)
					.map((role) => ({
						id: theme.id,
						role,
						ratio: contrastRatio(theme.colors[role], theme.colors.bgMain),
					}))
					.filter(({ ratio }) => ratio < AA_CONTRAST)
			);
			expect(tooFaint).toEqual([]);
		});

		it('keeps textDim legible on bgActivity and accent legible on bgMain and bgSidebar (3:1+)', () => {
			const tooFaint = themes.flatMap((theme) => {
				const checks = [
					{
						id: theme.id,
						pair: 'textDim/bgActivity',
						ratio: contrastRatio(theme.colors.textDim, theme.colors.bgActivity),
					},
					{
						id: theme.id,
						pair: 'accent/bgMain',
						ratio: contrastRatio(theme.colors.accent, theme.colors.bgMain),
					},
					{
						id: theme.id,
						pair: 'accent/bgSidebar',
						ratio: contrastRatio(theme.colors.accent, theme.colors.bgSidebar),
					},
				];
				return checks.filter(({ ratio }) => ratio < AA_LARGE_CONTRAST);
			});
			expect(tooFaint).toEqual([]);
		});

		it('gives every built-in theme a complete, legible ANSI terminal palette', () => {
			const visibleAnsiKeys = [
				'ansiRed',
				'ansiGreen',
				'ansiYellow',
				'ansiBlue',
				'ansiMagenta',
				'ansiCyan',
				'ansiWhite',
				'ansiBrightBlack',
				'ansiBrightRed',
				'ansiBrightGreen',
				'ansiBrightYellow',
				'ansiBrightBlue',
				'ansiBrightMagenta',
				'ansiBrightCyan',
				'ansiBrightWhite',
			] as const;

			const issues = themes.flatMap((theme) => {
				if (!theme.colors.ansiBlack) return [{ id: theme.id, key: 'ansiBlack', ratio: 0 }];
				return visibleAnsiKeys
					.map((key) => {
						const value = theme.colors[key];
						return {
							id: theme.id,
							key,
							ratio: value ? contrastRatio(value, theme.colors.bgMain) : 0,
						};
					})
					.filter(({ ratio }) => ratio < AA_LARGE_CONTRAST);
			});
			expect(issues).toEqual([]);
		});

		it('keeps semantic status colors distinct from each other and from accent/textMain', () => {
			const collisions = themes.flatMap((theme) => {
				const c = theme.colors;
				const found: string[] = [];
				if (c.warning === c.error) found.push(`${theme.id}: warning===error`);
				if (c.accent === c.success) found.push(`${theme.id}: accent===success`);
				if (c.accent === c.warning) found.push(`${theme.id}: accent===warning`);
				if (c.textMain === c.success) found.push(`${theme.id}: textMain===success`);
				return found;
			});
			expect(collisions).toEqual([]);
		});
	});

	describe('structure', () => {
		it('should contain at least one theme', () => {
			expect(themeIds.length).toBeGreaterThan(0);
		});

		it('should have valid theme IDs matching isValidThemeId', () => {
			for (const key of themeIds) {
				expect(isValidThemeId(key)).toBe(true);
			}
		});

		it('should have exactly 22 themes (sync check with ThemeId type)', () => {
			// This count should match the number of IDs in ThemeId union type.
			// If a new theme is added to THEMES without updating ThemeId, TypeScript errors.
			// If ThemeId is updated without adding to isValidThemeId array, other tests fail.
			// This test serves as an explicit reminder when themes are added/removed.
			expect(themeIds.length).toBe(22);
		});

		it('should have theme.id matching its key', () => {
			for (const [key, theme] of Object.entries(THEMES)) {
				expect(theme.id).toBe(key);
			}
		});

		it('should have unique theme names', () => {
			const names = themes.map((t) => t.name);
			expect(new Set(names).size).toBe(names.length);
		});

		it('should have valid mode for each theme', () => {
			for (const theme of themes) {
				expect(['light', 'dark', 'vibe']).toContain(theme.mode);
			}
		});
	});

	describe('color properties', () => {
		it('should have all required color properties', () => {
			for (const theme of themes) {
				for (const colorKey of REQUIRED_COLORS) {
					expect(theme.colors[colorKey]).toBeDefined();
				}
			}
		});

		it('should have valid CSS color values', () => {
			for (const theme of themes) {
				for (const [colorName, colorValue] of Object.entries(theme.colors)) {
					expect(
						isValidCssColor(colorValue),
						`${theme.id}.${colorName}: "${colorValue}" is not a valid CSS color`
					).toBe(true);
				}
			}
		});

		it('should only use colors the CSS text writers keep (isStrictCssColor)', () => {
			// The `<style>` generators blank any color that fails the strict check,
			// so a built-in color outside it would silently vanish from prose styles.
			for (const theme of themes) {
				for (const [colorName, colorValue] of Object.entries(theme.colors)) {
					expect(
						isStrictCssColor(colorValue),
						`${theme.id}.${colorName}: "${colorValue}" fails isStrictCssColor`
					).toBe(true);
				}
			}
		});

		it('should have accentDim as rgba with transparency', () => {
			for (const theme of themes) {
				expect(theme.colors.accentDim.startsWith('rgba(')).toBe(true);
			}
		});
	});

	describe('theme modes', () => {
		it('should have at least one dark theme', () => {
			expect(themes.some((t) => t.mode === 'dark')).toBe(true);
		});

		it('should have at least one light theme', () => {
			expect(themes.some((t) => t.mode === 'light')).toBe(true);
		});
	});

	it('keeps secondary text readable and subordinate on the main, sidebar and activity surfaces', () => {
		for (const { id, colors } of themes) {
			for (const surface of ['bgMain', 'bgSidebar', 'bgActivity'] as const) {
				const dim = contrastRatio(colors.textDim, colors[surface]);
				expect(dim, `${id} on ${surface}`).toBeGreaterThanOrEqual(AA_CONTRAST);
				expect(dim, `${id} on ${surface}`).toBeLessThan(
					contrastRatio(colors.textMain, colors[surface])
				);
			}
		}
	});

	describe('derived status foreground contrast', () => {
		it('clears WCAG AA (4.5:1) for success, warning, and error across every built-in theme', () => {
			for (const theme of themes) {
				for (const role of ['success', 'warning', 'error'] as const) {
					const fg = getStatusForeground(theme.colors, role);
					const ratio = contrastRatio(fg, theme.colors[role]);
					expect(
						ratio,
						`${theme.id}.${role} (${theme.colors[role]}) with derived fg ${fg}`
					).toBeGreaterThanOrEqual(AA_CONTRAST);
				}
			}
		});

		it('clears WCAG AA (4.5:1) on soft error fills composited over bgSidebar across every built-in theme', () => {
			for (const theme of themes) {
				const softBg = transparentize(theme.colors.error, theme.colors.bgSidebar, 0.6);
				const fg = contrastForegroundOn(softBg, theme.colors);
				const ratio = contrastRatio(fg, softBg);
				expect(
					ratio,
					`${theme.id} soft error (${softBg}) with derived fg ${fg}`
				).toBeGreaterThanOrEqual(AA_CONTRAST);
			}
		});
	});
});

/** CIE76 distance between two hex colors: how far apart they look, not how they contrast. */
function deltaE(a: string, b: string): number {
	const lab = (hex: string): [number, number, number] => {
		const rgb = hexToRgb(hex);
		if (!rgb) throw new Error(`not a hex color: ${hex}`);
		const lin = (c: number) => {
			const v = c / 255;
			return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		};
		const [r, g, bl] = [lin(rgb.r), lin(rgb.g), lin(rgb.b)];
		const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
		const fx = f((r * 0.4124 + g * 0.3576 + bl * 0.1805) / 0.95047);
		const fy = f(r * 0.2126 + g * 0.7152 + bl * 0.0722);
		const fz = f((r * 0.0193 + g * 0.1192 + bl * 0.9505) / 1.08883);
		return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
	};
	const [l1, a1, b1] = lab(a);
	const [l2, a2, b2] = lab(b);
	return Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

describe('Maestro Hall', () => {
	const hall = THEMES['maestro-hall'].colors;
	const surfaces = [hall.bgMain, hall.bgSidebar, hall.bgActivity];

	it('is a vibe theme', () => {
		expect(THEMES['maestro-hall'].mode).toBe('vibe');
	});

	it('keeps body text at 7:1 and dim text at 4.5:1 on every surface', () => {
		for (const surface of surfaces) {
			expect(contrastRatio(hall.textMain, surface)).toBeGreaterThanOrEqual(7);
			expect(contrastRatio(hall.textDim, surface)).toBeGreaterThanOrEqual(4.5);
		}
	});

	it('puts readable dark text on the gold accent', () => {
		expect(contrastRatio(hall.accentForeground, hall.accent)).toBeGreaterThanOrEqual(7);
	});

	it('keeps success, warning and error easy to tell from the gold accent and from each other', () => {
		for (const status of [hall.success, hall.warning, hall.error]) {
			expect(deltaE(status, hall.accent)).toBeGreaterThanOrEqual(30);
			expect(contrastRatio(status, hall.bgMain)).toBeGreaterThanOrEqual(4.5);
		}
		expect(deltaE(hall.warning, hall.error)).toBeGreaterThanOrEqual(30);
	});

	it("looks unlike Pedurple and Maestro's Choice", () => {
		for (const other of [THEMES.pedurple.colors, THEMES['maestros-choice'].colors]) {
			expect(deltaE(hall.border, other.border)).toBeGreaterThanOrEqual(30);
			expect(deltaE(hall.bgActivity, other.bgActivity)).toBeGreaterThanOrEqual(15);
		}
		expect(deltaE(hall.accent, THEMES.pedurple.colors.accent)).toBeGreaterThanOrEqual(30);
	});

	it('carries a full ANSI palette', () => {
		const ansiKeys = Object.keys(THEMES.pedurple.colors).filter((k) => k.startsWith('ansi'));
		expect(ansiKeys).toHaveLength(16);
		for (const key of ansiKeys) {
			expect(hall[key as keyof ThemeColors], key).toMatch(HEX_COLOR_REGEX);
		}
	});
});
