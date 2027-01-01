/**
 * Canonical browser-tab partition matchers, shared by the main-process gates
 * (webview attach in window-manager.ts, clearSessionData in browser-session.ts)
 * and the renderer minting/persistence helpers (browserTabPersistence.ts).
 *
 * Both consumers MUST validate against the FULL minted shape (not just a prefix)
 * so the webview-attach gate and the destructive clearSessionData gate agree on
 * exactly which partitions belong to embedded Maestro browser tabs. Anything
 * else (the default session, unrelated persist: partitions, malformed keys) is
 * rejected so a misbehaving caller cannot attach to or wipe unrelated storage.
 *
 * Minted shapes (see browserTabPersistence.ts, whose sanitizer emits
 * [A-Za-z0-9_-]):
 *  - persistent: `persist:maestro-browser-session-<sanitized session id>`
 *  - ephemeral : `maestro-ephemeral-<sanitized session id>-<random8 lowercase alnum>`
 */

import type { BrowserTab } from './browserPage';

/** Prefix of an ephemeral (incognito) partition: no `persist:`, so Electron keeps it in memory only. */
export const EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX = 'maestro-ephemeral-';

/** Persistent (on-disk) browser-tab partition, e.g. `persist:maestro-browser-session-abc`. */
export const PERSISTENT_BROWSER_TAB_PARTITION_PATTERN =
	/^persist:maestro-browser-session-[A-Za-z0-9_-]+$/;

const PERSISTENT_PREFIX = 'persist:maestro-browser-session-';

/** An agent id as it is written inside a partition name. */
export function sanitizeBrowserPartitionKey(value: string): string {
	return value.trim().replace(/[^a-zA-Z0-9_-]+/g, '-') || 'default';
}

/**
 * The partition behind every ordinary browser tab of an agent, so logins survive a restart:
 * `persist:` makes Electron keep the session on disk, and the value is a pure function of the
 * agent id (no random part, unlike an incognito tab's), so every save, restore and new tab of that
 * agent reopens the SAME session. Keep it that way; browserTabLoginPersistence.test.ts pins it.
 */
export function getBrowserTabPartition(sessionId: string): string {
	return `${PERSISTENT_PREFIX}${sanitizeBrowserPartitionKey(sessionId)}`;
}

/**
 * The sanitized agent id a minted partition belongs to, or undefined for any other partition. The
 * main process routes a partition by its agent (`src/main/browser-tunnel/`), so it reads the owner
 * from the name rather than from what a renderer says about it.
 */
export function browserPartitionAgentKey(partition: string): string | undefined {
	if (PERSISTENT_BROWSER_TAB_PARTITION_PATTERN.test(partition)) {
		return partition.slice(PERSISTENT_PREFIX.length);
	}
	if (EPHEMERAL_BROWSER_TAB_PARTITION_PATTERN.test(partition)) {
		// `<agent key>-<random8>`
		return partition.slice(EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX.length, -9);
	}
	return undefined;
}

/** Ephemeral (in-memory / incognito) browser-tab partition, e.g. `maestro-ephemeral-abc-1a2b3c4d`. */
export const EPHEMERAL_BROWSER_TAB_PARTITION_PATTERN =
	/^maestro-ephemeral-[A-Za-z0-9_-]+-[a-z0-9]{8}$/;

/**
 * True only for a partition minted for an embedded Maestro browser tab
 * (persistent or ephemeral). Gates both webview attachment and the destructive
 * clearSessionData handler so the two agree on exactly which partitions count.
 */
export function isAllowedBrowserTabPartition(partition: string): boolean {
	return (
		PERSISTENT_BROWSER_TAB_PARTITION_PATTERN.test(partition) ||
		EPHEMERAL_BROWSER_TAB_PARTITION_PATTERN.test(partition)
	);
}

/**
 * True when a tab is an ephemeral (incognito) browser tab. Checks the flag and
 * the partition prefix so a tab that carries only one of the two markers is
 * still recognized and excluded from persistence.
 */
export function isEphemeralBrowserTab(tab: Pick<BrowserTab, 'ephemeral' | 'partition'>): boolean {
	return (
		tab.ephemeral === true ||
		(typeof tab.partition === 'string' &&
			tab.partition.startsWith(EPHEMERAL_BROWSER_TAB_PARTITION_PREFIX))
	);
}
