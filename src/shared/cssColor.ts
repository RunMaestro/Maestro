/**
 * Deterministic CSS color validation.
 *
 * Theme-import validation previously relied on a DOM round-trip
 * (`new Option().style.color = value`), which is non-deterministic: jsdom's CSS
 * parser behaves differently than Chromium, and in tests it is corrupted when
 * a sibling test spies on `document.createElement` (the round-trip then rejects
 * every color). This pure validator behaves identically everywhere -
 * production, local tests, and CI - with no DOM dependency.
 *
 * Supported forms: hex (#RGB, #RGBA, #RRGGBB, #RRGGBBAA), rgb()/rgba(),
 * hsl()/hsla(), and CSS named colors (CSS Color Module Level 4).
 *
 * Two checks with two jobs. `isValidCssColor()` asks "does this look like a
 * color" for input a person typed (it trims, and it is loose inside a color
 * function). `isStrictCssColor()` asks "can this be written RAW into CSS text"
 * for a value someone else supplied, such as a plugin theme color that ends up
 * in a `<style>` block: an exact grammar with nothing around it.
 */

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
// Functional notations: rgb(), rgba(), hsl(), hsla(). Permissive on the inner
// arguments (numbers, %, commas, slashes, whitespace) - we only need to
// distinguish "looks like a color" from arbitrary strings like "not-a-color".
const RGB_COLOR = /^rgba?\(\s*[0-9.,%\s/]+\)$/i;
const HSL_COLOR = /^hsla?\(\s*[0-9.,%\s/deg]+\)$/i;

/** CSS named colors (CSS Color Module Level 4) and what each one paints. */
const NAMED_COLOR_HEX: Readonly<Record<string, string>> = {
	aliceblue: '#f0f8ff',
	antiquewhite: '#faebd7',
	aqua: '#00ffff',
	aquamarine: '#7fffd4',
	azure: '#f0ffff',
	beige: '#f5f5dc',
	bisque: '#ffe4c4',
	black: '#000000',
	blanchedalmond: '#ffebcd',
	blue: '#0000ff',
	blueviolet: '#8a2be2',
	brown: '#a52a2a',
	burlywood: '#deb887',
	cadetblue: '#5f9ea0',
	chartreuse: '#7fff00',
	chocolate: '#d2691e',
	coral: '#ff7f50',
	cornflowerblue: '#6495ed',
	cornsilk: '#fff8dc',
	crimson: '#dc143c',
	cyan: '#00ffff',
	darkblue: '#00008b',
	darkcyan: '#008b8b',
	darkgoldenrod: '#b8860b',
	darkgray: '#a9a9a9',
	darkgreen: '#006400',
	darkgrey: '#a9a9a9',
	darkkhaki: '#bdb76b',
	darkmagenta: '#8b008b',
	darkolivegreen: '#556b2f',
	darkorange: '#ff8c00',
	darkorchid: '#9932cc',
	darkred: '#8b0000',
	darksalmon: '#e9967a',
	darkseagreen: '#8fbc8f',
	darkslateblue: '#483d8b',
	darkslategray: '#2f4f4f',
	darkslategrey: '#2f4f4f',
	darkturquoise: '#00ced1',
	darkviolet: '#9400d3',
	deeppink: '#ff1493',
	deepskyblue: '#00bfff',
	dimgray: '#696969',
	dimgrey: '#696969',
	dodgerblue: '#1e90ff',
	firebrick: '#b22222',
	floralwhite: '#fffaf0',
	forestgreen: '#228b22',
	fuchsia: '#ff00ff',
	gainsboro: '#dcdcdc',
	ghostwhite: '#f8f8ff',
	gold: '#ffd700',
	goldenrod: '#daa520',
	gray: '#808080',
	green: '#008000',
	greenyellow: '#adff2f',
	grey: '#808080',
	honeydew: '#f0fff0',
	hotpink: '#ff69b4',
	indianred: '#cd5c5c',
	indigo: '#4b0082',
	ivory: '#fffff0',
	khaki: '#f0e68c',
	lavender: '#e6e6fa',
	lavenderblush: '#fff0f5',
	lawngreen: '#7cfc00',
	lemonchiffon: '#fffacd',
	lightblue: '#add8e6',
	lightcoral: '#f08080',
	lightcyan: '#e0ffff',
	lightgoldenrodyellow: '#fafad2',
	lightgray: '#d3d3d3',
	lightgreen: '#90ee90',
	lightgrey: '#d3d3d3',
	lightpink: '#ffb6c1',
	lightsalmon: '#ffa07a',
	lightseagreen: '#20b2aa',
	lightskyblue: '#87cefa',
	lightslategray: '#778899',
	lightslategrey: '#778899',
	lightsteelblue: '#b0c4de',
	lightyellow: '#ffffe0',
	lime: '#00ff00',
	limegreen: '#32cd32',
	linen: '#faf0e6',
	magenta: '#ff00ff',
	maroon: '#800000',
	mediumaquamarine: '#66cdaa',
	mediumblue: '#0000cd',
	mediumorchid: '#ba55d3',
	mediumpurple: '#9370db',
	mediumseagreen: '#3cb371',
	mediumslateblue: '#7b68ee',
	mediumspringgreen: '#00fa9a',
	mediumturquoise: '#48d1cc',
	mediumvioletred: '#c71585',
	midnightblue: '#191970',
	mintcream: '#f5fffa',
	mistyrose: '#ffe4e1',
	moccasin: '#ffe4b5',
	navajowhite: '#ffdead',
	navy: '#000080',
	oldlace: '#fdf5e6',
	olive: '#808000',
	olivedrab: '#6b8e23',
	orange: '#ffa500',
	orangered: '#ff4500',
	orchid: '#da70d6',
	palegoldenrod: '#eee8aa',
	palegreen: '#98fb98',
	paleturquoise: '#afeeee',
	palevioletred: '#db7093',
	papayawhip: '#ffefd5',
	peachpuff: '#ffdab9',
	peru: '#cd853f',
	pink: '#ffc0cb',
	plum: '#dda0dd',
	powderblue: '#b0e0e6',
	purple: '#800080',
	rebeccapurple: '#663399',
	red: '#ff0000',
	rosybrown: '#bc8f8f',
	royalblue: '#4169e1',
	saddlebrown: '#8b4513',
	salmon: '#fa8072',
	sandybrown: '#f4a460',
	seagreen: '#2e8b57',
	seashell: '#fff5ee',
	sienna: '#a0522d',
	silver: '#c0c0c0',
	skyblue: '#87ceeb',
	slateblue: '#6a5acd',
	slategray: '#708090',
	slategrey: '#708090',
	snow: '#fffafa',
	springgreen: '#00ff7f',
	steelblue: '#4682b4',
	tan: '#d2b48c',
	teal: '#008080',
	thistle: '#d8bfd8',
	tomato: '#ff6347',
	turquoise: '#40e0d0',
	violet: '#ee82ee',
	wheat: '#f5deb3',
	white: '#ffffff',
	whitesmoke: '#f5f5f5',
	yellow: '#ffff00',
	yellowgreen: '#9acd32',
};

