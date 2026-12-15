import { memo, useEffect, useRef, useState } from 'react';
import type { CodeFenceCommandRequest } from '../../services/codeFenceCommand';
import type { Theme } from '../../types';
import { captureException } from '../../utils/sentry';
import {
	ensureLanguage,
	getHighlighter,
	resolveLanguage,
	resolveLanguageSync,
	themeNameForMode,
} from '../../utils/shiki/highlighterManager';
import { detectLanguage } from '../../utils/shiki/languageDetect';
import { useDebouncedValue } from '../../hooks/utils/useThrottle';
import { LanguagePicker } from './LanguagePicker';
import { CodeCopyButton } from './CodeCopyButton';
import { CodeRunButton } from './CodeRunButton';
import { commandFromShellFence, isRunnableShellLanguage } from '../../utils/shellCommandInput';

interface CodeFenceProps {
	/** Raw fence tag from the markdown (e.g. `'ts'`, `''`, `'TypeScript'`). */
	language: string;
	/** Code content (already stripped of trailing newline). */
	code: string;
	theme: Theme;
	onCopy: (text: string) => void;
	/**
	 * Run a shell fence's command in command mode. When present, fences whose
	 * resolved language is a shell get a Run button beside the copy button.
	 * Omitted wherever the fence is not an agent's own reply in a live tab.
	 */
	onRun?: (command: string, mode: CodeFenceCommandRequest['mode']) => void;
}

const FALLBACK_LANG = 'text';

// Bounded LRU cache for Shiki HTML output so switching agents/tabs renders
// previously highlighted code fences synchronously without re-running WASM.
export const HIGHLIGHT_CACHE_MAX_ENTRIES = 256;
export const HIGHLIGHT_CACHE_MAX_BYTES = 12 * 1024 * 1024;
const HIGHLIGHT_CACHE_MAX_CODE_LEN = 32_768;
const highlightedCodeCache = new Map<string, string>();
let highlightedCodeCacheBytes = 0;

function estimateEntryBytes(key: string, rendered: string): number {
	// UTF-16 JS strings take 2 bytes per code unit.
	return (key.length + rendered.length) * 2;
}

function getHighlightCacheKey(themeMode: Theme['mode'], lang: string, code: string): string | null {
	if (code.length > HIGHLIGHT_CACHE_MAX_CODE_LEN) return null;
	return `${themeNameForMode(themeMode)}\0${lang}\0${code}`;
}

function readHighlightCache(key: string | null): string | null {
	if (!key) return null;
	const hit = highlightedCodeCache.get(key);
	if (hit === undefined) return null;
	// Refresh LRU position.
	highlightedCodeCache.delete(key);
	highlightedCodeCache.set(key, hit);
	return hit;
}

function writeHighlightCache(key: string | null, rendered: string): void {
	if (!key) return;
	const nextBytes = estimateEntryBytes(key, rendered);
	if (nextBytes > HIGHLIGHT_CACHE_MAX_BYTES) return;
	const existing = highlightedCodeCache.get(key);
	if (existing !== undefined) {
		highlightedCodeCacheBytes -= estimateEntryBytes(key, existing);
		highlightedCodeCache.delete(key);
	}
	while (
		highlightedCodeCache.size >= HIGHLIGHT_CACHE_MAX_ENTRIES ||
		highlightedCodeCacheBytes + nextBytes > HIGHLIGHT_CACHE_MAX_BYTES
	) {
		const oldestKey = highlightedCodeCache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldestVal = highlightedCodeCache.get(oldestKey);
		highlightedCodeCache.delete(oldestKey);
		if (oldestVal !== undefined) {
			highlightedCodeCacheBytes -= estimateEntryBytes(oldestKey, oldestVal);
		}
	}
	highlightedCodeCache.set(key, rendered);
	highlightedCodeCacheBytes += nextBytes;
}

/** Test-only helpers to inspect and reset the bounded highlight LRU cache. */
export function __resetHighlightCacheForTests(): void {
	highlightedCodeCache.clear();
	highlightedCodeCacheBytes = 0;
}

export function __getHighlightCacheStatsForTests(): { entries: number; bytes: number } {
	return { entries: highlightedCodeCache.size, bytes: highlightedCodeCacheBytes };
}

// Auto-detection only needs to run once a fence has settled, not on every
// streamed character. Debouncing the `code` value that feeds detection keeps
// `detectLanguage` from churning (and flickering the picker) while tokens
// stream in, while still resolving untagged fences shortly after they stop
// growing.
export const DETECTION_DEBOUNCE_MS = 150;

