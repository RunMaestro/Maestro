/**
 * Shared Shiki token-line highlighter with bounded LRU caching.
 *
 * Used by `CodeSyntaxPreview` (FilePreview code files) and
 * `PrismHighlightedCodeImpl` (Markdown document code fences) so neither surface
 * needs `react-syntax-highlighter` or `refractor/all`. Rendering React spans
 * directly from Shiki's `ThemedToken[][]` keeps full control over container
 * styling, per-line `data-source-line` tags, and line-number gutters without
 * `dangerouslySetInnerHTML`.
 */

import type { CSSProperties } from 'react';
import type { ThemedToken } from 'shiki/core';
import type { ThemeMode } from '../../../shared/theme-types';
import { captureException } from '../sentry';
import {
	ensureLanguage,
	getHighlighter,
	resolveCanonicalLanguageId,
	themeNameForMode,
} from './highlighterManager';

export interface ShikiToken {
	content: string;
	color?: string;
	fontStyle?: number;
}

export type ShikiTokenLines = readonly (readonly ShikiToken[])[];

export const TOKEN_CACHE_MAX_ENTRIES = 128;
export const TOKEN_CACHE_MAX_BYTES = 12 * 1024 * 1024;
export const TOKEN_CACHE_MAX_CODE_LEN = 512 * 1024;

interface CacheEntry {
	lines: ShikiTokenLines;
	bytes: number;
}

const tokenCache = new Map<string, CacheEntry>();
let tokenCacheBytes = 0;

// Shared frozen CSSProperties for common color-only tokens to reduce per-render allocations.
const styleObjectCache = new Map<string, CSSProperties>();

const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;

/** Convert a Shiki token's color + fontStyle bitmask into a cached CSSProperties object. */
export function shikiTokenStyle(token: ShikiToken): CSSProperties | undefined {
	const color = token.color;
	const fs = token.fontStyle ?? 0;
	if (!color && fs === 0) return undefined;
	const key = `${color ?? ''}|${fs}`;
	let cached = styleObjectCache.get(key);
	if (cached) return cached;
	const style: CSSProperties = {};
	if (color) style.color = color;
	if (fs & FONT_STYLE_ITALIC) style.fontStyle = 'italic';
	if (fs & FONT_STYLE_BOLD) style.fontWeight = 600;
	if (fs & FONT_STYLE_UNDERLINE) style.textDecoration = 'underline';
	cached = Object.freeze(style);
	if (styleObjectCache.size < 2048) {
		styleObjectCache.set(key, cached);
	}
	return cached;
}

function estimateTokenLinesBytes(key: string, lines: ShikiTokenLines): number {
	let bytes = key.length * 2;
	for (const line of lines) {
		bytes += 32;
		for (const tok of line) {
			bytes += 48 + tok.content.length * 2;
		}
	}
	return bytes;
}

function makeCacheKey(themeMode: ThemeMode, lang: string, code: string): string | null {
	if (code.length > TOKEN_CACHE_MAX_CODE_LEN) return null;
	return `${themeNameForMode(themeMode)}\0${lang}\0${code}`;
}

/** Synchronous cache lookup for initial render fast paths. */
export function readCachedTokenLines(
	themeMode: ThemeMode,
	language: string,
	code: string
): ShikiTokenLines | null {
	const normalized = resolveCanonicalLanguageId(language);
	if (!normalized || normalized === 'text') return null;
	const key = makeCacheKey(themeMode, normalized, code);
	if (!key) return null;
	const hit = tokenCache.get(key);
	if (!hit) return null;
	tokenCache.delete(key);
	tokenCache.set(key, hit);
	return hit.lines;
}

function writeCachedTokenLines(key: string | null, lines: ShikiTokenLines): void {
	if (!key) return;
	const bytes = estimateTokenLinesBytes(key, lines);
	if (bytes > TOKEN_CACHE_MAX_BYTES) return;
	const existing = tokenCache.get(key);
	if (existing) {
		tokenCacheBytes -= existing.bytes;
		tokenCache.delete(key);
	}
	while (
		tokenCache.size >= TOKEN_CACHE_MAX_ENTRIES ||
		tokenCacheBytes + bytes > TOKEN_CACHE_MAX_BYTES
	) {
		const oldestKey = tokenCache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = tokenCache.get(oldestKey);
		tokenCache.delete(oldestKey);
		if (oldest) tokenCacheBytes -= oldest.bytes;
	}
	tokenCache.set(key, { lines, bytes });
	tokenCacheBytes += bytes;
}

