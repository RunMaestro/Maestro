/**
 * Shared Shiki highlighter singleton used by every code-rendering surface in
 * the app (AI chat code fences, FilePreview Rich/Fast tiers, Markdown code
 * blocks, and ToolDetailViews).
 *
 * Why one module with `shiki/core` + JavaScript regex engine:
 *   - Using `shiki/core` with `createJavaScriptRegexEngine({ forgiving: true })`
 *     eliminates the 608 KB Oniguruma WASM binary and avoids bundling all ~250+
 *     grammars and ~60 themes into `dist/renderer/assets` and
 *     `dist/web-desktop/assets`.
 *   - Only Maestro's 2 themes (`github-light`, `github-dark`) and ~60 curated
 *     developer languages are referenced, each via explicit dynamic import.
 *   - Exactly one highlighter instance lives at runtime, with non-core
 *     languages loaded lazily on demand and deduplicated across concurrent
 *     callers.
 *
 * Public API:
 *   - `getHighlighter()` - returns a Promise that resolves to the singleton.
 *     Triggers dynamic imports for `shiki/core`, the JS regex engine, themes,
 *     and core languages on first call.
 *   - `ensureLanguage(highlighter, lang)` - lazily loads a language grammar
 *     after the initial bundle. Returns the resolved language id (after alias
 *     normalisation) or `null` if the language is unsupported.
 *   - `resolveLanguage(input)` - normalise a raw fence tag (`'ts'`,
 *     `'TypeScript'`, `'sh'`) to a curated Shiki language id, or null.
 *   - `themeNameForMode(mode)` - pick `github-light` / `github-dark` from a
 *     Theme.mode.
 */

import type { HighlighterCore, LanguageRegistration } from 'shiki/core';
import type { ThemeMode } from '../../../shared/theme-types';
import { DATAVIEW_JS_LANGUAGE_IDS } from '../../../shared/dataview/syntax';
import { captureException } from '../sentry';
import { DATAVIEW_SHIKI_GRAMMAR } from '../dataviewSyntax';
import {
	CURATED_ALIAS_MAP,
	CURATED_LANGUAGE_ENTRIES,
	CURATED_LANGUAGE_IDS,
	type CuratedThemeName,
	loadCuratedLanguage,
	loadCuratedTheme,
} from './curatedLanguages';

export type ShikiHighlighter = HighlighterCore;

type ShikiCoreModule = typeof import('shiki/core');
type ShikiJsEngineModule = typeof import('shiki/engine/javascript');

type ShikiCoreApi = Pick<ShikiCoreModule, 'createHighlighterCore'>;
type ShikiJsEngineApi = Pick<ShikiJsEngineModule, 'createJavaScriptRegexEngine'>;

/**
 * Dynamic imports through Vite 8 / Rolldown sometimes hand back a module
 * where the runtime API lives under `.default` (CJS interop) instead of the
 * top-level namespace. Normalize defensively so Shiki never silently fails
 * with "createHighlighterCore is undefined".
 */
function isShikiCoreApi(value: unknown): value is ShikiCoreApi {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as { createHighlighterCore?: unknown }).createHighlighterCore === 'function'
	);
}

function normalizeShikiCoreModule(mod: unknown): ShikiCoreApi {
	if (isShikiCoreApi(mod)) return mod;
	const defaultExport = (mod as { default?: unknown }).default;
	if (isShikiCoreApi(defaultExport)) return defaultExport;
	throw new Error('shiki/core module did not expose createHighlighterCore');
}

function isShikiJsEngineApi(value: unknown): value is ShikiJsEngineApi {
	return (
		typeof value === 'object' &&
		value !== null &&
		typeof (value as { createJavaScriptRegexEngine?: unknown }).createJavaScriptRegexEngine ===
			'function'
	);
}

