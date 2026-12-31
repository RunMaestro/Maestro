import type { BrowserTab } from '../../shared/browserPage';
import {
	EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX,
	PERSISTENT_BROWSER_TAB_PARTITION_PATTERN,
} from '../../shared/browserTabPartition';
import {
	DEFAULT_BROWSER_VIEWPORT_PRESET,
	parseBrowserViewportPreset,
} from '../../shared/browserViewport';

export {
	EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX,
	isEphemeralBrowserTab,
} from '../../shared/browserTabPartition';

const BROWSER_TAB_PARTITION_PREFIX = 'persist:maestro-browser-session-';
/** Shared on-disk partition used across all agents when `shareBrowserSession` is enabled. */
export const SHARED_BROWSER_TAB_PARTITION = `${BROWSER_TAB_PARTITION_PREFIX}shared`;
export const DEFAULT_BROWSER_TAB_URL = 'about:blank';
export const DEFAULT_BROWSER_TAB_TITLE = 'New Tab';

export type BrowserTabNavigationTarget =
	| { kind: 'url'; url: string }
	| { kind: 'error'; message: string };

function sanitizeBrowserPartitionKey(sessionId: string): string {
	const normalized = sessionId.trim().replace(/[^a-zA-Z0-9_-]+/g, '-');
	return normalized || 'default';
}

// The partition behind every ordinary browser tab, so logins survive a restart:
// `persist:` makes Electron keep the session on disk, and the value is a pure
// function of the agent id (no random part, unlike an incognito tab's), so every
// save, restore and new tab of that agent reopens the SAME session. Keep it that
// way; browserTabLoginPersistence.test.ts pins the rule.
export function getBrowserTabPartition(sessionId: string): string {
	return `${BROWSER_TAB_PARTITION_PREFIX}${sanitizeBrowserPartitionKey(sessionId)}`;
}

// 8 lowercase alphanumerics. Uniqueness (not unguessability) is the goal: each
// ephemeral tab gets its own partition so no state is shared between incognito
// tabs, mirroring one-off private windows.
function randomEphemeralSuffix(): string {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
	let suffix = '';
	for (let i = 0; i < 8; i++) {
		suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
	}
	return suffix;
}

export function getEphemeralBrowserTabPartition(sessionId: string): string {
	return `${EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX}${sanitizeBrowserPartitionKey(sessionId)}-${randomEphemeralSuffix()}`;
}

export function getSafeBrowserTabPartition(
	partition: string | null | undefined,
	sessionId: string
): string {
	if (
		typeof partition === 'string' &&
		PERSISTENT_BROWSER_TAB_PARTITION_PATTERN.test(partition.trim())
	) {
		return partition.trim();
	}

	return getBrowserTabPartition(sessionId);
}

/**
 * Resolve the active Electron partition for a browser tab.
 * Incognito/ephemeral tabs always stay on their isolated in-memory partition.
 * Persistent tabs use Maestro's shared profile when `shareBrowserSession` is on,
 * and fall back to their per-agent partition when the user opts out.
 */
export function resolveEffectiveBrowserTabPartition(
	tab: Pick<BrowserTab, 'partition' | 'ephemeral'>,
	shareBrowserSession: boolean
): string | undefined {
	if (!tab.partition) return undefined;
	if (tab.ephemeral === true || tab.partition.startsWith(EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX)) {
		return tab.partition;
	}
	return shareBrowserSession ? SHARED_BROWSER_TAB_PARTITION : tab.partition;
}

function looksLikeLocalAddress(value: string): boolean {
	return /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#].*)?$/i.test(value);
}

function looksLikeSearchQuery(value: string): boolean {
	return /\s/.test(value);
}

function looksLikeSchemeLessUrl(value: string): boolean {
	return (
		looksLikeLocalAddress(value) ||
		/^[^\s/]+\.[^\s/]+(?:[/:?#].*)?$/i.test(value) ||
		/^[^\s/]+\/.+$/.test(value)
	);
}

function buildSearchUrl(value: string): string {
	return `https://www.google.com/search?q=${encodeURIComponent(value)}`;
}

export function resolveBrowserTabNavigationTarget(value: string): BrowserTabNavigationTarget {
	const trimmed = value.trim();
	if (!trimmed) return { kind: 'url', url: DEFAULT_BROWSER_TAB_URL };
	if (trimmed === DEFAULT_BROWSER_TAB_URL) return { kind: 'url', url: DEFAULT_BROWSER_TAB_URL };
	const hasScheme = /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed);
	const candidate = (() => {
		// `looksLikeLocalAddress` only pattern-matches the shape of a loopback
		// host, so it also accepts values the URL parser rejects outright
		// ("localhost:99999", "127.999.999.999"). Feed the result through the
		// shared try/catch below instead of parsing it here, or the throw escapes
		// a function whose whole contract is to report bad input as
		// `{ kind: 'error' }`.
		if (looksLikeLocalAddress(trimmed)) return `http://${trimmed}`;
		if (hasScheme) return trimmed;
		if (looksLikeSchemeLessUrl(trimmed)) return `https://${trimmed}`;
		if (looksLikeSearchQuery(trimmed)) return buildSearchUrl(trimmed);
		return buildSearchUrl(trimmed);
	})();

	try {
		const url = new URL(candidate);
		if (url.protocol === 'about:' && url.href === DEFAULT_BROWSER_TAB_URL) {
			return { kind: 'url', url: DEFAULT_BROWSER_TAB_URL };
		}
		if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'file:') {
			return { kind: 'url', url: url.toString() };
		}

		return {
			kind: 'error',
			message: `Protocol not allowed in browser tabs: ${url.protocol}`,
		};
	} catch {
		return {
			kind: 'error',
			message: 'Enter a valid URL or search term',
		};
	}
}

