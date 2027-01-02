import { describe, it, expect } from 'vitest';
import {
	AA_CONTRAST,
	AA_LARGE_CONTRAST,
	adjustBrightness,
	blendColors,
	contrastForegroundOn,
	contrastRatio,
	cssColorToHex,
	getStatusForeground,
	hexToRgb,
	inferThemeMode,
	isReadableOn,
	readableTextOn,
	relativeLuminance,
	transparentize,
} from '../../shared/colorContrast';

describe('colorContrast', () => {
	describe('hexToRgb', () => {
		it('parses 6-digit hex with and without the leading hash', () => {
			expect(hexToRgb('#ff8000')).toEqual({ r: 255, g: 128, b: 0 });
			expect(hexToRgb('ff8000')).toEqual({ r: 255, g: 128, b: 0 });
		});

		it('returns null for forms it cannot measure', () => {
			expect(hexToRgb('#fff')).toBeNull();
			expect(hexToRgb('rgb(255, 128, 0)')).toBeNull();
			expect(hexToRgb('rebeccapurple')).toBeNull();
		});
	});

	describe('relativeLuminance', () => {
		it('anchors black at 0 and white at 1', () => {
			expect(relativeLuminance('#000000')).toBe(0);
			expect(relativeLuminance('#ffffff')).toBe(1);
		});

		it('returns null for unparseable colors', () => {
			expect(relativeLuminance('not-a-color')).toBeNull();
		});
	});

	describe('contrastRatio', () => {
		it('reports 21:1 for black on white and 1:1 for a color on itself', () => {
			expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
			expect(contrastRatio('#bd93f9', '#bd93f9')).toBeCloseTo(1, 5);
		});

		it('is symmetric', () => {
			expect(contrastRatio('#282a36', '#f8f8f2')).toBeCloseTo(
				contrastRatio('#f8f8f2', '#282a36'),
				10
			);
		});

		it('treats an unmeasurable color as passing rather than guessing', () => {
			// A custom theme may ship rgb()/hsl()/named colors. We must not
			// "correct" a color we cannot actually evaluate.
			expect(contrastRatio('var(--whatever)', '#000000')).toBe(21);
		});
	});

	describe('adjustBrightness / blendColors / transparentize', () => {
		it('clamps at both ends of the channel range', () => {
			expect(adjustBrightness('#ffffff', 50)).toBe('#ffffff');
			expect(adjustBrightness('#000000', -50)).toBe('#000000');
		});

		it('leaves unparseable colors untouched', () => {
			expect(adjustBrightness('teal', 20)).toBe('teal');
			expect(blendColors('var(--accent)', '#ffffff', 0.5)).toBe('var(--accent)');
		});

		it('blends a named color, which a custom theme may be typed in', () => {
			expect(blendColors('teal', '#ffffff', 0.5)).toBe('#80c0c0');
		});

		it('blends toward the second color by ratio', () => {
			expect(blendColors('#000000', '#ffffff', 0)).toBe('#000000');
			expect(blendColors('#000000', '#ffffff', 1)).toBe('#ffffff');
			expect(blendColors('#000000', '#ffffff', 0.5)).toBe('#808080');
		});

		it('measures and mixes an rgb() color as its hex twin', () => {
			// An imported theme may carry rgb(). Unread, its tint came back as the bare
			// background and any text on it passed as readable.
			const rgb = 'rgb(40, 42, 54)';
			expect(relativeLuminance(rgb)).toBe(relativeLuminance('#282a36'));
			expect(transparentize('#bd93f9', rgb, 0.12)).toBe(transparentize('#bd93f9', '#282a36', 0.12));
			expect(contrastRatio('#282a36', rgb)).toBeCloseTo(1, 5);
		});

		it('flattens a tint over a background', () => {
			// 20% white over black is the same as blending black -> white at 0.2.
			expect(transparentize('#ffffff', '#000000', 0.2)).toBe(
				blendColors('#000000', '#ffffff', 0.2)
			);
		});
	});

	describe('cssColorToHex', () => {
		it('normalizes the hex forms to #rrggbb', () => {
			expect(cssColorToHex('#F9E79F')).toBe('#f9e79f');
			expect(cssColorToHex('#fe9')).toBe('#ffee99');
			expect(cssColorToHex('#f9e79fff')).toBe('#f9e79f');
		});

		it('reads what getComputedStyle reports, in comma and space syntax', () => {
			expect(cssColorToHex('rgb(249, 231, 159)')).toBe('#f9e79f');
			expect(cssColorToHex('rgb(249 231 159)')).toBe('#f9e79f');
			expect(cssColorToHex('rgba(249, 231, 159, 1)')).toBe('#f9e79f');
			expect(cssColorToHex('rgb(249 231 159 / 100%)')).toBe('#f9e79f');
		});

		it('returns null for a malformed number instead of a color made of NaN', () => {
			for (const value of [
				'hsl(0, ..%, 50%)',
				'hsl(0, 0%, .%)',
				'hsl(1.2.3, 0%, 50%)',
				`hsl(${'9'.repeat(400)}, 50%, 50%)`,
				'rgb(., 0, 0)',
			]) {
				expect(cssColorToHex(value), value).toBeNull();
			}
		});

		it('reads named colors and hsl(), which a custom theme may be typed in', () => {
			expect(cssColorToHex('White')).toBe('#ffffff');
			expect(cssColorToHex('rebeccapurple')).toBe('#663399');
			expect(cssColorToHex('hsl(0, 0%, 98%)')).toBe('#fafafa');
			expect(cssColorToHex('hsl(210deg 100% 50%)')).toBe('#0080ff');
			expect(cssColorToHex('hsl(-150, 100%, 50%)')).toBe('#0080ff');
			expect(cssColorToHex('hsla(0, 0%, 98%, 0.5)')).toBeNull();
			expect(cssColorToHex('hsl(210 100% 50% / 100%)')).toBe('#0080ff');
		});

		it('refuses translucent colors, whose effective color depends on the backdrop', () => {
			expect(cssColorToHex('rgba(0, 0, 0, 0)')).toBeNull();
			expect(cssColorToHex('rgba(249, 231, 159, 0.5)')).toBeNull();
			expect(cssColorToHex('#f9e79f80')).toBeNull();
		});

		it('refuses everything it cannot measure', () => {
			for (const value of [
				'none',
				'transparent',
				'constructor',
				'url(#grad)',
				'oklch(0.6 0.1 200)',
				'',
				undefined,
				null,
			]) {
				expect(cssColorToHex(value)).toBeNull();
			}
		});
	});

	describe('readableTextOn', () => {
		it('returns the preferred color untouched when it already clears AA', () => {
			// Dracula foreground on Dracula background.
			expect(readableTextOn('#f8f8f2', ['#282a36'])).toBe('#f8f8f2');
		});

		it('is a no-op when there are no backgrounds to measure against', () => {
			expect(readableTextOn('#808080', [])).toBe('#808080');
		});

		it('rescues text placed on a near-identical background', () => {
			// The reported bug: near-white text on a near-white fill.
			const rescued = readableTextOn('#f8f8f2', ['#f2f2f2']);
			expect(contrastRatio(rescued, '#f2f2f2')).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('clears AA against every background, not just the first', () => {
			const backgrounds = ['#282a36', '#3a3f52', '#4a4f66'];
			const fg = readableTextOn('#6272a4', backgrounds);
			expect(isReadableOn(fg, backgrounds)).toBe(true);
		});

		it('nudges the theme color instead of snapping to pure black or white', () => {
			const rescued = readableTextOn('#839496', ['#7a8a8a']);
			expect(rescued).not.toBe('#ffffff');
			expect(rescued).not.toBe('#000000');
			expect(contrastRatio(rescued, '#7a8a8a')).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('falls back to the better endpoint when backgrounds span both extremes', () => {
			// No single color can clear AA against both near-black and near-white.
			const fg = readableTextOn('#808080', ['#111111', '#eeeeee']);
			expect(['#ffffff', '#000000']).toContain(fg);
		});

		it('honors a custom threshold', () => {
			// Large-text AA (3:1) accepts a pairing that normal-text AA rejects.
			const bg = '#8a8a8a';
			const preferred = '#ffffff';
			expect(contrastRatio(preferred, bg)).toBeGreaterThan(AA_LARGE_CONTRAST);
			expect(contrastRatio(preferred, bg)).toBeLessThan(AA_CONTRAST);
			expect(readableTextOn(preferred, [bg], AA_LARGE_CONTRAST)).toBe(preferred);
			expect(readableTextOn(preferred, [bg])).not.toBe(preferred);
		});
	});

	describe('contrastForegroundOn', () => {
		const dracula = {
			bgMain: '#282a36',
			textMain: '#f8f8f2',
			accentForeground: '#282a36',
		};
		const githubLight = {
			bgMain: '#ffffff',
			textMain: '#1f2328',
			accentForeground: '#ffffff',
		};

		it('picks the theme dark pole on bright dark-theme fills and clears AA', () => {
			const fg = contrastForegroundOn('#50fa7b', dracula);
			expect(fg).toBe('#282a36');
			expect(contrastRatio(fg, '#50fa7b')).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('picks the theme light pole on saturated light-theme fills and clears AA', () => {
			const fg = contrastForegroundOn('#cf222e', githubLight);
			expect(fg).toBe('#ffffff');
			expect(contrastRatio(fg, '#cf222e')).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('nudges the pole when a mid-luminance status fill needs extra contrast', () => {
			// Nord error (#bf616a) needs darker than #2e3440 to clear 4.5:1.
			const nord = { bgMain: '#2e3440', textMain: '#eceff4' };
			const fg = contrastForegroundOn('#bf616a', nord);
			expect(contrastRatio(fg, '#bf616a')).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('clears AA on composited translucent fills (e.g. Dracula soft remove button)', () => {
			const softErrorBg = transparentize('#ff5555', '#21222c', 0.6);
			const fg = contrastForegroundOn(softErrorBg, dracula);
			expect(contrastRatio(fg, softErrorBg)).toBeGreaterThanOrEqual(AA_CONTRAST);
		});

		it('normalizes rgb() and 3-digit hex backgrounds before measuring', () => {
			expect(contrastForegroundOn('rgb(80, 250, 123)', dracula)).toBe('#282a36');
			expect(contrastForegroundOn('#5f7', dracula)).toBe('#282a36');
		});

		it('falls back cleanly for unparseable CSS colors', () => {
			expect(contrastForegroundOn('oklch(0.6 0.2 25)', dracula)).toBe('#282a36');
			expect(
				contrastForegroundOn('var(--custom-error)', { bgMain: '#111111', textMain: '#eeeeee' })
			).toBe('#111111');
		});
	});

	describe('getStatusForeground', () => {
		const palette = {
			bgMain: '#282a36',
			textMain: '#f8f8f2',
			accentForeground: '#282a36',
			success: '#50fa7b',
			warning: '#ffb86c',
			error: '#ff5555',
		};

		it('derives AA-compliant foregrounds for all three status roles when unset', () => {
			for (const role of ['success', 'warning', 'error'] as const) {
				const fg = getStatusForeground(palette, role);
				expect(contrastRatio(fg, palette[role])).toBeGreaterThanOrEqual(AA_CONTRAST);
			}
		});

		it('honors explicit theme overrides when provided', () => {
			const withOverrides = {
				...palette,
				successForeground: '#010203',
				warningForeground: '#040506',
				errorForeground: '#070809',
			};
			expect(getStatusForeground(withOverrides, 'success')).toBe('#010203');
			expect(getStatusForeground(withOverrides, 'warning')).toBe('#040506');
			expect(getStatusForeground(withOverrides, 'error')).toBe('#070809');
		});
	});

	describe('inferThemeMode', () => {
		it('classifies high-luminance surfaces as light and low-luminance surfaces as dark', () => {
			expect(inferThemeMode('#ffffff')).toBe('light');
			expect(inferThemeMode('#fdf6e3')).toBe('light');
			expect(inferThemeMode('rgb(250, 250, 250)')).toBe('light');
			expect(inferThemeMode('white')).toBe('light');
			expect(inferThemeMode('hsl(40, 60%, 95%)')).toBe('light');
			expect(inferThemeMode('#282a36')).toBe('dark');
			expect(inferThemeMode('#010204')).toBe('dark');
			expect(inferThemeMode('oklch(0.6 0.1 200)')).toBe('dark');
		});
	});
});
