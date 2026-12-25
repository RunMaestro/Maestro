/**
 * The MAESTRO wordmark, as vector outlines.
 *
 * The wordmark is a logo, not text. It used to be set in JetBrains Mono, which
 * made it wait on a font file. The main process serves that file, and at launch
 * the main process is busy: past the 3 seconds Chromium holds a `font-display:
 * block` face back, the splash drew the word in Courier New and then swapped it.
 * Outlines have nothing to load, so the first paint is the final one, on every
 * surface and every platform.
 *
 * Every place that draws the mark uses this module: `<Wordmark>` in the app,
 * the two boot splashes (through `scripts/vite-wordmark-plugin.mts`, since they
 * paint before any JavaScript runs), and the web login page. Do not set the
 * word in a font again.
 */

/** Advance of one letter, in em. JetBrains Mono is fixed-pitch. */
const LETTER_ADVANCE_EM = 0.6;
const UNITS_PER_EM = 1000;
/** Top of the 1em box that centers the 730-unit capitals. The baseline is y = 0. */
const BOX_TOP = -865;

/** JetBrains Mono Bold (SIL OFL 1.1), 1000 units per em, y pointing down. */
const GLYPHS = {
	M: 'M56 0V-730H204L275 -498Q286 -463 293 -434Q300 -405 302 -392Q304 -405 311 -434Q318 -463 328 -498L396 -730H544V0H427V-227Q427 -277 430 -336Q433 -395 437 -454Q441 -513 447 -566Q452 -619 456 -659L358 -314H244L143 -659Q148 -621 153 -569Q158 -518 162 -459Q167 -401 170 -341Q173 -281 173 -227V0Z',
	A: 'M35 0 219 -730H380L565 0H437L397 -177H203L163 0ZM226 -279H374L330 -475Q319 -524 311 -564Q303 -603 300 -621Q297 -603 289 -564Q282 -524 270 -476Z',
	E: 'M88 0V-730H526V-621H211V-431H491V-323H211V-109H526V0Z',
	S: 'M302 10Q227 10 172 -15Q117 -40 88 -87Q58 -133 57 -196H182Q182 -151 215 -126Q247 -100 303 -100Q357 -100 387 -125Q418 -150 418 -194Q418 -231 396 -259Q375 -286 335 -296L251 -319Q165 -341 118 -398Q72 -455 72 -536Q72 -598 100 -644Q128 -690 180 -715Q231 -740 301 -740Q407 -740 469 -686Q531 -631 532 -539H407Q407 -582 379 -606Q351 -631 300 -631Q251 -631 224 -608Q197 -585 197 -543Q197 -505 217 -479Q238 -452 277 -441L364 -417Q451 -395 497 -339Q543 -282 543 -199Q543 -137 513 -90Q483 -42 429 -16Q375 10 302 10Z',
	T: 'M237 0V-614H46V-730H554V-614H363V0Z',
	R: 'M76 0V-730H307Q380 -730 434 -703Q487 -676 517 -628Q547 -579 547 -513Q547 -441 511 -386Q474 -331 412 -308L557 0H417L290 -290H201V0ZM201 -400H307Q360 -400 390 -429Q420 -458 420 -509Q420 -561 390 -591Q360 -620 307 -620H201Z',
	O: 'M300 10Q230 10 179 -16Q127 -43 99 -92Q72 -140 72 -206V-524Q72 -590 99 -639Q127 -687 179 -714Q230 -740 300 -740Q371 -740 422 -714Q473 -687 501 -639Q528 -590 528 -525V-206Q528 -140 501 -92Q473 -43 422 -16Q371 10 300 10ZM300 -100Q351 -100 377 -127Q403 -155 403 -206V-524Q403 -576 377 -603Q351 -630 300 -630Q249 -630 223 -603Q197 -576 197 -524V-206Q197 -155 223 -127Q250 -100 300 -100Z',
} as const;

export const WORDMARK_TEXT = 'MAESTRO';
const LETTERS = [...WORDMARK_TEXT] as (keyof typeof GLYPHS)[];

/** The gap between letters inside the app, in em. The splashes set it wider. */
export const WORDMARK_TRACKING_EM = 0.1;

export interface WordmarkLayout {
	/** Drawn width in em. The height is always 1em. */
	widthEm: number;
	viewBox: string;
	/** One entry per letter, left to right; `x` is in viewBox units. */
	letters: { x: number; d: string }[];
}

/** Lay the mark out with `trackingEm` between letters (none after the last). */
export function layoutWordmark(trackingEm: number = WORDMARK_TRACKING_EM): WordmarkLayout {
	const step = Math.round((LETTER_ADVANCE_EM + trackingEm) * UNITS_PER_EM);
	const width = step * (LETTERS.length - 1) + LETTER_ADVANCE_EM * UNITS_PER_EM;
	return {
		widthEm: width / UNITS_PER_EM,
		viewBox: `0 ${BOX_TOP} ${width} ${UNITS_PER_EM}`,
		letters: LETTERS.map((letter, index) => ({ x: index * step, d: GLYPHS[letter] })),
	};
}

/** The mark as an SVG string, for a page that paints before any JavaScript runs. */
export function wordmarkSvg(trackingEm?: number): string {
	const { widthEm, viewBox, letters } = layoutWordmark(trackingEm);
	const paths = letters
		.map(({ x, d }) => `<path transform="translate(${x} 0)" d="${d}"/>`)
		.join('');
	return `<svg role="img" aria-label="${WORDMARK_TEXT}" viewBox="${viewBox}" width="${widthEm}em" height="1em" fill="currentColor">${paths}</svg>`;
}
