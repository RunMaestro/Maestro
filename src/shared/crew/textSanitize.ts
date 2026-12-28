/**
 * Strictly linear O(N) HTML tag and Markdown image/URL sanitizers shared by
 * main-process board ingestion (`board-parser.ts`) and renderer display text
 * (`crewTheme.tsx`).
 *
 * 100% pure and bundle-safe: zero Electron, zero Node built-ins, zero React,
 * and zero backtracking regexes on untrusted input (SEC-06).
 */

function isAsciiLetter(code: number): boolean {
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** Leading character after `<` that starts an HTML/XML tag, closing tag, or declaration. */
function isHtmlTagLeadChar(code: number): boolean {
	return isAsciiLetter(code) || code === 47 /* / */ || code === 33 /* ! */ || code === 63 /* ? */;
}

/**
 * Strip raw HTML tags in strictly linear O(N) time and space using a single-pass
 * open-tag stack:
 * - Handles arbitrary attribute lengths (including >512 chars).
 * - Defeats nested tag reconstruction (`<scr<script>ipt>` and `<<script>script>` never
 *   reassemble into `<script>`).
 * - Preserves ordinary comparisons/shift expressions like `a < b && c > d` or `1 << 2 > 0`.
 * - Never backtracks on unclosed `<a<a...` inputs.
 */
export function stripHtmlTagsLinear(input: string): { text: string; strippedCount: number } {
	if (!input || input.indexOf('<') === -1) {
		return { text: input, strippedCount: 0 };
	}

	const chars: string[] = [];
	const openStarts: number[] = [];
	let strippedCount = 0;

	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch === '<') {
			const nextCode = i + 1 < input.length ? input.charCodeAt(i + 1) : -1;
			if (isHtmlTagLeadChar(nextCode) || nextCode === 60 /* < */) {
				openStarts.push(chars.length);
			}
			chars.push('<');
			continue;
		}

		if (ch === '>' && openStarts.length > 0) {
			const tagStart = openStarts.pop()!;
			if (tagStart + 1 < chars.length && isHtmlTagLeadChar(chars[tagStart + 1].charCodeAt(0))) {
				chars.length = tagStart;
				strippedCount += 1;
				continue;
			}
			chars.push('>');
			continue;
		}

		chars.push(ch);
	}

	return {
		text: strippedCount > 0 ? chars.join('') : input,
		strippedCount,
	};
}

function isDangerousLinkScheme(prefixLower: string): boolean {
	return (
		prefixLower.startsWith('javascript:') ||
		prefixLower.startsWith('data:') ||
		prefixLower.startsWith('file:') ||
		prefixLower.startsWith('vbscript:')
	);
}

function isExternalOrDangerousImageUrl(prefixLower: string): boolean {
	return (
		prefixLower.startsWith('http://') ||
		prefixLower.startsWith('https://') ||
		prefixLower.startsWith('//') ||
		isDangerousLinkScheme(prefixLower)
	);
}

function skipHorizontalWhitespace(str: string, start: number, end: number): number {
	let p = start;
	while (p < end) {
		const c = str.charCodeAt(p);
		if (c !== 32 /* space */ && c !== 9 /* \t */) break;
		p += 1;
	}
	return p;
}

function skipWhitespace(str: string, start: number, end: number): number {
	let p = start;
	while (p < end) {
		const c = str.charCodeAt(p);
		if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
		p += 1;
	}
	return p;
}

/**
 * Strip reference-style Markdown image/link definitions (`^[ \t]*\[[^\]]+\]:[ \t]*...`)
 * whose destination is external (`http://`, `https://`, `//`) or dangerous (`data:`,
 * `file:`, `javascript:`, `vbscript:`) in strictly linear O(N) time.
 */