export function normalizeBrowserTabUrl(value: string): string {
	const result = resolveBrowserTabNavigationTarget(value);
	return result.kind === 'url' ? result.url : DEFAULT_BROWSER_TAB_URL;
}

/**
 * True only when the URL is safe to expose as an outbound `<a href>` link - i.e.
 * an http(s) scheme. Guards against `javascript:` / `data:` hrefs that would run
 * script in the app origin when clicked (XSS), which could otherwise reach a tab
 * via persisted or imported browser-tab state. `about:blank` and `file:` return
 * false because they are not meaningful outbound links from a browser context.
 */
export function isHttpBrowserTabUrl(url: string | null | undefined): boolean {
	if (!url) return false;
	try {
		const { protocol } = new URL(url);
		return protocol === 'http:' || protocol === 'https:';
	} catch {
		return false;
	}
}

/**
 * The value that is safe to hand an Electron `<webview>` as its `src`.
 *
 * Electron resolves the `src` attribute with `new URL(src, location.href)` from
 * inside `WebViewElement.connectedCallback`, so an unparseable URL throws
 * "Failed to construct 'URL': Invalid URL" synchronously during React's commit
 * phase and takes the whole renderer tree down (MAESTRO-QX/QY/QZ).
 *
 * `tab.url` is NOT guaranteed parseable: the webview's own navigation events
 * write it back, and `did-fail-load` reports the raw target as `validatedURL` -
 * which for an `ERR_INVALID_URL` failure is exactly the malformed string that
 * could not be parsed (`"http://"`, `"https://[bad"`). That value is fine to
 * keep in state and show in the address bar so the user sees what failed, but it
 * must never reach the element. Persistence sanitizes on save, so only remounts
 * inside the same run (tab switch with keep-alive off, agent switch) are exposed.
 *
 * Parsed WITHOUT a base, unlike Electron, so a relative path also falls back to
 * about:blank. Relative is never what a browser tab wants: the base is
 * `app://app/index.html`, so it would load Maestro's own bundle into the tab.
 */
export function toWebviewSrc(url: string | null | undefined): string {
	const trimmed = typeof url === 'string' ? url.trim() : '';
	if (!trimmed) return DEFAULT_BROWSER_TAB_URL;

	try {
		new URL(trimmed);
		return trimmed;
	} catch {
		return DEFAULT_BROWSER_TAB_URL;
	}
}

export function getBrowserTabTitle(url: string, title?: string | null): string {
	const normalizedTitle = typeof title === 'string' ? title.trim() : '';
	if (normalizedTitle) return normalizedTitle;
	if (url === DEFAULT_BROWSER_TAB_URL) return DEFAULT_BROWSER_TAB_TITLE;

	try {
		const parsed = new URL(url);
		if (parsed.protocol === 'file:') {
			const basename = decodeURIComponent(parsed.pathname.split('/').pop() || '');
			return basename || parsed.href;
		}
		return parsed.host || parsed.href;
	} catch {
		return url || DEFAULT_BROWSER_TAB_TITLE;
	}
}

/**
 * The user-visible label for a browser tab. A user-assigned `customTitle` takes
 * precedence and locks the label across navigation; otherwise we fall back to the
 * page-set title, then the URL host, then "New Tab". Shared by the tab bar, tab
 * switcher, and anywhere a browser tab needs a display name.
 */
export function getBrowserTabLabel(tab: BrowserTab): string {
	const custom = tab.customTitle?.trim();
	if (custom) return custom;
	const title = tab.title?.trim();
	if (title) return title;
	const url = tab.url?.trim();
	if (!url || url === DEFAULT_BROWSER_TAB_URL) return DEFAULT_BROWSER_TAB_TITLE;

	try {
		const parsed = new URL(url);
		return parsed.host || parsed.href;
	} catch {
		return url;
	}
}

export function sanitizeBrowserTabForPersistence(tab: BrowserTab, sessionId: string): BrowserTab {
	const url =
		typeof tab.url === 'string' && tab.url.trim()
			? normalizeBrowserTabUrl(tab.url)
			: DEFAULT_BROWSER_TAB_URL;
	const title = getBrowserTabTitle(url, tab.title);
	// Design Mode is the user's choice for this tab, not guest runtime state, so it
	// survives a restart (the picker re-arms when the tab is shown). Only a literal
	// true counts; anything else is dropped rather than read as truthy.
	// The viewport preset is the same kind of choice. Fit is what an unset preset
	// means, so it is not stored, and a value that is not a preset is dropped.
	const { designMode, viewportPreset, ...rest } = tab;
	const preset = parseBrowserViewportPreset(viewportPreset);

	return {
		...rest,
		...(designMode === true ? { designMode: true } : {}),
		...(preset && preset !== DEFAULT_BROWSER_VIEWPORT_PRESET ? { viewportPreset: preset } : {}),
		url,
		title,
		partition: getSafeBrowserTabPartition(tab.partition, sessionId),
		favicon: tab.favicon ?? null,
		// Guest contents are recreated after restart, so persist clean runtime state.
		canGoBack: false,
		canGoForward: false,
		isLoading: false,
		webContentsId: undefined,
		remotePage: undefined,
		requestedUrl: undefined,
	};
}

export function rehydrateBrowserTab(tab: BrowserTab, sessionId: string): BrowserTab {
	return sanitizeBrowserTabForPersistence(tab, sessionId);
}
