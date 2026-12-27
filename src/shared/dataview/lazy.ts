/**
 * Properties computed on first read and then remembered. A page's list items are most of what a vault holds
 * (93% of the parsed data of a 19k-page vault) and most queries never read them, so `PageMetadata.serialize`
 * defines `file.lists` and `file.tasks` this way and a page loads its items only for a query that asks.
 */

/** Objects holding a lazy property, so a copy can keep it lazy without checking every object's descriptors. */
const lazyHosts = new WeakSet<object>();

/**
 * Define `key` on `target` as an ordinary enumerable property whose value `compute` supplies when first read.
 * Assigning to it replaces the value on `target` only, as on any property: `dv` wraps a page's arrays in
 * place, and a note's own script may set a page's fields.
 */
export function defineLazyProperty<T>(target: object, key: string, compute: () => T): void {
	let state: { value: T } | null = null;
	lazyHosts.add(target);
	Object.defineProperty(target, key, {
		configurable: true,
		enumerable: true,
		get: () => (state ??= { value: compute() }).value,
		set: (value: T) => {
			Object.defineProperty(target, key, {
				configurable: true,
				enumerable: true,
				writable: true,
				value,
			});
		},
	});
}

/**
 * Copy the own properties of `source`, each value through `copyValue`. A lazy property stays lazy and shares
 * its one value with the source, so copying a row does not load what the query never reads.
 */
export function copyProperties<T>(
	source: Record<string, T>,
	copyValue: (value: T) => T
): Record<string, T> {
	const result: Record<string, T> = {};
	const lazy = lazyHosts.has(source);
	for (const key of Object.keys(source)) {
		const getter = lazy ? Object.getOwnPropertyDescriptor(source, key)?.get : undefined;
		if (getter) defineLazyProperty(result, key, getter);
		else result[key] = copyValue(source[key]);
	}
	return result;
}
