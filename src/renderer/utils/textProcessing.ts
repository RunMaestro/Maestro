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
 * Uses LRU eviction when either the entry cap or byte budget is exceeded.
 */
export const ANSI_CACHE_MAX_SIZE = 500;

/**
 * Maximum total byte budget across all cached ANSI HTML entries (~16 MB,
 * measured as UTF-16 code units * 2). Prevents large terminal outputs from
 * pinning hundreds of MB inside the 500-entry cache.
 */
export const ANSI_CACHE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Skip caching individual entries larger than 512 KB so a single huge output
 * dump does not evict the rest of the working set.
 */
export const ANSI_CACHE_MAX_ENTRY_BYTES = 512 * 1024;

/**
 * LRU cache for ANSI to HTML conversions.
 * Cache key is hash of (text content + theme ID), value is sanitized HTML.
 * This avoids re-converting the same text on every render.
 */
const ansiCache = new Map<string, string>();
let ansiCacheBytes = 0;

function estimateStringPairBytes(key: string, value: string): number {
	return (key.length + value.length) * 2;
}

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
export function getCachedAnsiHtml(text: string, themeId: string, converter: Convert): string {
	// Create a simple hash key from text and theme
	// For performance, use a substring-based key for long texts
	const textKey =
		text.length > 200 ? `${text.slice(0, 100)}|${text.length}|${text.slice(-100)}` : text;
	const cacheKey = `${themeId}:${textKey}`;

	const cached = ansiCache.get(cacheKey);
	if (cached !== undefined) {
		// True LRU refresh: move hit entry to the most-recently-used end.
		ansiCache.delete(cacheKey);
		ansiCache.set(cacheKey, cached);
		return cached;
	}

	// Convert and sanitize
	const html = DOMPurify.sanitize(converter.toHtml(text));
	const entryBytes = estimateStringPairBytes(cacheKey, html);

	// Skip caching huge individual outputs (>512 KB) so they don't thrash the LRU.
	if (entryBytes <= ANSI_CACHE_MAX_ENTRY_BYTES) {
		while (
			ansiCache.size > 0 &&
			(ansiCache.size >= ANSI_CACHE_MAX_SIZE || ansiCacheBytes + entryBytes > ANSI_CACHE_MAX_BYTES)
		) {
			const firstKey = ansiCache.keys().next().value;
			if (firstKey === undefined) break;
			const evicted = ansiCache.get(firstKey);
			ansiCache.delete(firstKey);
			if (evicted !== undefined) {
				ansiCacheBytes -= estimateStringPairBytes(firstKey, evicted);
			}
		}

		ansiCache.set(cacheKey, html);
		ansiCacheBytes += entryBytes;
	}

	return html;
}

/**
 * Clear the ANSI cache. Useful for testing or when theme changes significantly.
 */
export function clearAnsiCache(): void {
	ansiCache.clear();
	ansiCacheBytes = 0;
}

/**
 * Current ANSI cache occupancy (for diagnostics and unit tests).
 */
export function getAnsiCacheStats(): { entries: number; bytes: number } {
	return { entries: ansiCache.size, bytes: ansiCacheBytes };
}

// ============================================================================
// Markdown Processing
// ============================================================================

// Re-export from shared so renderer callers don't need to change imports.
// Canonical definition lives in src/shared/markdown.ts (used by main-process
// code paths like Cue history excerpt extraction).
export { stripMarkdown } from '../../shared/markdown';