function normalizeShikiJsEngineModule(mod: unknown): ShikiJsEngineApi {
	if (isShikiJsEngineApi(mod)) return mod;
	const defaultExport = (mod as { default?: unknown }).default;
	if (isShikiJsEngineApi(defaultExport)) return defaultExport;
	throw new Error('shiki/engine/javascript module did not expose createJavaScriptRegexEngine');
}

/** Core languages preloaded with the highlighter; all others load lazily on demand. */
export const PRELOADED_LANGUAGES = [
	'javascript',
	'typescript',
	'tsx',
	'json',
	'bash',
	'python',
	'markdown',
	'diff',
] as const;

/**
 * Common fence aliases resolved without touching Shiki's bundle. Used by the
 * observer fast-path so popular short tags don't pay an async round trip.
 */
export const LANGUAGE_ALIASES: Record<string, string> = {
	ts: 'typescript',
	js: 'javascript',
	...Object.fromEntries(DATAVIEW_JS_LANGUAGE_IDS.map((id) => [id, 'javascript'])),
	py: 'python',
	sh: 'bash',
	shell: 'bash',
	zsh: 'bash',
	md: 'markdown',
	yml: 'yaml',
	dockerfile: 'docker',
	text: 'text',
	plain: 'text',
	plaintext: 'text',
	txt: 'text',
	'': 'text',
};

/**
 * Grammars Shiki does not ship, loaded as registration objects by `ensureLanguage()`. Keyed by the
 * fence tag, which is also the grammar's `name`.
 */
export const CUSTOM_LANGUAGES: Record<string, LanguageRegistration> = {
	[DATAVIEW_SHIKI_GRAMMAR.name]: DATAVIEW_SHIKI_GRAMMAR,
};

export const LIGHT_THEME: CuratedThemeName = 'github-light';
export const DARK_THEME: CuratedThemeName = 'github-dark';

export type ShikiThemeName = typeof LIGHT_THEME | typeof DARK_THEME;