// When `code` changes on an already-mounted fence (streaming), debounce Shiki's
// WASM `codeToHtml` by 180ms trailing and only write to `highlightedCodeCache`
// once settled so intermediate streaming prefixes never churn WASM or pollute
// the LRU cache. Initial mounts still highlight immediately (or hit cache synchronously).
export const HIGHLIGHT_STREAM_DEBOUNCE_MS = 180;

function isExplicitLang(lang: string): boolean {
	return Boolean(lang) && lang !== FALLBACK_LANG;
}

/**
 * Renders a code fence with Shiki syntax highlighting. Falls back to a plain
 * `<pre>` while Shiki loads, while detection runs, or when the resolved
 * language has no Shiki grammar. The language picker lets the user override
 * the (auto-detected or fence-tagged) language at any time.
 */
export const CodeFence = memo(function CodeFence({
	language,
	code,
	theme,
	onCopy,
	onRun,
}: CodeFenceProps) {
	// What the picker shows / what Shiki renders. Starts from the fence tag
	// (resolved against our local alias table so common short tags like `js`
	// surface as `javascript` on first paint), overridden by detection on
	// no-language fences, overridden again by user picker choice.
	const [resolvedLang, setResolvedLang] = useState<string>(
		() => resolveLanguageSync(language) ?? language ?? FALLBACK_LANG
	);
	const [renderedHighlight, setRenderedHighlight] = useState<{
		code: string;
		html: string;
	} | null>(() => {
		const initialLang = resolveLanguageSync(language) ?? language ?? FALLBACK_LANG;
		if (initialLang === FALLBACK_LANG) return null;
		const cached = readHighlightCache(getHighlightCacheKey(theme.mode, initialLang, code));
		return cached !== null ? { code, html: cached } : null;
	});
	const userOverrodeRef = useRef(false);
	const latestCodeRef = useRef(code);
	latestCodeRef.current = code;

	// Debounced code feeds auto-detection so streaming doesn't re-detect per chunk.
	const debouncedCode = useDebouncedValue(code, DETECTION_DEBOUNCE_MS);
	// Debounced code feeds Shiki highlighting when code changes after mount
	// (on initial mount, useDebouncedValue returns `code` synchronously).
	const debouncedHighlightCode = useDebouncedValue(code, HIGHLIGHT_STREAM_DEBOUNCE_MS);

	// Resolve the fence tag to a canonical Shiki id (handles aliases). Once
	// the user picks a language via the dropdown (`userOverrodeRef`), this
	// effect stays out of the way for the lifetime of the component instance -
	// including re-checking the ref after every `await`, since a streaming
	// `code` update could land mid-detection and try to overwrite the choice.
	useEffect(() => {
		if (userOverrodeRef.current) return;
		let cancelled = false;
		const stale = () => cancelled || userOverrodeRef.current;
		// Skip a redundant state update (and the highlight re-run it triggers)
		// when detection lands on the value we're already showing.
		const applyLang = (next: string) => {
			setResolvedLang((prev) => (prev === next ? prev : next));
		};
		void (async () => {
			// An explicit, resolvable fence tag (e.g. `ts`, `python`) is trusted
			// as-is. We only consult the alias table for explicit tags - a bare
			// fence resolves to `text`, which would otherwise short-circuit the
			// auto-detection below and leave untagged code blocks unhighlighted.
			const resolved = isExplicitLang(language) ? await resolveLanguage(language) : null;
			if (stale()) return;
			if (resolved) {
				applyLang(resolved);
				return;
			}
			// No explicit language (or an unknown tag) - guess from the body.
			// Uses the debounced snapshot so streaming doesn't re-detect per char.
			const detected = await detectLanguage(debouncedCode);
			if (stale()) return;
			applyLang(detected?.language ?? FALLBACK_LANG);
		})();
		return () => {
			cancelled = true;
		};
	}, [language, debouncedCode]);

	// Highlight whenever the resolved language, debounced code, or theme changes.
	// On initial mount, `debouncedHighlightCode === code` synchronously so mount
	// highlighting (and cache-hit fast paths) pay zero debounce delay. While
	// streaming, `codeToHtml` is trailing-debounced by 180ms and only settled
	// snapshots (`latestCodeRef.current === debouncedHighlightCode`) are written
	// into `highlightedCodeCache`.
	useEffect(() => {
		if (resolvedLang === FALLBACK_LANG) {
			setRenderedHighlight(null);
			return;
		}
		const targetCode = debouncedHighlightCode;
		const cacheKey = getHighlightCacheKey(theme.mode, resolvedLang, targetCode);
		const cached = readHighlightCache(cacheKey);
		if (cached !== null) {
			setRenderedHighlight((prev) =>
				prev && prev.code === targetCode && prev.html === cached
					? prev
					: { code: targetCode, html: cached }
			);
			return;
		}
		let cancelled = false;
		void (async () => {
			try {
				const highlighter = await getHighlighter();
				const lang = await ensureLanguage(highlighter, resolvedLang);
				if (cancelled || !lang) {
					if (!cancelled) setRenderedHighlight(null);
					return;
				}
				const themeName = themeNameForMode(theme.mode);
				const rendered = highlighter.codeToHtml(targetCode, { lang, theme: themeName });
				if (!cancelled) {
					if (latestCodeRef.current === targetCode) {
						writeHighlightCache(cacheKey, rendered);
					}
					setRenderedHighlight({ code: targetCode, html: rendered });
				}
			} catch (err) {
				// Shiki failed (WASM load, missing grammar, malformed theme, ...).
				// Reset to the plain fallback so the user still sees the code, and
				// report so we hear about real regressions in production.
				if (!cancelled) setRenderedHighlight(null);
				captureException(err, {
					extra: { component: 'CodeFence', lang: resolvedLang, themeMode: theme.mode },
				});
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [resolvedLang, debouncedHighlightCode, theme.mode]);

	// Show Shiki HTML when it matches the live code; while streaming chunks arrive
	// faster than the 180ms highlight debounce, render the live plain `<pre>` so
	// streamed text stays visible immediately without stale frames.
	const html = renderedHighlight && renderedHighlight.code === code ? renderedHighlight.html : null;

	// Keyed on the RESOLVED language, so an untagged fence detected as a shell,
	// or one the user re-tags in the picker, gets the button too.
	const runnableCommand =
		onRun && isRunnableShellLanguage(resolvedLang) ? commandFromShellFence(code) : '';

	const handlePickerChange = (lang: string) => {
		userOverrodeRef.current = true;
		setResolvedLang(lang);
	};

	const containerStyle = {
		margin: '0.5em 0',
		borderRadius: '6px',
		background: html ? undefined : theme.colors.bgSidebar,
		border: `1px solid ${theme.colors.border}`,
		overflow: 'hidden' as const,
		fontSize: '0.9em',
		// Contain the fence's internal z-index (picker/copy buttons sit at z-10)
		// to its own stacking context. Without this, those positioned children
		// are hoisted into the ancestor context and paint over the terminal
		// overlay (z-index: 1) when the terminal tab is active. The language
		// picker popover is portaled to document.body, so it's unaffected.
		isolation: 'isolate' as const,
	};

	const fallbackPreStyle = {
		margin: 0,
		// Extra top padding reserves room for the language picker (top-left) and
		// copy button (top-right) overlaid by CodeFence so the first line never
		// renders underneath them. Kept in sync with the Shiki path in index.css
		// (.code-fence .shiki-host pre.shiki).
		padding: '2.75em 1em 1em',
		background: 'transparent',
		color: theme.colors.textMain,
		overflowX: 'auto' as const,
		whiteSpace: 'pre' as const,
	};

	return (
		<div
			className="relative code-fence"
			translate="no"
			style={containerStyle}
			data-testid="code-fence"
			data-language={resolvedLang}
		>
			<div className="absolute top-2 left-2 z-10 flex items-center gap-1">
				<LanguagePicker theme={theme} language={resolvedLang} onChange={handlePickerChange} />
			</div>
			{html ? (
				// Shiki emits `<pre class="shiki" style="background:...">` with its own
				// theme background and inline token styles. dangerouslySetInnerHTML is
				// safe: the HTML comes from Shiki (HTML-escaped) - not user-supplied.
				<div className="shiki-host" dangerouslySetInnerHTML={{ __html: html }} />
			) : (
				<pre style={fallbackPreStyle}>
					<code>{code}</code>
				</pre>
			)}
			{onRun && runnableCommand && (
				<CodeRunButton command={runnableCommand} theme={theme} onRun={onRun} />
			)}
			<CodeCopyButton code={code} theme={theme} onCopy={onCopy} />
		</div>
	);
});
