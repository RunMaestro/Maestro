/**
 * Which of an agent's tabs are stuck auto-retrying a provider outage.
 *
 * `retryStore` owns the outages, but it imports `tabHelpers`, so the tab filter
 * cannot import it back. The store registers its reader here at load; until then
 * no tab is stuck. Render code subscribes with `useStuckTabSignature` instead.
 */

const NO_TABS: ReadonlySet<string> = new Set<string>();

let reader: ((sessionId: string) => ReadonlySet<string>) | null = null;

export function registerStuckTabReader(fn: (sessionId: string) => ReadonlySet<string>): void {
	reader = fn;
}

/** Event-time read: tab ids in `sessionId` with an active outage. */
export function getStuckTabIds(sessionId: string): ReadonlySet<string> {
	return reader?.(sessionId) ?? NO_TABS;
}