function stripReferenceDefinitionsLinear(
	input: string,
	replacement: string
): { text: string; blockedCount: number } {
	if (!input || input.indexOf(']:') === -1) {
		return { text: input, blockedCount: 0 };
	}

	const lines = input.split('\n');
	let blockedCount = 0;

	for (let idx = 0; idx < lines.length; idx++) {
		const line = lines[idx];
		const len = line.length;
		const start = skipHorizontalWhitespace(line, 0, len);
		if (start >= len || line.charCodeAt(start) !== 91 /* [ */) continue;

		const closeIdx = line.indexOf(']:', start + 1);
		if (closeIdx <= start + 1) continue;

		let destStart = skipHorizontalWhitespace(line, closeIdx + 2, len);
		if (destStart < len && line.charCodeAt(destStart) === 60 /* < */) {
			destStart += 1;
			destStart = skipHorizontalWhitespace(line, destStart, len);
		}
		if (destStart >= len) continue;

		const prefixLower = line.slice(destStart, Math.min(len, destStart + 32)).toLowerCase();
		if (isExternalOrDangerousImageUrl(prefixLower)) {
			lines[idx] = replacement;
			blockedCount += 1;
		}
	}

	return {
		text: blockedCount > 0 ? lines.join('\n') : input,
		blockedCount,
	};
}

export interface StripMarkdownUrlsOptions {
	/**
	 * `'board'` (main process): blocks external/dangerous Markdown images (`http:`, `https:`,
	 * `//`, `data:`, `file:`, `javascript:`, `vbscript:`) as `[external image blocked]`,
	 * blocks dangerous inline links (`javascript:`, `data:`, `file:`, `vbscript:`) as
	 * `[blocked link]`, and strips external/dangerous reference-style definitions.
	 *
	 * `'display'` (renderer): replaces ALL inline Markdown images `![alt](...)` with
	 * `[image omitted: alt]` or `[image omitted]`, blocks dangerous inline links, and strips
	 * external/dangerous reference-style definitions.
	 */
	mode: 'board' | 'display';
}

/**
 * Strip external/dangerous Markdown images, angle-bracketed URLs (`![alt](<https://...>)`),
 * dangerous link destinations (`javascript:`, `data:`, `file:`, `vbscript:`), and
 * reference-style image/link definitions in strictly linear O(N) time.
 *
 * Uses monotonic forward cursors for `]` and `)` so repeated unclosed `![` or `[`
 * sequences (e.g. 60 KB of `"!["`) complete in O(N) with zero backtracking.
 */
