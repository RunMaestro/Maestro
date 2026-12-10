/**
 * Text processing utilities for terminal output handling.
 *
 * These are pure functions with no React dependencies that can be used
 * for processing terminal/AI output text including:
 * - Carriage return processing (terminal line overwrites)
 * - Log text filtering (bash prompt removal)
 * - Line-based filtering with regex support
 * - ANSI to HTML conversion caching
 * - Markdown stripping
 */

import type Convert from 'ansi-to-html';
import DOMPurify from 'dompurify';

import { processCarriageReturns } from '../../shared/stringUtils';

// ============================================================================
// Terminal Text Processing
// ============================================================================

/**
 * Re-exported so the renderer's terminal-text helpers stay in one import, while
 * the implementation lives in `shared/` where the main process can reach it.
 */
export { processCarriageReturns };

/**
 * Filter out bash prompt lines and apply carriage return processing.
 * Removes empty lines and standalone bash/zsh prompts from terminal output.
 *
 * @param text - Raw terminal output text
 * @param isTerminal - Whether this is terminal mode (vs AI mode)
 * @returns Processed text with prompts filtered out
 */
export const processLogTextHelper = (text: string, isTerminal: boolean): string => {
	const processed = processCarriageReturns(text);
	if (!isTerminal) return processed;

	const lines = processed.split('\n');
	const filteredLines = lines.filter((line) => {
		const trimmed = line.trim();
		if (!trimmed) return false;
		if (/^(bash-\d+\.\d+\$|zsh[%#]|\$|#)\s*$/.test(trimmed)) return false;
		return true;
	});

	return filteredLines.join('\n');
};

/**
 * Filter text by lines containing (or not containing) a query string.
 * Supports both plain text matching and regex patterns.
 *
 * @param text - Text to filter
 * @param query - Search query (plain text or regex pattern)
 * @param mode - 'include' to keep matching lines, 'exclude' to remove them
 * @param useRegex - Whether to treat query as a regex pattern
 * @returns Filtered text with only matching/non-matching lines
 */
export const filterTextByLinesHelper = (
	text: string,
	query: string,
	mode: 'include' | 'exclude',
	useRegex: boolean
): string => {
	if (!query) return text;

	const lines = text.split('\n');

	try {
		if (useRegex) {
			const regex = new RegExp(query, 'i');
			const filteredLines = lines.filter((line) => {
				const matches = regex.test(line);
				return mode === 'include' ? matches : !matches;
			});
			return filteredLines.join('\n');
		} else {
			const lowerQuery = query.toLowerCase();
			const filteredLines = lines.filter((line) => {
				const matches = line.toLowerCase().includes(lowerQuery);
				return mode === 'include' ? matches : !matches;
			});
			return filteredLines.join('\n');
		}
	} catch {
		// Fall back to plain text search if regex is invalid
		const lowerQuery = query.toLowerCase();
		const filteredLines = lines.filter((line) => {
			const matches = line.toLowerCase().includes(lowerQuery);
			return mode === 'include' ? matches : !matches;
		});
		return filteredLines.join('\n');
	}
};

// ============================================================================
// ANSI Conversion Cache
// ============================================================================

/**
 * Maximum number of entries in the ANSI to HTML conversion cache.
 * Uses LRU-style eviction when full.
 */
export const ANSI_CACHE_MAX_SIZE = 500;

/**
 * LRU-style cache for ANSI to HTML conversions.
 * Cache key is hash of (text content + theme ID), value is sanitized HTML.
 * This avoids re-converting the same text on every render.
 */
const ansiCache = new Map<string, string>();

/**
 * Get cached ANSI-to-HTML conversion or compute and cache it.
 * Uses a simple hash key based on text content and theme for lookup.
 * For long texts, uses a substring-based key for performance.
 *
 * @param text - Raw text with ANSI codes
 * @param themeId - Theme identifier (ANSI colors depend on theme)
 * @param converter - The ANSI converter instance
 * @returns Sanitized HTML string
 */
const ANSI_CACHE_MAX_ENTRY_CHARS = 16_384;

export function getCachedAnsiHtml(text: string, themeId: string, converter: Convert): string {
	// Large terminal outputs bypass the cache so retaining exact full-string keys
	// never causes unbounded memory growth, while smaller outputs keep collision-free
	// exact-key caching.
	if (text.length > ANSI_CACHE_MAX_ENTRY_CHARS) {
		return DOMPurify.sanitize(converter.toHtml(text));
	}
	const cacheKey = `${themeId}:${text}`;

	const cached = ansiCache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}

	// Convert and sanitize
	const html = DOMPurify.sanitize(converter.toHtml(text));

	// LRU eviction: remove oldest entries if cache is full
	if (ansiCache.size >= ANSI_CACHE_MAX_SIZE) {
		const firstKey = ansiCache.keys().next().value;
		if (firstKey) ansiCache.delete(firstKey);
	}

	ansiCache.set(cacheKey, html);
	return html;
}

/**
 * Clear the ANSI cache. Useful for testing or when theme changes significantly.
 */
export function clearAnsiCache(): void {
	ansiCache.clear();
}

// ============================================================================
// Markdown Processing
// ============================================================================

// Re-export from shared so renderer callers don't need to change imports.
// Canonical definition lives in src/shared/markdown.ts (used by main-process
// code paths like Cue history excerpt extraction).
export { stripMarkdown } from '../../shared/markdown';
