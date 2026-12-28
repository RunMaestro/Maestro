import { isExpectedBridgeError } from '../../shared/bridgeError';
import { logger } from '../utils/logger';
/**
 * IPC Wrapper Utility
 *
 * Provides a utility for wrapping IPC calls with consistent error handling patterns.
 * Reduces boilerplate in service files by abstracting try-catch patterns.
 *
 * Used by: git.ts, process.ts, cue.ts
 *
 * @example
 * // For methods that return a default value on error (swallow errors):
 * const getStatus = createIpcMethod({
 *   call: () => window.maestro.git.status(cwd),
 *   errorContext: 'Git status',
 *   defaultValue: { files: [] },
 * });
 *
 * @example
 * // For methods that rethrow errors (propagate errors):
 * const spawn = createIpcMethod({
 *   call: () => window.maestro.process.spawn(config),
 *   errorContext: 'Process spawn',
 *   rethrow: true,
 * });
 */

import { captureException } from '../utils/sentry';

/**
 * Options for createIpcMethod when errors should be swallowed
 * and a default value returned instead.
 */
export interface IpcMethodOptionsWithDefault<T> {
	/** The IPC call to execute */
	call: () => Promise<T>;
	/** Context string for error logging (e.g., 'Git status', 'Process spawn') */
	errorContext: string;
	/** Default value to return on error */
	defaultValue: T;
	/** Optional transform function to process the result */
	transform?: (result: T) => T;
	rethrow?: false;
}

/**
 * Options for createIpcMethod when errors should be rethrown.
 */
export interface IpcMethodOptionsRethrow<T> {
	/** The IPC call to execute */
	call: () => Promise<T>;
	/** Context string for error logging (e.g., 'Git status', 'Process spawn') */
	errorContext: string;
	/** Set to true to rethrow errors after logging */
	rethrow: true;
	/** Optional transform function to process the result */
	transform?: (result: T) => T;
	defaultValue?: never;
}

export type IpcMethodOptions<T> = IpcMethodOptionsWithDefault<T> | IpcMethodOptionsRethrow<T>;

/**
 * Creates an IPC method with standardized error handling.
 *
 * Two modes of operation:
 * 1. With `defaultValue`: Errors are logged and swallowed, returning the default value.
 *    Use this for read operations where failures can be gracefully handled.
 *
 * 2. With `rethrow: true`: Errors are logged and rethrown.
 *    Use this for write operations where callers need to know about failures.
 *
 * @param options - Configuration for the IPC method
 * @returns Promise resolving to the result or default value
 *
 * @example
 * // Swallow errors, return default
 * const branches = await createIpcMethod({
 *   call: () => window.maestro.git.branches(cwd),
 *   errorContext: 'Git branches',
 *   defaultValue: [],
 * });
 *
 * @example
 * // Rethrow errors to caller
 * await createIpcMethod({
 *   call: () => window.maestro.process.kill(sessionId),
 *   errorContext: 'Process kill',
 *   rethrow: true,
 * });
 */
export async function createIpcMethod<T>(options: IpcMethodOptions<T>): Promise<T> {
	// Only catch the IPC call itself. The previous shape wrapped the transform
	// in the same try/catch, which silently converted programmer errors in
	// transform() into the swallow-path defaultValue - masking real bugs. The
	// transform now runs outside the catch so its exceptions propagate.
	let result: T;
	try {
		result = await options.call();
	} catch (error) {
		const expected = isExpectedBridgeError(error);
		if (!expected) logger.error(`${options.errorContext} error:`, undefined, error);
		if (options.rethrow) {
			// Caller is responsible for handling/reporting.
			throw error;
		}
		// Swallow path: the caller never sees this error, so report it to
		// Sentry here - otherwise IPC failures behind read methods (return
		// default on error) would be invisible in production.
		if (!expected) captureException(error, { extra: { context: options.errorContext } });
		return options.defaultValue as T;
	}
	return options.transform ? options.transform(result) : result;
}

// ============================================================================
// IPC Cache
// ============================================================================

interface CacheEntry<T> {
	data: T;
	timestamp: number;
}

/**
 * Simple in-memory cache for IPC results.
 * Reduces redundant IPC calls for data that changes infrequently.
 */
class IpcCache {
	private cache = new Map<string, CacheEntry<unknown>>();
	private inFlight = new Map<string, Promise<unknown>>();
	private defaultTTL = 30000; // 30 seconds

	/**
	 * Get cached data or fetch fresh data if cache is stale/missing.
	 * Deduplicates concurrent in-flight fetches for the same key so N mounted
	 * rows (e.g. sidebar items querying `ssh-remote:getConfigs`) share one RPC.
	 */
	async getOrFetch<T>(key: string, fetcher: () => Promise<T>, ttl?: number): Promise<T> {
		const entry = this.cache.get(key) as CacheEntry<T> | undefined;
		const effectiveTTL = ttl ?? this.defaultTTL;
		const now = Date.now();

		if (entry && now - entry.timestamp < effectiveTTL) {
			return entry.data;
		}

		const pending = this.inFlight.get(key) as Promise<T> | undefined;
		if (pending) {
			return pending;
		}

		const work = fetcher()
			.then((data) => {
				// Only populate cache if this request was not invalidated while in flight.
				if (this.inFlight.get(key) === work) {
					this.cache.set(key, { data, timestamp: Date.now() });
				}
				return data;
			})
			.finally(() => {
				if (this.inFlight.get(key) === work) {
					this.inFlight.delete(key);
				}
			});
		this.inFlight.set(key, work);
		return work;
	}

	/**
	 * Invalidate a specific cache entry.
	 * Call this when you know the underlying data has changed.
	 */
	invalidate(key: string): void {
		this.cache.delete(key);
		this.inFlight.delete(key);
	}

	/**
	 * Invalidate all cache entries matching a prefix.
	 * Useful for invalidating related data (e.g., all 'ssh-*' entries).
	 */
	invalidatePrefix(prefix: string): void {
		for (const key of this.cache.keys()) {
			if (key.startsWith(prefix)) {
				this.cache.delete(key);
			}
		}
		for (const key of this.inFlight.keys()) {
			if (key.startsWith(prefix)) {
				this.inFlight.delete(key);
			}
		}
	}

	/**
	 * Clear all cached data.
	 */
	clear(): void {
		this.cache.clear();
		this.inFlight.clear();
	}
}

/**
 * Singleton IPC cache instance.
 * Use this to cache frequently-accessed IPC data.
 */
export const ipcCache = new IpcCache();
