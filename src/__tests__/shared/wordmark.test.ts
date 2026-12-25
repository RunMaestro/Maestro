/**
 * The MAESTRO wordmark must look the same from the first paint. It is drawn as
 * outlines because a font file can arrive late, and then the word changes shape
 * while the app loads.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { wordmarkPlugin } from '../../../scripts/vite-wordmark-plugin.mts';
import { layoutWordmark, wordmarkSvg } from '../../shared/wordmark';

const root = path.resolve(__dirname, '../../..');

type Transform = (html: string, ctx: { filename: string }) => string;
const transform = wordmarkPlugin().transformIndexHtml as unknown as Transform;

describe('layoutWordmark', () => {
	it('spaces the letters evenly, with no gap after the last one', () => {
		const { letters, widthEm } = layoutWordmark(0.25);
		expect(letters.map(({ x }) => x)).toEqual([0, 850, 1700, 2550, 3400, 4250, 5100]);
		expect(widthEm).toBeCloseTo(5.7);
	});
});

describe('boot splashes', () => {
	it.each(['src/renderer/index.html', 'src/web-desktop/index.html'])(
		'%s draws the mark without a font',
		(file) => {
			const html = transform(readFileSync(path.join(root, file), 'utf8'), { filename: file });
			const markup = html.replace(/<!--[\s\S]*?-->/g, '');
			expect(markup).toContain('aria-label="MAESTRO"');
			expect(markup).not.toMatch(/>\s*MAESTRO\s*</);
		}
	);

	it('fails the build when a page has nowhere to draw the mark', () => {
		expect(() => transform('<body></body>', { filename: 'index.html' })).toThrow(/@wordmark/);
	});

	it('leaves a page alone that the build says has no splash', () => {
		const page = path.join(root, 'src/web-desktop/acappella-client/index.html');
		const named = wordmarkPlugin([page]).transformIndexHtml as unknown as Transform;
		expect(named('<body></body>', { filename: page })).toBe('<body></body>');
		expect(() => named('<body></body>', { filename: 'index.html' })).toThrow(/@wordmark/);
	});

	it('keeps the mark free of text, so no font can restyle it', () => {
		expect(wordmarkSvg()).not.toContain('<text');
	});
});
