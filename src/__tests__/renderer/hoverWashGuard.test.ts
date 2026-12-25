/**
 * A white hover overlay is invisible on a white page. Shared controls take the
 * theme's own wash (`--bg-hover-wash`), and index.css swaps the older
 * `hover:bg-white/N` utilities to it on light themes. This fails when a new
 * strength appears that the light-theme rule does not cover.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const RENDERER_DIR = path.resolve(__dirname, '../../renderer');
const read = (file: string) => readFileSync(path.join(RENDERER_DIR, file), 'utf8');

const WHITE_HOVER = /(?:[a-z-]+:)*(?:group-)?hover:bg-white\/\d+/g;

describe('hover wash on light themes', () => {
	it.each(['components/ui/GhostIconButton.tsx', 'components/ui/ContextMenu.tsx'])(
		'%s draws its hover from the theme',
		(file) => {
			const source = read(file);
			expect(source).toContain('hover:bg-[var(--bg-hover-wash)]');
			expect(source.match(WHITE_HOVER)).toBeNull();
		}
	);

	it('has a light-theme rule for every white hover utility on a theme surface', () => {
		const used = new Set<string>();
		for (const file of readdirSync(RENDERER_DIR, { recursive: true, encoding: 'utf8' })) {
			if (!/\.tsx?$/.test(file)) continue;
			for (const line of read(file).split('\n')) {
				// White text means a fixed dark surface (the lightboxes), where white is right.
				if (/\btext-white\b/.test(line)) continue;
				for (const utility of line.match(WHITE_HOVER) ?? []) used.add(utility);
			}
		}
		const lightRules =
			read('index.css').match(/html:where\(\[data-theme-mode='light'\]\)[^{]*\{[^}]*\}/g) ?? [];
		const covered = lightRules.filter((rule) => rule.includes('var(--bg-hover-wash)')).join('\n');
		const missing = [...used].filter(
			(utility) => !covered.includes(`.${utility.replace(/[:/]/g, '\\$&')}`)
		);
		expect(missing).toEqual([]);
	});
});
