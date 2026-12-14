/**
 * Stat-validated read cache for a conf/electron-store instance.
 *
 * conf's `get(key)` reads the WHOLE backing file from disk and parses it on
 * every call (`get store()` is readFileSync + deserialize + validate). For the
 * settings store (a 275 KB file on a real install) that cost lands on hot
 * paths that only want one key: Cue's `getStatus` asks `getLiveSessions()`,
 * which reads `encoreFeatures`; every plugin `isEnabled` check reads settings;
 * and each `onDidChange` subscription re-reads the file inside the `change`
 * event that every `set()` emits, so one `settings:set` with ten subscribers
 * parsed the file eleven times. A Nov 2026 field trace attributed 688 CPU
 * samples of main-process time to that parse alone, across 27 separate bursts
 * in 45 seconds.
 *
 * This patches `get` on ONE instance to serve values from the last parse while
 * the file is unchanged on disk, and leaves every other conf code path alone:
 * `set`, `store`, `has`, iteration and migrations still go through conf.
 *
 * Why a stat and not an in-memory document (as deferStoreWrites does for the
 * sessions store): this file has outside writers. maestro-cli writes settings,
 * and a synced Storage Location can be rewritten by another machine. conf
 * writes atomically (temp file + rename), so any write, ours or theirs, gives
 * the path a new inode and mtime, which invalidates the cache on the next read.
 * A `statSync` is microseconds; the read and parse it replaces is milliseconds.
 *
 * Values are handed out as `structuredClone`s. conf returns a fresh parse every
 * time, so callers are free to mutate what `get` returns, and some do; a shared
 * cached object would let one caller's mutation leak into the next read.
 */

import fs from 'fs';
import type Store from 'electron-store';

interface FileStamp {
	mtimeMs: number;
	ctimeMs: number;
	size: number;
	ino: number;
}

function stampOf(filePath: string): FileStamp | null {
	try {
		const { mtimeMs, ctimeMs, size, ino } = fs.statSync(filePath);
		return { mtimeMs, ctimeMs, size, ino };
	} catch {
		// Missing file: conf's own getter handles that (it returns an empty store).
		return null;
	}
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
	return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size && a.ino === b.ino;
}

const DISALLOWED_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
const READ_ONLY_GET = Symbol('maestro.store.getReadOnly');

function deepFreeze<T>(value: T, frozen: WeakSet<object>): T {
	if (value === null || typeof value !== 'object') return value;
	const obj = value as object;
	if (frozen.has(obj)) return value;
	frozen.add(obj);
	if (Array.isArray(obj)) {
		for (let i = 0; i < obj.length; i++) {
			deepFreeze(obj[i], frozen);
		}
	} else {
		for (const prop of Object.values(obj as Record<string, unknown>)) {
			deepFreeze(prop, frozen);
		}
	}
	Object.freeze(obj);
	return value;
}

export interface StoreLikeForReadOnly {
	get(key: string, defaultValue?: unknown): unknown;
}

/**
 * Read a key from a store without `structuredClone` overhead when the store
 * was wrapped with {@link cacheStoreReads}.
 *
 * Returned objects and arrays are lazily deep-frozen in-place inside the cache
 * so callers cannot accidentally mutate shared state, while regular
 * `store.get()` callers still receive fresh mutable clones. Unwrapped stores
 * (such as unit-test mocks or deferred-write stores) fall back transparently
 * to `store.get(...)`.
 */
export function getStoreReadOnly<T = unknown>(
	store: StoreLikeForReadOnly,
	key: string
): T | undefined;
export function getStoreReadOnly<T>(store: StoreLikeForReadOnly, key: string, defaultValue: T): T;
export function getStoreReadOnly<T = unknown>(
	store: StoreLikeForReadOnly,
	key: string,
	...rest: [] | [T]
): T | undefined {
	const readOnlyGet = (store as unknown as Record<symbol, unknown>)[READ_ONLY_GET] as
		| ((key: string, defaultValue?: unknown) => unknown)
		| undefined;
	if (typeof readOnlyGet === 'function') {
		return (rest.length > 0 ? readOnlyGet(key, rest[0]) : readOnlyGet(key)) as T | undefined;
	}
	return (rest.length > 0 ? store.get(key, rest[0]) : store.get(key)) as T | undefined;
}

/**
 * Lightweight read-only view over a store whose `.get()` uses
 * {@link getStoreReadOnly}. Safe to pass to strictly read-only helpers such as
 * `isEncoreFeatureEnabled` and `requireEncoreFeature`.
 */
export function createReadOnlyStoreView(store: StoreLikeForReadOnly): StoreLikeForReadOnly {
	return {
		get(key: string, ...rest: [] | [unknown]): unknown {
			return rest.length > 0 ? getStoreReadOnly(store, key, rest[0]) : getStoreReadOnly(store, key);
		},
	};
}

/**
 * Resolve a dotted key the way conf does (dot-prop 6 `get`, which conf 10 uses
 * with `accessPropertiesByDotNotation`, the default every Maestro store keeps):
 * `a.b` walks nested objects, `a\.b` is a literal dot, and a path naming a
 * prototype key resolves to nothing.
 */
export function readDotPath(document: unknown, key: string): unknown {
	const raw = key.split('.');
	const segments: string[] = [];
	for (let i = 0; i < raw.length; i++) {
		let segment = raw[i];
		while (segment.endsWith('\\') && raw[i + 1] !== undefined) {
			segment = `${segment.slice(0, -1)}.${raw[++i]}`;
		}
		segments.push(segment);
	}
	if (segments.some((segment) => DISALLOWED_SEGMENTS.has(segment))) return undefined;

	let current: unknown = document;
	for (let i = 0; i < segments.length; i++) {
		if (current === null || typeof current !== 'object') return undefined;
		current = (current as Record<string, unknown>)[segments[i]];
		if (current === undefined || current === null) {
			return i === segments.length - 1 ? current : undefined;
		}
	}
	return current;
}

