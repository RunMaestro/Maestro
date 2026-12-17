/**
 * Shared utilities for Zustand stores in `src/renderer/stores/`.
 */

/**
 * Resolve a value-or-updater argument, matching React's setState signature.
 */
export function resolve<T>(valOrFn: T | ((prev: T) => T), prev: T): T {
	return typeof valOrFn === 'function' ? (valOrFn as (prev: T) => T)(prev) : valOrFn;
}