export function themeNameForMode(mode: ThemeMode): ShikiThemeName {
	// Match existing pairing: 'vibe' themes use the dark syntax palette.
	return mode === 'light' ? LIGHT_THEME : DARK_THEME;
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const inFlightLanguageLoads = new WeakMap<HighlighterCore, Map<string, Promise<string | null>>>();

/**
 * Get (or lazily create) the singleton Shiki highlighter. Both light/dark
 * themes and the 8 core languages are preloaded so callers can switch themes
 * and highlight common code fences without an extra round trip.
 */
export function getHighlighter(): Promise<HighlighterCore> {
	if (highlighterPromise) return highlighterPromise;
	highlighterPromise = (async () => {
		const [coreMod, engineMod, lightTheme, darkTheme, ...preloadedLangs] = await Promise.all([
			import('shiki/core'),
			import('shiki/engine/javascript'),
			loadCuratedTheme(LIGHT_THEME),
			loadCuratedTheme(DARK_THEME),
			...PRELOADED_LANGUAGES.map((id) => loadCuratedLanguage(id)),
		]);
		const core = normalizeShikiCoreModule(coreMod);
		const engineApi = normalizeShikiJsEngineModule(engineMod);
		const langs = preloadedLangs.filter(
			(lang): lang is LanguageRegistration | LanguageRegistration[] => lang !== null
		);
		return core.createHighlighterCore({
			themes: [lightTheme, darkTheme],
			langs,
			engine: engineApi.createJavaScriptRegexEngine({ forgiving: true }),
		});
	})().catch((err) => {
		highlighterPromise = null;
		throw err;
	});
	return highlighterPromise;
}

/**
 * Return the set of curated language ids available for on-demand loading.
 */
export async function getBundledLanguageIds(): Promise<Set<string>> {
	return new Set(CURATED_LANGUAGE_IDS);
}

export interface BundledLanguageEntry {
	id: string;
	name: string;
	aliases: string[];
}

/**
 * Returns the curated language list with names + aliases, sorted by display
 * name. Used by the LanguagePicker to populate its dropdown.
 */
export async function getBundledLanguageEntries(): Promise<BundledLanguageEntry[]> {
	return CURATED_LANGUAGE_ENTRIES.map((entry) => ({
		id: entry.id,
		name: entry.name,
		aliases: [...entry.aliases],
	}));
}

/**
 * Synchronously resolve a fence tag against our local alias overrides and
 * preloaded languages only. Use this for the fast-path before falling through
 * to `resolveLanguage`.
 */
export function resolveLanguageSync(input: string | null | undefined): string | null {
	if (input == null) return null;
	const lower = input.toLowerCase().trim();
	if ((PRELOADED_LANGUAGES as readonly string[]).includes(lower)) return lower;
	// Hit the alias table even for empty strings - `LANGUAGE_ALIASES['']` maps
	// the no-fence-tag case to `'text'`.
	if (lower in LANGUAGE_ALIASES) return LANGUAGE_ALIASES[lower];
	if (lower in CUSTOM_LANGUAGES) return lower;
	return null;
}

/**
 * Synchronously resolve any fence tag or curated alias (e.g. `'c++'` -> `'cpp'`,
 * `'env'` -> `'dotenv'`, `'ts'` -> `'typescript'`, `''` -> `'text'`) to its
 * canonical curated or custom Shiki language id, or `null` if unsupported.
 *
 * Shared by both synchronous token-cache lookups and async highlighting so
 * curated aliases never miss the cache.
 */
export function resolveCanonicalLanguageId(input: string | null | undefined): string | null {
	const sync = resolveLanguageSync(input);
	if (sync) return sync;
	if (!input) return null;
	const lower = input.toLowerCase().trim();
	if (!lower) return 'text';
	const aliasMatch = CURATED_ALIAS_MAP.get(lower);
	if (aliasMatch) return aliasMatch;
	if (CURATED_LANGUAGE_IDS.has(lower)) return lower;
	return null;
}

/**
 * Resolve any fence tag to a canonical curated Shiki language id, or null if
 * the language is not in the curated or custom grammar sets.
 */
export async function resolveLanguage(input: string | null | undefined): Promise<string | null> {
	return resolveCanonicalLanguageId(input);
}

/**
 * Ensure a language grammar is loaded on the highlighter. Returns the
 * canonical language id on success, `'text'` for plain text, or null when the
 * requested language is unsupported (callers should fall back to plain
 * rendering). Concurrent loads for the same language are deduplicated.
 */
export async function ensureLanguage(
	highlighter: HighlighterCore,
	lang: string
): Promise<string | null> {
	const resolved = resolveCanonicalLanguageId(lang);
	if (!resolved) return null;
	if (resolved === 'text') return 'text';
	if (highlighter.getLoadedLanguages().includes(resolved)) {
		return resolved;
	}

	let pendingForHighlighter = inFlightLanguageLoads.get(highlighter);
	if (!pendingForHighlighter) {
		pendingForHighlighter = new Map();
		inFlightLanguageLoads.set(highlighter, pendingForHighlighter);
	}
	const existing = pendingForHighlighter.get(resolved);
	if (existing) return existing;

	const loadPromise = (async (): Promise<string | null> => {
		try {
			const custom = CUSTOM_LANGUAGES[resolved];
			if (custom) {
				await highlighter.loadLanguage(custom);
				return resolved;
			}
			const grammar = await loadCuratedLanguage(resolved);
			if (!grammar) return null;
			await highlighter.loadLanguage(grammar);
			return resolved;
		} catch (err) {
			captureException(err, {
				extra: { component: 'shikiHighlighterManager', stage: 'loadLanguage', lang: resolved },
			});
			return null;
		} finally {
			pendingForHighlighter.delete(resolved);
		}
	})();

	pendingForHighlighter.set(resolved, loadPromise);
	return loadPromise;
}

/**
 * Reset the singleton. Test-only - production code should never need this.
 */
export function __resetForTests(): void {
	highlighterPromise = null;
}