/** The named colors, plus the two keywords that name no color of their own. */
const CSS_NAMED_COLORS = new Set<string>([
	'transparent',
	'currentcolor',
	...Object.keys(NAMED_COLOR_HEX),
]);

/** `#rrggbb` for a lower-case CSS named color, or null for any other text. */
export function namedCssColorToHex(name: string): string | null {
	return CSS_NAMED_COLORS.has(name) ? (NAMED_COLOR_HEX[name] ?? null) : null;
}

/**
 * Returns true if `color` is a valid CSS color value (hex, rgb/rgba, hsl/hsla,
 * or a CSS named color). Deterministic and environment-independent.
 */
export function isValidCssColor(color: unknown): boolean {
	if (!color || typeof color !== 'string') return false;
	const value = color.trim();
	if (value === '') return false;
	if (HEX_COLOR.test(value)) return true;
	if (RGB_COLOR.test(value)) return true;
	if (HSL_COLOR.test(value)) return true;
	return CSS_NAMED_COLORS.has(value.toLowerCase());
}

// Pieces of the strict grammar. A number is an optional sign and digits with an
// optional fraction, or a bare fraction (`255`, `-0.5`, `.25`): no exponent, no
// unit. A hue may also carry `deg`. Arguments are separated by spaces and tabs
// only, so a line break never passes.
const STRICT_NUMBER = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)`;
const STRICT_PERCENT = `${STRICT_NUMBER}%`;
const STRICT_ARG = `${STRICT_NUMBER}%?`;
const STRICT_HUE = `${STRICT_NUMBER}(?:deg)?`;
const STRICT_GAP = '[ \\t]';
const ASCII_LETTERS = /^[A-Za-z]+$/;

/**
 * `name(a, b, c)` and `name(a, b, c, alpha)` (legacy comma syntax), or
 * `name(a b c)` and `name(a b c / alpha)` (CSS Color 4 space syntax). Legacy
 * comma syntax enforces strict CSS Color rules (RGB cannot mix numbers and
 * percentages; HSL requires percentage saturation and lightness) while modern
 * space syntax accepts numeric or percentage channels. Anchored, with no nested
 * repetition, so a test cannot backtrack catastrophically.
 */
function strictColorFunction(names: string, commaArgs: string, firstSpace: string): RegExp {
	const spaceArgs =
		`${firstSpace}${STRICT_GAP}+${STRICT_ARG}${STRICT_GAP}+${STRICT_ARG}` +
		`(?:${STRICT_GAP}*/${STRICT_GAP}*${STRICT_ARG})?`;
	return new RegExp(
		`^(?:${names})\\(${STRICT_GAP}*(?:${commaArgs}|${spaceArgs})${STRICT_GAP}*\\)$`,
		'i'
	);
}

const STRICT_COMMA = `${STRICT_GAP}*,${STRICT_GAP}*`;
const STRICT_RGB_COMMA_NUM = `${STRICT_NUMBER}${STRICT_COMMA}${STRICT_NUMBER}${STRICT_COMMA}${STRICT_NUMBER}(?:${STRICT_COMMA}${STRICT_ARG})?`;
const STRICT_RGB_COMMA_PCT = `${STRICT_PERCENT}${STRICT_COMMA}${STRICT_PERCENT}${STRICT_COMMA}${STRICT_PERCENT}(?:${STRICT_COMMA}${STRICT_ARG})?`;
const STRICT_HSL_COMMA = `${STRICT_HUE}${STRICT_COMMA}${STRICT_PERCENT}${STRICT_COMMA}${STRICT_PERCENT}(?:${STRICT_COMMA}${STRICT_ARG})?`;

const STRICT_RGB_COLOR = strictColorFunction(
	'rgba?',
	`${STRICT_RGB_COMMA_NUM}|${STRICT_RGB_COMMA_PCT}`,
	STRICT_ARG
);
const STRICT_HSL_COLOR = strictColorFunction('hsla?', STRICT_HSL_COMMA, STRICT_HUE);

/**
 * True only for a color that is safe to write RAW into CSS text (a `<style>`
 * block, `insertCSS()`), where a looser check lets a value end its declaration
 * and start rules of its own: `red;} * { background: url(https://...) }`.
 *
 * Accepts exactly: `#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`; `rgb()`, `rgba()`,
 * `hsl()` or `hsla()` with three numbers or percentages (the hue may carry
 * `deg`) and an optional alpha, in the comma or the space-and-slash syntax; a
 * CSS named color, `transparent` or `currentColor`, in ASCII letters of any
 * case. Anything else is refused: whitespace or a line break around the value,
 * `;`, `{`, `}`, quotes, backslash escapes, comments, and every other function
 * (`url()`, `var()`, `expression()`, `color-mix()`, `oklch()`).
 */
export function isStrictCssColor(value: unknown): value is string {
	if (typeof value !== 'string') return false;
	if (HEX_COLOR.test(value)) return true;
	// ASCII first: `toLowerCase()` folds some non-ASCII letters to ASCII ones
	// (the Kelvin sign becomes `k`), which CSS would not.
	if (ASCII_LETTERS.test(value)) return CSS_NAMED_COLORS.has(value.toLowerCase());
	return STRICT_RGB_COLOR.test(value) || STRICT_HSL_COLOR.test(value);
}

/**
 * A copy of a palette for a writer that splices its colors into CSS text: each
 * string value that fails `isStrictCssColor()` becomes `''`, so none of it
 * reaches the CSS. The declaration it sat in is then dropped as invalid, or a
 * shorthand such as `border` falls back to its default color. Other values (an
 * optional color left out) are copied as they are. A value set through the
 * CSSOM (`element.style.color = value`, `setProperty()`) is parsed as a single
 * value and needs no such guard.
 */
export function strictCssColors<T extends object>(colors: T): T {
	const out = { ...colors };
	const writable = out as Record<string, unknown>;
	for (const [key, value] of Object.entries(writable)) {
		if (typeof value === 'string' && !isStrictCssColor(value)) writable[key] = '';
	}
	return out;
}
