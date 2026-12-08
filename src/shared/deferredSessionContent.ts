/** Content omitted from a browser bootstrap but still present in the main store. */
export interface DeferredSessionContent {
	tabIds: string[];
	commands?: true;
	/** Cached metadata must not be treated as authoritative deletion evidence. */
	ownerUnavailable?: true;
}

export const MAX_PERSISTED_SESSION_LOGS = 100;

/**
 * Log sources a save drops first when a tab's transcript is over the cap. One
 * long turn with Show Thinking on emits dozens of these rows; a plain tail cut
 * let them push the user's prompts and the agent's replies out of the store.
 */
const EVICT_FIRST_LOG_SOURCES: ReadonlySet<string> = new Set(['tool', 'thinking']);

/**
 * Cut a tab's transcript to `limit` rows for storage. The oldest tool and
 * thinking rows go first; only when none are left do the oldest of the other
 * rows go. The rows that stay keep their order.
 */
export function trimPersistedLogs<T extends { source?: string }>(
	logs: T[],
	limit: number = MAX_PERSISTED_SESSION_LOGS
): T[] {
	let excess = logs.length - limit;
	if (excess <= 0) return logs;
	const dropped = new Set<number>();
	for (let i = 0; i < logs.length && excess > 0; i++) {
		const source = logs[i]?.source;
		if (source !== undefined && EVICT_FIRST_LOG_SOURCES.has(source)) {
			dropped.add(i);
			excess--;
		}
	}
	for (let i = 0; i < logs.length && excess > 0; i++) {
		if (!dropped.has(i)) {
			dropped.add(i);
			excess--;
		}
	}
	return logs.filter((_, i) => !dropped.has(i));
}

/**
 * Cut one AI tab's transcript for storage with {@link trimPersistedLogs}. A
 * document chat (`documentOrigin`) keeps its whole transcript: reopening the
 * chat reads its history from this saved copy, so the ordinary tab budget must
 * not discard its earlier turns.
 */
export function trimPersistedTabLogs<T extends { source?: string }>(
	tab: { documentOrigin?: unknown },
	logs: T[]
): T[] {
	return tab.documentOrigin ? logs : trimPersistedLogs(logs);
}

/** Newest composer commands kept per agent (`Session.aiCommandHistory`). */
export const MAX_PERSISTED_AI_COMMAND_HISTORY = 50;

/** Keep stored entries while folding in work that arrived before a deferred read finished. */
export function mergeDeferredItems<T>(
	stored: T[] | undefined,
	incoming: T[] | undefined,
	keyOf: (item: T) => string | undefined,
	limit?: number
): T[] {
	const merged = [...(stored ?? [])];
	const positions = new Map<string, number>();
	merged.forEach((item, index) => {
		const key = keyOf(item);
		if (key) positions.set(key, index);
	});
	for (const item of incoming ?? []) {
		const key = keyOf(item);
		const position = key ? positions.get(key) : undefined;
		if (position !== undefined) {
			merged[position] = item;
		} else {
			if (key) positions.set(key, merged.length);
			merged.push(item);
		}
	}
	return limit === undefined ? merged : merged.slice(-limit);
}

/**
 * Merge two copies of one tab's transcript, matched by log id, in time order.
 * A phone that slept still holds rows OLDER than the host window it merges
 * into; appending them put that stale tail after the newest turn, and a later
 * `limit` cut dropped real rows instead.
 */
export function mergeDeferredLogs<T extends { id?: string; timestamp?: number }>(
	stored: T[] | undefined,
	incoming: T[] | undefined,
	limit?: number
): T[] {
	const merged = mergeDeferredItems(stored, incoming, (log) => log.id);
	// Stable sort: rows sharing a timestamp keep their merge order.
	merged.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
	return limit === undefined ? merged : merged.slice(-limit);
}
