import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

function readRepoFile(relPath: string): string {
	return readFileSync(path.join(__dirname, '../../..', relPath), 'utf8');
}

describe('Bundled webfont CSP and asset invariants', () => {
	it('should not fetch the app font over the network', () => {
		const html = readRepoFile('src/renderer/index.html');

		// Comments stripped first: the markup explains at length why the Google
		// hosts were removed, and naming them in prose is not the same as
		// fetching from them.
		const markup = html.replace(/<!--[\s\S]*?-->/g, '');

		// A remote font is served with `font-display: swap`, which is an explicit
		// instruction to paint a fallback first and reflow - and offline it never
		// arrives at all. The woff2 files are bundled; keep them that way, and
		// keep the CSP tight enough that a regression fails loudly.
		expect(markup).not.toContain('fonts.googleapis.com');
		expect(markup).not.toContain('fonts.gstatic.com');
		expect(markup).toMatch(/href="\.\/fonts\/[^"]+\.woff2"/);
		expect(readRepoFile('src/renderer/index.css')).toContain("@import './generated-fonts.css';");
	});

	it('should block, never swap, on every bundled @font-face', () => {
		const baseCss = readRepoFile('src/renderer/generated-fonts.css');
		const studioCss = readRepoFile('src/renderer/generated-fonts-studio.css');
		const faces = [
			...(baseCss.match(/@font-face\s*\{[^}]*\}/g) ?? []),
			...(studioCss.match(/@font-face\s*\{[^}]*\}/g) ?? []),
		];
		expect(faces.length).toBeGreaterThan(0);

		for (const face of faces) {
			expect(face).toMatch(/font-display:\s*block;/);
		}

		// And the generator, so the next `npm run fonts:fetch` cannot undo it.
		const script = readRepoFile('scripts/fetch-webfonts.mjs');
		expect(script).toContain("'\\tfont-display: block;'");
		expect(script).not.toMatch(/'\\tfont-display: (?!block;)/);
	});

	it('should isolate Studio-only fonts out of render-blocking index.css', () => {
		const baseCss = readRepoFile('src/renderer/generated-fonts.css');
		const studioFontsCss = readRepoFile('src/renderer/generated-fonts-studio.css');
		const studioCss = readRepoFile('src/renderer/studio.css');

		expect(studioCss).toContain("@import './generated-fonts-studio.css';");
		for (const studioFont of ['Figtree', 'Source Sans 3']) {
			expect(baseCss).not.toContain(`font-family: '${studioFont}'`);
			expect(studioFontsCss).toContain(`font-family: '${studioFont}'`);
		}
	});

	it('should preload a woff2 the bundled stylesheet actually declares', () => {
		const markup = readRepoFile('src/renderer/index.html').replace(/<!--[\s\S]*?-->/g, '');
		const preload = /href="\.\/fonts\/([^"]+\.woff2)"/.exec(markup);
		expect(preload).not.toBeNull();

		const css = readRepoFile('src/renderer/generated-fonts.css');
		expect(css).toContain(`url('/fonts/${preload![1]}')`);
	});

	it('should not ship font files the bundled stylesheets do not declare', () => {
		const css =
			readRepoFile('src/renderer/generated-fonts.css') +
			'\n' +
			readRepoFile('src/renderer/generated-fonts-studio.css');
		const fontDir = path.join(__dirname, '../../..', 'src/renderer/public/fonts');

		const orphans = readdirSync(fontDir).filter(
			(name) => name !== 'OFL.txt' && !css.includes(`url('/fonts/${name}')`)
		);
		expect(orphans).toEqual([]);
	});
});
