import path from 'node:path';
import type { Plugin } from 'vite';
import { wordmarkSvg } from '../src/shared/wordmark';

const PLACEHOLDER = /<!-- @wordmark tracking="([\d.]+)" -->/;

/**
 * Draws the MAESTRO wordmark into a boot splash at build time (and in dev).
 *
 * A splash paints before any JavaScript runs, so it cannot import the mark. It
 * holds `<!-- @wordmark tracking="0.25" -->` where the mark goes. A page without
 * the placeholder fails the build, because the alternative is a splash with no
 * name on it. `pagesWithoutSplash` names the pages of a build that have no
 * splash at all, by file path.
 */
export function wordmarkPlugin(pagesWithoutSplash: readonly string[] = []): Plugin {
	const exempt = new Set(pagesWithoutSplash.map((page) => path.resolve(page)));
	return {
		name: 'maestro-wordmark',
		transformIndexHtml(html, ctx) {
			if (exempt.has(path.resolve(ctx.filename))) return html;
			if (!PLACEHOLDER.test(html)) {
				throw new Error(`No @wordmark placeholder in ${ctx.filename}`);
			}
			return html.replace(PLACEHOLDER, (_match, tracking) => wordmarkSvg(Number(tracking)));
		},
	};
}