function isWhitespaceOnly(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code !== 32 && code !== 9 && code !== 13 && code !== 10 && code !== 12 && code !== 11) {
			return false;
		}
	}
	return text.length > 0;
}

/**
 * Compact Shiki tokens into lightweight `{ content, color?, fontStyle? }` runs
 * while coalescing adjacent tokens that share identical styling and folding
 * plain whitespace-only tokens into neighboring plain-fontStyle tokens so
 * indentation and spacing do not inflate the DOM with thousands of extra spans.
 */
export function compactTokens(
	rawLines: readonly (readonly Pick<ThemedToken, 'content' | 'color' | 'fontStyle'>[])[]
): ShikiTokenLines {
	return rawLines.map((line) => {
		const compacted: ShikiToken[] = [];
		for (let i = 0; i < line.length; i++) {
			const tok = line[i];
			if (!tok.content) continue;
			const color = tok.color || undefined;
			const fontStyle = tok.fontStyle || undefined;
			const prev = compacted.length > 0 ? compacted[compacted.length - 1] : undefined;

			// 1. Exact style match: coalesce directly.
			if (prev && prev.color === color && prev.fontStyle === fontStyle) {
				prev.content += tok.content;
				continue;
			}

			// 2. Plain whitespace-only token (no underline/bold/italic): fold into
			//    the previous token when it also has no fontStyle (foreground color
			//    is invisible on spaces and preserves monospace advance width).
			if (!fontStyle && isWhitespaceOnly(tok.content)) {
				if (prev && !prev.fontStyle) {
					prev.content += tok.content;
					continue;
				}
			}

			// 3. Leading plain whitespace-only token followed by a plain-fontStyle
			//    token: absorb the leading whitespace into the next token so
			//    indented lines don't pay an extra leading span.
			if (prev && !prev.fontStyle && !fontStyle && isWhitespaceOnly(prev.content)) {
				prev.content += tok.content;
				prev.color = color;
				continue;
			}

			const entry: ShikiToken = { content: tok.content };
			if (color) entry.color = color;
			if (fontStyle) entry.fontStyle = fontStyle;
			compacted.push(entry);
		}
		return compacted;
	});
}

/**
 * Tokenize `code` with the shared Shiki singleton. Returns `null` when the
 * language is plain text, unsupported, or highlighting fails (callers render
 * plain text).
 */
export async function highlightCodeToTokenLines(
	code: string,
	language: string,
	themeMode: ThemeMode,
	component: string
): Promise<ShikiTokenLines | null> {
	if (!language || !code) return null;
	const resolved = resolveCanonicalLanguageId(language);
	if (!resolved || resolved === 'text') return null;

	const cacheKey = makeCacheKey(themeMode, resolved, code);
	if (cacheKey) {
		const hit = tokenCache.get(cacheKey);
		if (hit) {
			tokenCache.delete(cacheKey);
			tokenCache.set(cacheKey, hit);
			return hit.lines;
		}
	}

	try {
		const highlighter = await getHighlighter();
		const loadedLang = await ensureLanguage(highlighter, resolved);
		if (!loadedLang || loadedLang === 'text') return null;
		const themeName = themeNameForMode(themeMode);
		const rawLines = highlighter.codeToTokensBase(code, {
			lang: loadedLang,
			theme: themeName,
		});
		const lines = compactTokens(rawLines);
		writeCachedTokenLines(cacheKey, lines);
		return lines;
	} catch (err) {
		captureException(err, {
			extra: { component, lang: resolved, themeMode },
		});
		return null;
	}
}

/** Test-only helpers to inspect and reset the bounded token cache. */
export function __resetTokenCacheForTests(): void {
	tokenCache.clear();
	tokenCacheBytes = 0;
}

export function __getTokenCacheStatsForTests(): { entries: number; bytes: number } {
	return { entries: tokenCache.size, bytes: tokenCacheBytes };
}
