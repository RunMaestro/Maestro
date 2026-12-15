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
const TOKEN_CACHE_MAX_CODE_LEN = 65_536;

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

function compactTokens(rawLines: ThemedToken[][]): ShikiTokenLines {
	return rawLines.map((line) =>
		line.map((tok) => {
			const entry: ShikiToken = { content: tok.content };
			if (tok.color) entry.color = tok.color;
			if (tok.fontStyle) entry.fontStyle = tok.fontStyle;
			return entry;
		})
	);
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