export function stripMarkdownImagesAndDangerousLinksLinear(
	input: string,
	options: StripMarkdownUrlsOptions
): { text: string; blockedCount: number } {
	if (!input) return { text: '', blockedCount: 0 };

	const refReplacement = options.mode === 'board' ? '[external image blocked]' : '[image omitted]';
	const refPass = stripReferenceDefinitionsLinear(input, refReplacement);
	const src = refPass.text;
	let blockedCount = refPass.blockedCount;

	if (src.indexOf('[') === -1 || src.indexOf('](') === -1) {
		return { text: src, blockedCount };
	}

	const len = src.length;
	const out: string[] = [];
	let i = 0;
	let nextCloseBracket = -1;
	let noMoreCloseBracket = false;
	let nextCloseParen = -1;
	let noMoreCloseParen = false;
	let nextCloseAngle = -1;
	let noMoreCloseAngle = false;
	let lastSafeParenForBracket = -1;
	let cachedDestBracket = -1;
	let cachedCloseParen = -1;
	let cachedPrefixLower = '';

	while (i < len) {
		const ch = src.charCodeAt(i);
		const isImage = ch === 33 /* ! */ && i + 1 < len && src.charCodeAt(i + 1) === 91; /* [ */
		const isLink = !isImage && ch === 91; /* [ */

		if (!isImage && !isLink) {
			out.push(src[i]);
			i += 1;
			continue;
		}

		const bracketStart = isImage ? i + 1 : i;

		if (noMoreCloseBracket) {
			out.push(src[i]);
			i += 1;
			continue;
		}
		if (nextCloseBracket <= bracketStart) {
			nextCloseBracket = src.indexOf(']', bracketStart + 1);
			if (nextCloseBracket === -1) {
				noMoreCloseBracket = true;
				out.push(src[i]);
				i += 1;
				continue;
			}
		}

		const openParen = nextCloseBracket + 1;
		if (openParen >= len || src.charCodeAt(openParen) !== 40 /* ( */) {
			out.push(src[i]);
			i += 1;
			continue;
		}

		if (!isImage && lastSafeParenForBracket === nextCloseBracket) {
			out.push(src[i]);
			i += 1;
			continue;
		}
		if (isImage && options.mode === 'board' && lastSafeParenForBracket === nextCloseBracket) {
			out.push(src[i]);
			i += 1;
			continue;
		}

		// Check exhaustion BEFORE scanning whitespace so repeated openers sharing an
		// unterminated destination never rescan whitespace in O(N^2).
		if (noMoreCloseParen) {
			out.push(src[i]);
			i += 1;
			continue;
		}

		// Reuse destination parsing for candidates sharing the same closing bracket.
		let closeParen = cachedCloseParen;
		let prefixLower = cachedPrefixLower;
		if (cachedDestBracket !== nextCloseBracket) {
			// Locate closing `)` (handling optional angle-bracketed destination `<url>`).
			let destStart = skipWhitespace(src, openParen + 1, len);
			let parenSearchStart = openParen + 1;
			let isAngleWrapped = false;
			if (destStart < len && src.charCodeAt(destStart) === 60 /* < */) {
				isAngleWrapped = true;
				destStart = skipWhitespace(src, destStart + 1, len);
				if (!noMoreCloseAngle) {
					if (nextCloseAngle < destStart) {
						nextCloseAngle = src.indexOf('>', destStart);
						if (nextCloseAngle === -1) noMoreCloseAngle = true;
					}
					if (!noMoreCloseAngle && nextCloseAngle >= destStart) {
						parenSearchStart = nextCloseAngle + 1;
					}
				}
			}

			if (nextCloseParen < parenSearchStart) {
				nextCloseParen = src.indexOf(')', parenSearchStart);
				if (nextCloseParen === -1) {
					noMoreCloseParen = true;
					out.push(src[i]);
					i += 1;
					continue;
				}
			}

			const destLimit = isAngleWrapped && !noMoreCloseAngle ? nextCloseAngle : nextCloseParen;
			closeParen = nextCloseParen;
			prefixLower = src.slice(destStart, Math.min(destLimit, destStart + 32)).toLowerCase();
			cachedDestBracket = nextCloseBracket;
			cachedCloseParen = closeParen;
			cachedPrefixLower = prefixLower;
		}

		if (isImage) {
			const shouldBlock = options.mode === 'display' || isExternalOrDangerousImageUrl(prefixLower);
			if (shouldBlock) {
				blockedCount += 1;
				if (options.mode === 'board') {
					out.push('[external image blocked]');
				} else {
					const alt = src.slice(bracketStart + 1, nextCloseBracket).trim();
					out.push(alt ? `[image omitted: ${alt}]` : '[image omitted]');
				}
				i = closeParen + 1;
				continue;
			}
			lastSafeParenForBracket = nextCloseBracket;
			out.push(src[i]);
			i += 1;
			continue;
		}

		// Inline link: only block dangerous schemes (javascript:, data:, file:, vbscript:).
		if (isDangerousLinkScheme(prefixLower)) {
			blockedCount += 1;
			out.push('[blocked link]');
			i = closeParen + 1;
			continue;
		}

		lastSafeParenForBracket = nextCloseBracket;
		out.push(src[i]);
		i += 1;
	}

	return {
		text: blockedCount > refPass.blockedCount ? out.join('') : src,
		blockedCount,
	};
}