function findPropertyDescriptor(obj: object, prop: PropertyKey): PropertyDescriptor | undefined {
	let current: object | null = obj;
	while (current) {
		const desc = Object.getOwnPropertyDescriptor(current, prop);
		if (desc) return desc;
		current = Object.getPrototypeOf(current);
	}
	return undefined;
}

/**
 * Clone a JSON-serializable value into a fresh plain-JS object graph matching
 * `JSON.parse(JSON.stringify(value))` semantics (omitting `undefined`,
 * function, and symbol properties and invoking `.toJSON()` when present).
 */
function cloneJsonValue(value: unknown): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (typeof (value as { toJSON?: unknown }).toJSON === 'function') {
		return cloneJsonValue((value as { toJSON: () => unknown }).toJSON());
	}
	if (Array.isArray(value)) {
		const out = new Array<unknown>(value.length);
		for (let i = 0; i < value.length; i++) {
			const el = value[i];
			out[i] =
				el === undefined || typeof el === 'function' || typeof el === 'symbol'
					? null
					: cloneJsonValue(el);
		}
		return out;
	}
	const out: Record<string, unknown> = {};
	for (const [key, prop] of Object.entries(value as Record<string, unknown>)) {
		if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') continue;
		out[key] = cloneJsonValue(prop);
	}
	return out;
}

/**
 * Serve `store.get(key)` and `store.store` from a cached parse while the
 * backing file is unchanged, and invalidate the cache on writes before Conf
 * notifies subscribers so the first reader refills via the safe
 * stamp-before-read path. Returns the same instance.
 */
export function cacheStoreReads<T extends Record<string, any>>(store: Store<T>): Store<T> {
	const target = store as unknown as Record<string | symbol, unknown>;
	const originalGet = store.get.bind(store) as (key: unknown, defaultValue?: unknown) => unknown;
	const originalStoreDesc = findPropertyDescriptor(store, 'store');
	const readBackingStore = (): Record<string, unknown> =>
		originalStoreDesc?.get
			? (originalStoreDesc.get.call(store) as Record<string, unknown>)
			: (store.store as Record<string, unknown>);

	let cached: {
		stamp: FileStamp;
		document: Record<string, unknown>;
		frozen: WeakSet<object>;
	} | null = null;

	const currentState = (): { document: Record<string, unknown>; frozen: WeakSet<object> } => {
		// Stamped BEFORE the read: a write that lands in between leaves a newer
		// file under an older stamp, so the next call re-reads. The reverse order
		// could pin a stale parse under a fresh stamp.
		const stamp = stampOf(store.path);
		if (stamp && cached && sameStamp(stamp, cached.stamp)) return cached;
		// conf's full read: keeps its validation and the corrupt-store recovery
		// installed through the `deserialize` option.
		const document = readBackingStore();
		const frozen = new WeakSet<object>();
		cached = stamp ? { stamp, document, frozen } : null;
		return { document, frozen };
	};

	const invalidateCache = (): void => {
		cached = null;
	};

	// Conf writes through `this._write(value)` immediately before emitting its
	// synchronous `change` event. Invalidating here (instead of stamping after
	// the write) prevents a concurrent external writer from being masked by a
	// post-write stamp: the first `onDidChange` subscriber refills the cache via
	// the safe stamp-before-read path, and every subsequent subscriber hits it.
	let writeHooked = false;
	const originalWrite = target._write;
	if (typeof originalWrite === 'function') {
		writeHooked = true;
		Object.defineProperty(target, '_write', {
			value: function (this: unknown, value: unknown) {
				try {
					return (originalWrite as (this: unknown, v: unknown) => unknown).call(this, value);
				} finally {
					invalidateCache();
				}
			},
			writable: true,
			configurable: true,
		});
	}

	// Patch `store` getter/setter when present on the prototype (conf / electron-store)
	// so `settings:getAll` and conf's internal `set()`/`delete()` reads also serve
	// from the warm cache instead of calling `readFileSync + JSON.parse`.
	if (originalStoreDesc?.get) {
		const originalStoreSet = originalStoreDesc.set;
		Object.defineProperty(target, 'store', {
			get() {
				return cloneJsonValue(currentState().document);
			},
			set: originalStoreSet
				? function (this: unknown, value: unknown) {
						try {
							originalStoreSet.call(this, value);
						} finally {
							if (!writeHooked) {
								invalidateCache();
							}
						}
					}
				: undefined,
			enumerable: originalStoreDesc.enumerable ?? false,
			configurable: true,
		});
	}

	Object.defineProperty(target, 'get', {
		value: (key: unknown, defaultValue?: unknown) => {
			if (typeof key !== 'string') return originalGet(key, defaultValue);
			const value = readDotPath(currentState().document, key);
			if (value === undefined) return defaultValue;
			// Primitives are immutable in JS; skip structuredClone overhead on booleans,
			// strings, numbers, and null.
			return value === null || typeof value !== 'object' ? value : structuredClone(value);
		},
		writable: true,
		configurable: true,
	});
	Object.defineProperty(target, READ_ONLY_GET, {
		value: (key: string, defaultValue?: unknown) => {
			const { document, frozen } = currentState();
			const value = readDotPath(document, key);
			if (value === undefined) return defaultValue;
			return deepFreeze(value, frozen);
		},
		writable: true,
		configurable: true,
	});
	return store;
}
