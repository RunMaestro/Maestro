import type { LogEntry } from '../types';

const DB_NAME = 'maestro-web-transcript-cache';
const DB_VERSION = 1;
const STORE_NAME = 'tab_tails';
const MAX_IDB_ENTRIES = 20;
const MAX_MEMORY_ENTRIES = 8;
const MAX_CACHED_TAIL_LOGS = 60;
const MAX_INLINE_IMAGE_CHARS = 4096;
const MAX_CACHED_ENTRY_TEXT_CHARS = 16_384;

export const PREFETCH_DEFERRED_SESSION_EVENT = 'maestro:prefetchDeferredSession';

export interface PrefetchDeferredSessionDetail {
	sessionId: string;
}

interface CachedTabTailRecord {
	key: string;
	sessionId: string;
	tabId: string;
	savedAt: number;
	logs: LogEntry[];
}

const memoryCache = new Map<string, LogEntry[]>();
let dbPromise: Promise<IDBDatabase | null> | null = null;
let pendingPruneTimer: ReturnType<typeof setTimeout> | null = null;

function cacheKey(sessionId: string, tabId: string): string {
	return `${sessionId}::${tabId}`;
}

function setMemoryCache(key: string, logs: LogEntry[]): void {
	if (memoryCache.has(key)) memoryCache.delete(key);
	memoryCache.set(key, logs);
	while (memoryCache.size > MAX_MEMORY_ENTRIES) {
		const oldestKey = memoryCache.keys().next().value;
		if (oldestKey === undefined) break;
		memoryCache.delete(oldestKey);
	}
}

function sanitizeLogsForCache(logs: LogEntry[]): LogEntry[] {
	if (logs.length === 0) return [];
	const tail = logs.length > MAX_CACHED_TAIL_LOGS ? logs.slice(-MAX_CACHED_TAIL_LOGS) : logs;
	return tail.map((entry) => {
		let next = entry;
		if (entry.images && entry.images.length > 0) {
			const compactImages = entry.images.filter(
				(img) => typeof img === 'string' && img.length <= MAX_INLINE_IMAGE_CHARS
			);
			if (compactImages.length !== entry.images.length) {
				next = {
					...next,
					images: compactImages.length > 0 ? compactImages : undefined,
				};
			}
		}
		if (typeof next.text === 'string' && next.text.length > MAX_CACHED_ENTRY_TEXT_CHARS) {
			next = {
				...next,
				text: next.text.slice(0, MAX_CACHED_ENTRY_TEXT_CHARS),
			};
		}
		return next;
	});
}

function openCacheDb(): Promise<IDBDatabase | null> {
	if (dbPromise) return dbPromise;
	if (typeof indexedDB === 'undefined') {
		return Promise.resolve(null);
	}
	const opening = new Promise<IDBDatabase | null>((resolve) => {
		try {
			const req = indexedDB.open(DB_NAME, DB_VERSION);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(STORE_NAME)) {
					const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
					store.createIndex('savedAt', 'savedAt', { unique: false });
				}
			};
			req.onsuccess = () => {
				const db = req.result;
				// iOS Safari closes idle IndexedDB handles on backgrounding; clear the
				// cached promise so the next read/write reopens cleanly.
				db.onclose = () => {
					if (dbPromise === opening) dbPromise = null;
				};
				db.onversionchange = () => {
					db.close();
					if (dbPromise === opening) dbPromise = null;
				};
				resolve(db);
			};
			req.onerror = () => {
				if (dbPromise === opening) dbPromise = null;
				resolve(null);
			};
			req.onblocked = () => {
				if (dbPromise === opening) dbPromise = null;
				resolve(null);
			};
		} catch {
			if (dbPromise === opening) dbPromise = null;
			resolve(null);
		}
	});
	dbPromise = opening;
	return opening;
}

function evictOldestEntries(db: IDBDatabase, maxKeep: number): void {
	try {
		const tx = db.transaction(STORE_NAME, 'readwrite');
		tx.onerror = (event) => event.preventDefault();
		tx.onabort = (event) => event.preventDefault();
		const store = tx.objectStore(STORE_NAME);
		const index = store.index('savedAt');
		const keysReq = index.getAllKeys();
		keysReq.onsuccess = () => {
			const keys = keysReq.result;
			const excess = keys.length - maxKeep;
			if (excess <= 0) return;
			for (let i = 0; i < excess; i++) {
				store.delete(keys[i]);
			}
		};
		keysReq.onerror = (event) => event.preventDefault();
	} catch {
		// Best-effort LRU eviction; ignore storage errors.
	}
}

