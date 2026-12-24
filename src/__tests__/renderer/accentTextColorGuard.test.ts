/**
 * Text on an accent fill uses `accentForeground`, never `bgMain`. The page
 * background is not picked to be read on the accent: on Indigo Blue the pair
 * is 1.63:1, so the label of a button disappears.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';

const RENDERER_DIR = path.resolve(__dirname, '../../renderer');

/** An object literal with no object inside it, once `${...}` is out of the way. */
const FLAT_OBJECT = /\{[^{}]*\}/g;
const ACCENT_FILL = /\bbackground(?:Color)?\s*:[^,]*\.accent\b(?!\s*\+)/;
const PAGE_BACKGROUND_TEXT = /(?<![\w'-])color\s*:[^,]*\.bgMain\b/;

function findOffenders(source: string): string[] {
	const flat = source.replace(/\$\{[^{}]*\}/g, '');
	return (flat.match(FLAT_OBJECT) ?? []).filter(
		(style) => ACCENT_FILL.test(style) && PAGE_BACKGROUND_TEXT.test(style)
	);
}

describe('text on an accent fill', () => {
	it('never takes the page background as its color', () => {
		const offenders = readdirSync(RENDERER_DIR, { recursive: true, encoding: 'utf8' })
			.filter((file) => /\.tsx?$/.test(file))
			.flatMap((file) =>
				findOffenders(readFileSync(path.join(RENDERER_DIR, file), 'utf8')).map(
					() => `${file}: use theme.colors.accentForeground on theme.colors.accent`
				)
			);
		expect(offenders).toEqual([]);
	});

	it('sees the pair in a plain, a conditional and a templated style', () => {
		expect(
			findOffenders('{ backgroundColor: theme.colors.accent, color: theme.colors.bgMain }')
		).toHaveLength(1);
		expect(
			findOffenders(
				"{ background: on ? c.accent : 'transparent', color: on ? c.bgMain : c.textDim }"
			)
		).toHaveLength(1);
		expect(
			findOffenders('{ backgroundColor: c.accent, color: c.bgMain, border: `1px ${c.border}` }')
		).toHaveLength(1);
		expect(findOffenders('{ backgroundColor: c.warning, color: c.bgMain }')).toHaveLength(0);
	});
});