function schedulePrune(): void {
	if (pendingPruneTimer !== null) return;
	pendingPruneTimer = setTimeout(() => {
		pendingPruneTimer = null;
		void openCacheDb().then((db) => {
			if (db) evictOldestEntries(db, MAX_IDB_ENTRIES);
		});
	}, 2000);
}

/**
 * Synchronous L1 lookup for instant 0ms paint when returning to a dehydrated tab
 * within the same browser session.
 */
export function readCachedTabTailSync(sessionId: string, tabId: string): LogEntry[] | null {
	const key = cacheKey(sessionId, tabId);
	const cached = memoryCache.get(key);
	if (!cached || cached.length === 0) return null;
	// Refresh LRU order on read.
	setMemoryCache(key, cached);
	return cached;
}

/**
 * Stale-while-revalidate lookup: checks L1 memory first, then IndexedDB L2.
 * Returns null if no cached tail exists or if IndexedDB is unavailable.
 */
export async function readCachedTabTail(
	sessionId: string,
	tabId: string
): Promise<LogEntry[] | null> {
	const syncHit = readCachedTabTailSync(sessionId, tabId);
	if (syncHit) return syncHit;

	const db = await openCacheDb();
	if (!db) return null;
	const key = cacheKey(sessionId, tabId);
	return new Promise<LogEntry[] | null>((resolve) => {
		try {
			const tx = db.transaction(STORE_NAME, 'readonly');
			tx.onerror = (event) => {
				event.preventDefault();
				resolve(null);
			};
			tx.onabort = (event) => {
				event.preventDefault();
				resolve(null);
			};
			const req = tx.objectStore(STORE_NAME).get(key);
			req.onsuccess = () => {
				const record = req.result as CachedTabTailRecord | undefined;
				if (record && Array.isArray(record.logs) && record.logs.length > 0) {
					setMemoryCache(key, record.logs);
					resolve(record.logs);
					return;
				}
				resolve(null);
			};
			req.onerror = (event) => {
				event.preventDefault();
				resolve(null);
			};
		} catch {
			resolve(null);
		}
	});
}

/**
 * Persists the newest tail of an authoritative host transcript into L1 memory
 * and IndexedDB L2 for instant stale-while-revalidate paint on future loads.
 */
export function writeCachedTabTail(sessionId: string, tabId: string, logs: LogEntry[]): void {
	if (!sessionId || !tabId || logs.length === 0) return;
	const sanitized = sanitizeLogsForCache(logs);
	if (sanitized.length === 0) return;
	const key = cacheKey(sessionId, tabId);
	setMemoryCache(key, sanitized);

	void openCacheDb().then((db) => {
		if (!db) return;
		try {
			const tx = db.transaction(STORE_NAME, 'readwrite');
			const handleWriteFailure = (event: Event) => {
				event.preventDefault();
				const err = (tx.error ?? (event.target as IDBRequest | null)?.error) as DOMException | null;
				if (err?.name === 'QuotaExceededError') {
					evictOldestEntries(db, Math.floor(MAX_IDB_ENTRIES / 2));
				}
			};
			tx.onerror = handleWriteFailure;
			tx.onabort = handleWriteFailure;
			const record: CachedTabTailRecord = {
				key,
				sessionId,
				tabId,
				savedAt: Date.now(),
				logs: sanitized,
			};
			const req = tx.objectStore(STORE_NAME).put(record);
			req.onerror = handleWriteFailure;
			schedulePrune();
		} catch {
			// Ignore quota / private-browsing storage errors.
		}
	});
}

/**
 * Evicts a tab's cached transcript tail from L1 memory and IndexedDB L2 (e.g.
 * when an authoritative non-deferred host response shows the tab is empty).
 */
export function deleteCachedTabTail(sessionId: string, tabId: string): void {
	if (!sessionId || !tabId) return;
	const key = cacheKey(sessionId, tabId);
	memoryCache.delete(key);
	void openCacheDb().then((db) => {
		if (!db) return;
		try {
			const tx = db.transaction(STORE_NAME, 'readwrite');
			tx.onerror = (event) => event.preventDefault();
			tx.onabort = (event) => event.preventDefault();
			const req = tx.objectStore(STORE_NAME).delete(key);
			req.onerror = (event) => event.preventDefault();
		} catch {
			// Best-effort eviction; ignore storage errors.
		}
	});
}

/**
 * Ask the session restoration hook to speculatively prefetch a session's active
 * deferred AI tab into memory while the user hovers or opens the thread drawer.
 */
export function requestPrefetchSession(sessionId: string): void {
	if (!sessionId || typeof window === 'undefined') return;
	window.dispatchEvent(
		new CustomEvent<PrefetchDeferredSessionDetail>(PREFETCH_DEFERRED_SESSION_EVENT, {
			detail: { sessionId },
		})
	);
}
